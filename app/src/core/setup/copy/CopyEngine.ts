import { createHash } from 'node:crypto';
import { readOwnJsonObject } from '../../claudefs/claudeJson';
import { dirname, join } from 'node:path';
import { CLAUDE_JSON_MAX_BYTES, claudeJsonPath, isSafeServerName, mcpServersOf, previewServer, readJsonObject } from './claudeJson';
import type { CopyFs } from './fsPort';
import { displayFolder, sensitivePaths } from './links';
import { listPlugins } from './plugins';
import { previewSettings, rewriteSettings, sourceSpellings } from './settingsFile';
import { listSources, type OtherProfile, type SourceDeps } from './sources';
import {
  COPY_ITEM_IDS,
  COPY_MAX_BYTES,
  COPY_MAX_FILES,
  CopyError,
  PREVIEW_LIST_MAX,
  RESULT_LIST_MAX,
  type CopyApplyInput,
  type CopyItemId,
  type CopyItemPreview,
  type CopyListing,
  type CopyPreview,
  type CopyResult,
  type OutsideLink,
  type SkippedEntry,
} from './types';
import { walkItem, type FoundOutsideLink, type LinkRules, type WalkedFile } from './walk';

const SETTINGS_MAX_BYTES = 1024 * 1024;

export interface CopyEngineDeps {
  readonly fs: CopyFs;
  readonly home: string;
  /** The app root, which no link out of a source may lead into. */
  readonly appRoot?: string;
  /** The home folders whose secret folders no copy may read. Default: `home`. */
  readonly sensitiveHomes?: readonly string[];
  /** Compare paths without the case of letters. Default: true on macOS, whose volumes fold case. */
  readonly foldCase?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => Date;
  /** The Claude folder the profile owns, the target of every copy. Undefined when the profile uses the CLI's own folder. */
  readonly target: () => string | undefined;
  /** The Claude folders of the other profiles of the app. */
  readonly others: () => readonly OtherProfile[];
  /** True while a session of this profile runs. The CLI rewrites `.claude.json` then. */
  readonly hasRunningSession: () => boolean;
}

/** `source` is the real path the copy read from. */
export type CopyApplyResult = CopyResult & { readonly appliedAt: string; readonly source: string };

const cap = <T>(list: readonly T[]): T[] => list.slice(0, RESULT_LIST_MAX);

/**
 * The copy from a Claude folder into the profile's own (0052 section 6). Only the names of `COPY_ITEM_IDS`, the
 * `mcpServers` of the source's `.claude.json` and the two plugin lists are read; nothing else of the source is touched,
 * and nothing is written outside the target folder.
 */
export class CopyEngine {
  private previewSource: { typed: string; real: string; settingsPresent: boolean; settingsReal: string | undefined; settingsHash: string | undefined } | undefined;
  constructor(private readonly deps: CopyEngineDeps) {}

  private get sourceDeps(): SourceDeps {
    return { fs: this.deps.fs, home: this.deps.home, env: this.deps.env };
  }

  private requireTarget(): string {
    const target = this.deps.target();
    if (target === undefined) throw new CopyError('invalid', 'this profile uses the Claude folder of the CLI, so there is no folder of its own to copy into');
    return target;
  }

  listSources(): CopyListing {
    const target = this.deps.target();
    return { sources: target === undefined ? [] : listSources(this.sourceDeps, target, this.deps.others()) };
  }

  /** The real path of the source. Links and `..` are resolved for reads; the typed path also participates in rewriting. */
  private resolveSource(source: string, target: string): string {
    const { fs } = this.deps;
    if (!source.startsWith('/')) throw new CopyError('invalid', 'the source must be an absolute path');
    const real = fs.realpath(source);
    if (real === undefined || fs.stat(real)?.kind !== 'directory') throw new CopyError('not_found', 'the source is not a folder');
    if (real === (fs.realpath(target) ?? target)) throw new CopyError('invalid', 'the source is the folder of this profile');
    return real;
  }

