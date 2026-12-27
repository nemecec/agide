import { randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { z } from 'zod';
import { ensureDir, readOwnRegularFile, writeFileAtomic } from './fsio';
import { profilePaths, rootPaths } from './paths';
import { gives, mergeSetting, parseSettings, recoverSettings } from './recoverSettings';
import { processLiveness } from './registryStatus';
import { defaultSettings, profileDefinitionSchema, profileIdFromName, profileIdSchema, profileSettingsSchema } from './schemas';
import { renderGitConfig, renderSshConfig, updateGitConfig, writeToolFiles } from './toolFiles';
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

export interface FileProfileStoreOptions {
  /** App root holding `profiles/`. */
  readonly root: string;
  /** The profile whose process uses this store. */
  readonly ownerId: ProfileId;
  readonly now?: () => Date;
  /** Gets each problem of the settings file once, and again when it comes back. */
  readonly onInvalidSettings?: (message: string) => void;
}

/** `ProfileStore` over `<root>/profiles/<id>/`. Files are 0600, directories 0700, writes are atomic. */
export class FileProfileStore implements ProfileStore {
  private readonly profilesDir: string;
  private readonly now: () => Date;
  private told: ReadonlySet<string> = new Set();
  /** The settings of the last read that succeeded. */
  private inForce: ProfileSettings | undefined;

  constructor(private readonly options: FileProfileStoreOptions) {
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
          writeFileAtomic(staged(paths.tools.gitconfig), updateGitConfig('', renderGitConfig(settings, paths)));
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

  /** While the app runs, a file that cannot be read well leaves the settings of the last read in force; the first read has none and throws. */
  readSettings(id: ProfileId): ProfileSettings {
    this.requireOwner(id);
    const notices = new Set<string>();
    try {
      this.inForce = this.load(id, (message) => notices.add(message)).settings;
    } catch (error) {
      if (this.inForce === undefined) throw error;
      notices.add(`${(error as Error).message} The settings that were read before stay in force.`);
    }
    const fresh = [...notices].filter((notice) => !this.told.has(notice));
    this.told = notices;
    for (const notice of fresh) (this.options.onInvalidSettings ?? console.warn)(notice);
    return this.inForce;
  }

  /** Writes the keys of the change over the file; everything else in it stays as the user wrote it. */
  updateSettings(id: ProfileId, change: Partial<Omit<ProfileSettings, 'schema'>>): ProfileSettings {
    this.requireOwner(id);
    const refuse = (error: unknown): never => {
      if (error instanceof ProfileError) throw new ProfileError(error.code, `${error.message} Nothing is saved until the file is correct.`);
      throw error;
    };
    const paths = profilePaths(this.options.root, id);
    let stored: ReturnType<FileProfileStore['load']>;
    try { stored = this.load(id, () => undefined); }
    catch (error) { return refuse(error); }
    const next = parse<ProfileSettings>(profileSettingsSchema, { ...stored.settings, ...change, schema: 1 });
    const file = { ...stored.file };
    for (const key of Object.keys(change) as (keyof typeof change)[]) file[key] = mergeSetting(file[key], stored.settings[key], next[key]);
    const content = settingsJson(file);
    // A wrong value that stays beside the change can make a read leave out the change too.
    const wrong: string[] = [];
    if (!gives(this.recover(id, file, (message) => wrong.push(message)), next)) refuse(new ProfileError('invalid', wrong.join(' ')));
    writeToolFiles(next, paths);
    writeFileAtomic(paths.settings, content);
    this.inForce = next;
    return next;
  }

  private load(id: ProfileId, warn: (message: string) => void): { readonly file: Readonly<Record<string, unknown>>; readonly settings: ProfileSettings } {
    const path = profilePaths(this.options.root, id).settings;
    const text = readOwnRegularFile(path, { maxBytes: MAX_FILE_BYTES, reportInvalidEncoding: true });
    if (text === undefined) throw new ProfileError('not_found', `${path}: Settings could not be read.`);
    if (text === null) throw new ProfileError('invalid', `${path}: Settings are not valid UTF-8.`);
    let file: unknown;
    try { file = parseSettings(text); }
    catch (error) { throw new ProfileError('invalid', `${path}: ${String(error)}.`); }
    return { settings: this.recover(id, file, warn), file: file as Record<string, unknown> };
  }

  private recover(id: ProfileId, file: unknown, warn: (message: string) => void): ProfileSettings {
    const paths = profilePaths(this.options.root, id);
    try {
      return recoverSettings(file, defaultSettings({ isDefaultProfile: id === DEFAULT_PROFILE_ID, claudeConfigDir: paths.claude }), (message) => warn(`${paths.settings}: ${message}`));
    } catch (error) {
      throw error instanceof ProfileError ? new ProfileError(error.code, `${paths.settings}: ${error.message}`) : error;
    }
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

function settingsJson(settings: unknown): string {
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
