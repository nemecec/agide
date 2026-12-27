import { processLiveness } from './registryStatus';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { z } from 'zod';
import { ensureDir, readOwnRegularFile, writeFileAtomic } from './fsio';
import { profilePaths, rootPaths } from './paths';
import { defaultSettings, profileDefinitionSchema, profileIdFromName, profileIdSchema, profileSettingsReadSchema, profileSettingsSchema } from './schemas';
import { renderGitConfig, renderSshConfig, writeToolFiles } from './toolFiles';
import {
  DEFAULT_PROFILE_ID,
  ProfileError,
  type NewProfileInput,
  type ProfileDefinition,
  type ProfileId,
  type ProfileSettings,
  type ProfileStore,
} from './types';

export const MAX_FILE_BYTES = 64 * 1024;

const warnedSettingsFiles = new Set<string>();

export interface FileProfileStoreOptions {
  /** App root holding `profiles/`. */
  readonly root: string;
  /** The profile whose process uses this store. */
  readonly ownerId: ProfileId;
  readonly now?: () => Date;
}

/** `ProfileStore` over `<root>/profiles/<id>/`. Files are 0600, directories 0700, writes are atomic. */
export class FileProfileStore implements ProfileStore {
  private readonly profilesDir: string;
  private readonly now: () => Date;

  private readonly readSchema: ReturnType<typeof profileSettingsReadSchema>;

  constructor(private readonly options: FileProfileStoreOptions) {
    this.readSchema = profileSettingsReadSchema(() => {
      const file = profilePaths(options.root, options.ownerId).settings;
      if (warnedSettingsFiles.has(file)) return;
      warnedSettingsFiles.add(file);
      console.warn('Ignoring invalid session reference settings.');
    });
    this.profilesDir = rootPaths(options.root).profiles;
    this.now = options.now ?? (() => new Date());
  }