  private rules(sourceReal: string, ticked: ReadonlySet<string>): LinkRules {
    const { fs, home } = this.deps;
    const foldCase = this.deps.foldCase ?? process.platform === 'darwin';
    const configured = this.deps.env['CLAUDE_CONFIG_DIR'];
    const sensitive = sensitivePaths(fs, {
      homes: this.deps.sensitiveHomes ?? [home],
      claudeFolders: [...(configured?.startsWith('/') ? [configured] : []), ...this.deps.others().map((other) => other.claudeDir)],
      appRoot: this.deps.appRoot,
      sourceReal,
      accountFile: claudeJsonPath(fs, home, sourceReal),
      foldCase,
    });
    return { ticked, foldCase, refusesTarget: (real) => sensitive.refusesTarget(real), isSensitive: (real) => sensitive.isSensitive(real) };
  }

  private spellings(sourceReal: string, typed: string): string[] {
    const { fs, home } = this.deps;
    return sourceSpellings(sourceReal, typed, [home, fs.realpath(home) ?? home]);
  }

  private describeLink(link: FoundOutsideLink): OutsideLink {
    const { fs, home } = this.deps;
    const folder = link.kind === 'directory' ? link.real : dirname(link.real);
    return { id: link.id, item: link.item, name: link.name, targetDir: displayFolder(fs, home, folder), ...(link.refused ? { refused: 'sensitive' as const } : {}) };
  }

  preview(input: { readonly source: string; readonly outsideLinks?: readonly string[] }): CopyPreview {
    const { fs, home } = this.deps;
    const target = this.requireTarget();
    const source = this.resolveSource(input.source, target);
    const rules = this.rules(source, new Set(input.outsideLinks ?? []));

    const items: CopyItemPreview[] = [];
    const outsideLinks: OutsideLink[] = [];
    let settings: CopyPreview['settings'];
    let settingsReal: string | undefined;
    let settingsHash: string | undefined;
    for (const id of COPY_ITEM_IDS) {
      const resolved = fs.stat(join(source, id));
      const present = fs.lstat(join(source, id)) !== undefined;
      if (!present) continue;
      const walked = walkItem(fs, source, id, rules);
      const listed = new Set(walked.outsideLinks.map((link) => link.id));
      outsideLinks.push(...walked.outsideLinks.map((link) => this.describeLink(link)));
      items.push({
        id,
        kind: resolved?.kind === 'directory' ? 'directory' : 'file',
        files: walked.files.length,
        bytes: walked.bytes,
        existsInTarget: fs.lstat(join(target, id)) !== undefined,
        skipped: walked.skipped.filter((entry) => !listed.has(entry.path)).slice(0, PREVIEW_LIST_MAX),
        overLimit: walked.overLimit,
      });
      if (id === 'settings.json' && walked.files.length === 1) {
        settingsReal = walked.files[0]!.abs;
        const bytes = readBytes(fs, settingsReal, SETTINGS_MAX_BYTES);
        const text = bytes?.toString('utf8');
        settingsHash = bytes === undefined ? undefined : createHash('sha256').update(bytes).digest('hex');
        if (text !== undefined) settings = previewSettings(text, this.spellings(source, input.source));
      }
    }

    const mcp = readJsonObject(fs, claudeJsonPath(fs, home, source), CLAUDE_JSON_MAX_BYTES);
    const targetServers = this.targetServers(target);
    const servers = mcp.kind === 'ok' ? mcpServersOf(mcp.value) : {};
    const mcpServers = Object.keys(servers)
      .filter(isSafeServerName)
      .sort()
      .map((name) => previewServer(name, servers[name], targetServers.has(name), this.spellings(source, input.source)));

    const lists = listPlugins(fs, source, target);
    this.previewSource = { typed: input.source, real: source, settingsPresent: items.some((item) => item.id === 'settings.json'), settingsReal, settingsHash };
    return {
      source,
      typedSource: input.source,
      target,
      items,
      ...(settings === undefined ? {} : { settings }),
      mcpServers,
      outsideLinks,
      mcpUnreadable: mcp.kind === 'unreadable',
      marketplaces: lists.marketplaces,
      plugins: lists.plugins,
      limits: { maxBytes: COPY_MAX_BYTES, maxFiles: COPY_MAX_FILES },
    };
  }

  /** Names of the servers the target's `.claude.json` holds already. */
  private targetServers(target: string): ReadonlySet<string> {
    const read = readOwnJsonObject(join(target, '.claude.json'), CLAUDE_JSON_MAX_BYTES);
    return new Set(read.kind === 'ok' ? Object.keys(mcpServersOf(read.value)) : []);
  }

  apply(input: CopyApplyInput): CopyApplyResult {
    const { fs, home } = this.deps;
    const target = this.requireTarget();
    const source = this.resolveSource(input.source, target);
    if (this.previewSource !== undefined && (input.source !== this.previewSource.typed || source !== this.previewSource.real)) throw new CopyError('invalid', 'the source link changed; preview the folder again before copying');
    const items = [...new Set(input.items)];
    const ticked = [...new Set(input.outsideLinks ?? [])];
    const names = [...new Set(input.mcpServers)];
    if (items.length === 0 && names.length === 0) throw new CopyError('invalid', 'nothing is ticked to copy');
    for (const id of items) if (!COPY_ITEM_IDS.includes(id)) throw new CopyError('invalid', `${String(id)} is not a name that can be copied`);
    if (names.length > 0 && this.deps.hasRunningSession()) {
      throw new CopyError('session_running', 'a session of this profile is running and rewrites the server list; close the login terminal and the other sessions first');
    }

    const rules = this.rules(source, new Set(ticked));
    const walks = items.map((id) => ({ id, walked: walkItem(fs, source, id, rules) }));
    this.checkTicked(source, items, ticked, walks.flatMap(({ walked }) => walked.outsideLinks));
    const settingsFile = walks.find(({ id }) => id === 'settings.json')?.walked.files[0];
    const settingsTarget = fs.lstat(join(target, 'settings.json'));
    const writesSettings = settingsFile !== undefined && (settingsTarget === undefined || (input.replace && settingsTarget.kind === 'file'));

    const settingsData = settingsFile === undefined ? undefined : readBytes(fs, settingsFile.abs, SETTINGS_MAX_BYTES);
    if (writesSettings && (settingsData !== undefined || this.previewSource?.settingsHash !== undefined)) {
      if (this.previewSource?.settingsHash === undefined) throw new CopyError('invalid', 'settings.json is not copied because its environment names have not been previewed; read again before copying');
      if (settingsFile?.abs !== this.previewSource?.settingsReal || settingsData === undefined || createHash('sha256').update(settingsData).digest('hex') !== this.previewSource?.settingsHash) throw new CopyError('invalid', 'the settings file path or content changed; read again before copying');
    }
    const files = walks.reduce((sum, { walked }) => sum + walked.files.length, 0);
    const bytes = walks.reduce((sum, { walked }) => sum + walked.bytes, 0);
    if (walks.some(({ walked }) => walked.overLimit) || files > COPY_MAX_FILES || bytes > COPY_MAX_BYTES) {
      throw new CopyError('limit', `the ticked items hold more than ${COPY_MAX_FILES} files or ${COPY_MAX_BYTES / (1024 * 1024)} MiB; tick fewer items`);
    }

    const servers = names.length === 0 ? undefined : this.pickServers(source, names, claudeJsonPath(fs, home, source));
    const targetFile = join(target, '.claude.json');
    const targetJson = servers === undefined ? undefined : readOwnJsonObject(targetFile, CLAUDE_JSON_MAX_BYTES);
    if (targetJson?.kind === 'unreadable') throw new CopyError('unreadable_target', 'the .claude.json of this profile cannot be read, so nothing was merged into it');

    const copied: string[] = [];
    const replaced: string[] = [];
    const skipped: SkippedEntry[] = walks.flatMap(({ walked }) => walked.skipped);
    if (items.includes('settings.json') && this.previewSource?.settingsPresent && fs.lstat(join(source, 'settings.json')) === undefined) skipped.push({ path: 'settings.json', reason: 'missing-source' });
    let hookPathsRewritten = 0;
    let sourcePathReferencesLeft = 0;
    let sourcePathPlaces: readonly string[] = [];
    const missingHookFiles = new Set<string>();

    fs.ensureDir(target);
    const spellings = this.spellings(source, input.source);
    for (const { walked } of [...walks].sort((a, b) => Number(a.id === 'settings.json') - Number(b.id === 'settings.json'))) {
      for (const file of walked.files) {
        const missing = new Set<string>();
        const data = file.rel === 'settings.json' ? this.settingsBytes(settingsData, spellings, source, target, missing) : { bytes: fs.readFile(file.abs) };
        if (data.bytes === undefined) {
          skipped.push({ path: file.rel, reason: 'unreadable' });
          continue;
        }
        const outcome = file.rel === 'settings.json' && !writesSettings
          ? (input.replace && settingsTarget?.kind === 'symlink' ? 'target-is-a-link' : 'exists')
          : this.writeFile(target, file, data.bytes, input.replace);
        if (outcome === 'written' || outcome === 'replaced') {
          copied.push(file.rel);
          if (outcome === 'replaced') replaced.push(file.rel);
          if (file.rel === 'settings.json' && 'rewrite' in data && data.rewrite !== undefined) {
            for (const path of missing) missingHookFiles.add(path);
            hookPathsRewritten = data.rewrite.hookPathsRewritten;
            sourcePathReferencesLeft = data.rewrite.sourcePathReferencesLeft;
            sourcePathPlaces = data.rewrite.sourcePathPlaces;
          }
        } else {
          skipped.push({ path: file.rel, reason: outcome });
        }
      }
    }

    if (servers !== undefined && targetJson !== undefined) {
      if (this.deps.hasRunningSession()) throw new CopyError('session_running', 'a session of this profile started while the files were copied; the servers were not merged');
      const current = targetJson.kind === 'ok' ? targetJson.value : {};
      const existing = mcpServersOf(current);
      const merged: Record<string, unknown> = { ...existing };
      let changed = false;
      for (const [name, entry] of servers) {
        const present = Object.hasOwn(existing, name);
        if (present && !input.replace) {
          skipped.push({ path: `mcpServers/${name}`, reason: 'exists' });
          continue;
        }
        merged[name] = entry;
        copied.push(`mcpServers/${name}`);
        if (present) replaced.push(`mcpServers/${name}`);
        changed = true;
      }
      if (changed) fs.writeReplace(targetFile, Buffer.from(`${JSON.stringify({ ...current, mcpServers: merged }, null, 2)}\n`), 0o600);
    }

    return {
      copied: cap(copied),
      skipped: cap(skipped),
      replaced: cap(replaced),
      sourcePathReferencesLeft,
      sourcePathPlaces: cap(sourcePathPlaces),
      missingHookFiles: cap([...missingHookFiles]),
      hookPathsRewritten,
      truncated: copied.length > RESULT_LIST_MAX || skipped.length > RESULT_LIST_MAX || replaced.length > RESULT_LIST_MAX,
      appliedAt: this.deps.now().toISOString(),
      source,
    };
  }