  list(): ProfileDefinition[] {
    let names: string[];
    try {
      names = readdirSync(this.profilesDir);
    } catch {
      return [];
    }
    const definitions: ProfileDefinition[] = [];
    for (const name of names) {
      const definition = this.get(name);
      if (definition) definitions.push(definition);
    }
    return definitions.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /** A directory without a valid definition is skipped: it may be a creation in progress. */
  get(id: ProfileId): ProfileDefinition | undefined {
    if (!profileIdSchema.safeParse(id).success) return undefined;
    const dir = profilePaths(this.options.root, id).dir;
    try {
      if (!lstatSync(dir).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const text = readOwnRegularFile(profilePaths(this.options.root, id).definition, { maxBytes: MAX_FILE_BYTES });
    if (text === undefined) return undefined;
    const parsed = parseJson(text, profileDefinitionSchema);
    return parsed && (parsed as ProfileDefinition).id === id ? (parsed as ProfileDefinition) : undefined;
  }

  create(input: NewProfileInput): ProfileDefinition {
    const base = input.id ?? profileIdFromName(input.name);
    if (!profileIdSchema.safeParse(base).success) throw new ProfileError('invalid', `profile id ${base} is not valid`);
    // Validate everything before the claim, so a refused input leaves no directory behind.
    const preview = this.build(base, input);
    ensureDir(this.profilesDir);
    for (const name of readdirSync(this.profilesDir)) {
      const owner = /^\.creating-(\d+)-/.exec(name)?.[1];
      if (owner && Number(owner) !== process.pid && !processLiveness.isAlive(Number(owner))) rmSync(join(this.profilesDir, name), { recursive: true, force: true });
    }
    for (let n = 1; ; n++) {
      const id = input.id ?? (n === 1 ? base : `${base}-${n}`);
      const paths = profilePaths(this.options.root, id);
      if (existsSync(paths.dir)) {
        if (input.id) throw new ProfileError('exists', `profile ${id} exists`);
        continue;
      }
      const stage = join(this.profilesDir, `.creating-${process.pid}-${randomUUID()}`);
      const staged = (path: string): string => join(stage, relative(paths.dir, path));
      try {
        for (const dir of [paths.data, paths.claude, paths.tools.gh]) ensureDir(staged(dir));
        const { definition, settings } = this.build(id, input, preview.definition.createdAt);
        writeFileAtomic(staged(paths.settings), settingsJson(settings));
        if (settings.tools.mode === 'isolated') {
          for (const dir of [dirname(paths.tools.gitconfig), paths.tools.docker, dirname(paths.tools.awsConfig)]) ensureDir(staged(dir));
          writeFileAtomic(staged(paths.tools.gitconfig), renderGitConfig(settings, paths));
          writeFileAtomic(staged(paths.tools.sshConfig), renderSshConfig(settings, paths));
        }
        writeFileAtomic(staged(paths.definition), json(definition));
        renameSync(stage, paths.dir);
        return definition;
      } catch (error) {
        if (['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          if (input.id !== undefined) throw new ProfileError('exists', `profile ${id} exists`);
          continue;
        }
        throw error;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }

  readSettings(id: ProfileId): ProfileSettings {
    this.requireOwner(id);
    const text = readOwnRegularFile(profilePaths(this.options.root, id).settings, { maxBytes: MAX_FILE_BYTES, reportInvalidEncoding: true });
    if (text === undefined) throw new ProfileError('not_found', `profile ${id} has no settings`);
    const settings = text === null ? undefined : parseJson(text, this.readSchema);
    if (!settings) throw new ProfileError('invalid', `settings of profile ${id} are not valid`);
    return settings as ProfileSettings;
  }

  updateSettings(id: ProfileId, change: Partial<Omit<ProfileSettings, 'schema'>>): ProfileSettings {
    const next = parse<ProfileSettings>(profileSettingsSchema, { ...this.readSettings(id), ...change, schema: 1 });
    const paths = profilePaths(this.options.root, id);
    const content = settingsJson(next);
    writeToolFiles(next, paths);
    writeFileAtomic(paths.settings, content);
    return next;
  }

  updateDefinition(id: ProfileId, change: { readonly name?: string; readonly colour?: string }): ProfileDefinition {
    this.requireOwner(id);
    const current = this.get(id);
    if (!current) throw new ProfileError('not_found', `no profile ${id}`);
    const next = parse<ProfileDefinition>(profileDefinitionSchema, {
      ...current,
      ...(change.name === undefined ? {} : { name: change.name.trim() }),
      ...(change.colour === undefined ? {} : { colour: change.colour }),
    });
    writeFileAtomic(profilePaths(this.options.root, id).definition, json(next));
    return next;
  }

  private build(id: ProfileId, input: NewProfileInput, createdAt: string = this.now().toISOString()) {
    const definition = parse<ProfileDefinition>(profileDefinitionSchema, { schema: 1, id, name: input.name.trim(), colour: input.colour, createdAt });
    const base = defaultSettings({ isDefaultProfile: id === DEFAULT_PROFILE_ID, claudeConfigDir: profilePaths(this.options.root, id).claude });
    const settings = parse<ProfileSettings>(profileSettingsSchema, { ...base, ...input.settings, schema: 1 });
    return { definition, settings };
  }

  private requireOwner(id: ProfileId): void {
    if (id !== this.options.ownerId) throw new ProfileError('not_owner', `profile ${this.options.ownerId} cannot change or read the settings of ${id}`);
  }
}

/** True when `<root>/profiles` exists. */
export const hasProfilesDirectory = (root: string): boolean => existsSync(rootPaths(root).profiles);

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function settingsJson(settings: ProfileSettings): string {
  const content = json(settings);
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new ProfileError('invalid', 'Profile settings are too large.');
  return content;
}

function parseJson(text: string, schema: z.ZodType): unknown {
  try {
    const result = schema.safeParse(JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** zod types optional keys as `T | undefined`; a parsed object never holds an `undefined` value for them. */
function parse<T>(schema: z.ZodType, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ProfileError('invalid', z.prettifyError(result.error));
  return result.data as T;
}