  /**
   * Every ticked id must name a link of the source, and none of them may be refused. A link of an item that is not ticked
   * is known but not copied. Nothing is copied when the check fails.
   */
  private checkTicked(source: string, items: readonly CopyItemId[], ticked: readonly string[], found: readonly FoundOutsideLink[]): void {
    const known = new Map(found.map((link) => [link.id, link]));
    if (ticked.some((id) => !known.has(id))) {
      const rules = this.rules(source, new Set());
      for (const item of COPY_ITEM_IDS.filter((id) => !items.includes(id))) {
        for (const link of walkItem(this.deps.fs, source, item, rules).outsideLinks) known.set(link.id, link);
      }
    }
    for (const id of ticked) {
      const link = known.get(id);
      if (link === undefined) throw new CopyError('invalid', `${id} is not a link out of its item`);
      if (link.refused) throw new CopyError('invalid', `${id} leads into a folder that holds secrets or the data of this app and cannot be copied`);
    }
  }

  /** The entries of the ticked servers, read from the source now: the preview never carried them. */
  private pickServers(source: string, names: readonly string[], file: string): Map<string, unknown> {
    const read = readJsonObject(this.deps.fs, file, CLAUDE_JSON_MAX_BYTES);
    if (read.kind !== 'ok') throw new CopyError('not_found', 'the source has no readable .claude.json with servers');
    const servers = mcpServersOf(read.value);
    const picked = new Map<string, unknown>();
    for (const name of names) {
      if (!isSafeServerName(name) || !Object.hasOwn(servers, name)) throw new CopyError('not_found', `the source has no server named ${name}`);
      picked.set(name, structuredClone(servers[name]));
    }
    return picked;
  }

  private settingsBytes(bytes: Buffer | undefined, spellings: readonly string[], source: string, target: string, missing: Set<string>): { bytes: Buffer | undefined; rewrite?: ReturnType<typeof rewriteSettings> } {
    if (bytes === undefined) return { bytes: undefined };
    const rewrite = rewriteSettings(bytes.toString('utf8'), spellings, target, true, (suffix) => {
      const relative = `hooks${suffix}`.replace(/\/[*?].*$/, '');
      if (relative.split('/').some((part) => part === '..') || /[$`{}]/.test(relative)) return false;
      let path = target;
      for (const part of relative.split('/')) {
        if (part === '') continue;
        path = join(path, part);
        const info = this.deps.fs.lstat(path);
        if (info === undefined) { if (this.deps.fs.stat(join(source, relative))?.kind === 'file') missing.add(relative); return false; }
        if (!['file', 'directory'].includes(info.kind)) return false;
      }
      return (this.deps.fs.lstat(path)?.kind === 'file' || (/\/[*?]/.test(suffix) && this.deps.fs.lstat(path)?.kind === 'directory'));
    });
    const repairable = rewriteSettings(bytes.toString('utf8'), spellings, target, true, (suffix) => {
      const relative = `hooks${suffix}`.replace(/\/[*?].*$/, '');
      return missing.has(relative);
    });
    return { bytes: rewrite.hookPathsRewritten === 0 ? bytes : Buffer.from(rewrite.text), rewrite: { ...rewrite, sourcePathPlaces: rewrite.sourcePathPlaces.filter((place) => repairable.sourcePathPlaces.includes(place)) } };
  }

  /** Writes one file below the target. Directories on the way must be real directories of the target. */
  private writeFile(target: string, file: WalkedFile, data: Buffer, replace: boolean): 'written' | 'replaced' | 'exists' | 'target-is-a-link' {
    const { fs } = this.deps;
    const parts = file.rel.split('/');
    let directory = target;
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      const info = fs.lstat(directory);
      if (info === undefined) fs.ensureDir(directory);
      else if (info.kind === 'symlink') return 'target-is-a-link';
      else if (info.kind !== 'directory') return 'exists';
    }
    const destination = join(dirname(join(target, file.rel)), parts.at(-1) ?? '');
    const mode = 0o600 | (file.mode & 0o100);
    const existing = fs.lstat(destination);
    if (existing === undefined) return fs.writeNew(destination, data, mode) ? 'written' : 'exists';
    if (!replace) return 'exists';
    if (existing.kind === 'directory') return 'exists';
    fs.writeReplace(destination, data, mode);
    return 'replaced';
  }
}

function readBytes(fs: CopyFs, path: string, maxBytes: number): Buffer | undefined {
  const info = fs.stat(path);
  if (info?.kind !== 'file' || info.size > maxBytes) return undefined;
  const bytes = fs.readFile(path);
  return bytes !== undefined && bytes.length <= maxBytes ? bytes : undefined;
}
