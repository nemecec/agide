import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { CLAUDE_JSON_MAX_BYTES, claudeJsonPath, type ClaudeFs } from '../../claudefs';
import { DESKTOP_META_MAX_BYTES, IMPORT_TOOLTIP_MAX, PARENT_DEPTH, PARENT_ENTRIES, type ImportPlace, type ImportSource, type SourceFinder, type TranscriptLookup } from '../types';
import { largerFile, transcriptFile, type FileEntry } from './transcriptFile';
import type { SourceHandlerDeps } from './types';

const uuid = z.string().uuid();
/** Without U+FFFD, which can stand for a malformed byte of the file. */
const intact = z.string().max(4096).refine((text) => !text.includes('\uFFFD'));
const accountFields = z.object({
  emailAddress: intact.min(1), organizationName: intact.optional(), accountUuid: uuid,
});

function sourceLogin(fs: ClaudeFs, home: string, folder: string): Pick<ImportSource, 'account' | 'accountNote'> {
  const path = claudeJsonPath(fs, fs.realpath(home) ?? home, folder, { noFollow: true });
  const json = fs.readJsonObjectNoFollow(path, CLAUDE_JSON_MAX_BYTES, { replaceMalformed: true });
  if (json.kind === 'link') return { accountNote: 'link' };
  if (json.kind !== 'ok') return {};
  const parsed = accountFields.safeParse(json.value['oauthAccount']);
  if (!parsed.success) return {};
  const { emailAddress, organizationName, accountUuid } = parsed.data;
  return { account: { email: emailAddress, accountUuid, ...(organizationName === undefined ? {} : { organization: organizationName }) } };
}

export function readSourceAccount(fs: ClaudeFs, home: string, folder: string): ImportSource['account'] {
  return sourceLogin(fs, home, folder).account;
}

interface Budget { left: number }
interface Shape { folder: string; kind: ImportSource['kind']; files: FileEntry[]; projects?: readonly string[]; selectedFile?: FileEntry }
interface FoundShape extends Shape { complete: boolean }

function mergeFiles(kind: Shape['kind'], files: FileEntry[]) {
  const largest = new Map<string, FileEntry>();
  for (const file of files) {
    const key = kind === 'claude' ? file.id.toLowerCase() : file.path;
    largest.set(key, largerFile(largest.get(key), file));
  }
  return [...largest.values()];
}

type Steps<T> = Generator<void, T>;

function projectListings(fs: ClaudeFs) {
  const listings = new Map<string, { names: string[]; remaining?: Iterator<string> }>();
  return {
    *read(path: string, budget: Budget): Steps<readonly string[]> {
      let listing = listings.get(path);
      if (!listing) {
        if (!budget.left || fs.lstatFull(path)?.kind !== 'directory') return [];
        listing = { names: [], remaining: fs.entriesNoFollow(path)[Symbol.iterator]() };
        listings.set(path, listing);
      }
      while (listing.remaining && budget.left) {
        const entry = listing.remaining.next();
        if (entry.done) {
          delete listing.remaining;
          break;
        }
        listing.names.push(entry.value);
        budget.left--;
        yield;
      }
      return listing.remaining ? [] : listing.names;
    },
    close() {
      for (const listing of listings.values()) listing.remaining?.return?.();
    },
  };
}

function* names(fs: ClaudeFs, path: string, budget: Budget): Generator<string> {
  if (!budget.left || fs.lstatFull(path)?.kind !== 'directory') return;
  for (const name of fs.entriesNoFollow(path)) {
    budget.left--;
    yield name;
    if (!budget.left) return;
  }
}

function* shape(fs: ClaudeFs, folder: string, budget: Budget, listings: ReturnType<typeof projectListings>, first: boolean, lookup?: TranscriptLookup): Steps<Shape | undefined> {
  const files: FileEntry[] = [];
  const projects = join(folder, 'projects');
  const projectNames = yield* listings.read(projects, budget);
  if (lookup?.folder === folder) {
    const file = yield* transcriptFile(fs, folder, lookup.sessionId, projectNames);
    return file && { folder, kind: 'claude', files: [file], selectedFile: file };
  }
  for (const project of projectNames) {
    yield;
    const directory = join(projects, project);
    for (const name of names(fs, directory, budget)) {
      yield;
      const id = name.slice(0, -6);
      if (!name.endsWith('.jsonl') || !uuid.safeParse(id).success) continue;
      const path = join(directory, name);
      const stat = fs.lstatFull(path);
      if (stat?.kind !== 'file' || stat.uid !== fs.currentUid) continue;
      files.push({ id, path, size: stat.size });
      if (first || lookup !== undefined) return { folder, kind: 'claude', files };
    }
  }
  if (files.length) {
    return { folder, kind: 'claude', files: mergeFiles('claude', files), projects: projectNames };
  }
  const sessions = join(folder, 'claude-code-sessions');
  for (const id of names(fs, sessions, budget)) {
    yield;
    if (!uuid.safeParse(id).success) continue;
    const account = join(sessions, id);
    for (const org of names(fs, account, budget)) {
      yield;
      const directory = join(account, org);
      for (const name of names(fs, directory, budget)) {
        yield;
        if (!/^local_.*\.json$/u.test(name)) continue;
        const path = join(directory, name);
        const stat = fs.lstatFull(path);
        if (stat?.kind !== 'file' || stat.uid !== fs.currentUid) continue;
        files.push({ id, path, size: stat.size });
        if (first) return { folder, kind: 'desktop', files };
      }
    }
  }
  return files.length ? { folder, kind: 'desktop', files } : undefined;
}

export function placeKind(fs: ClaudeFs, path: string): ImportPlace['kind'] {
  const root = fs.realpath(path);
  if (!root) return 'parent';
  const listings = projectListings(fs);
  try {
    const steps = shape(fs, root, { left: PARENT_ENTRIES }, listings, true);
    let result = steps.next();
    while (!result.done) result = steps.next();
    return result.value ? 'folder' : 'parent';
  } finally { listings.close(); }
}

function* discover(fs: ClaudeFs, place: ImportPlace, found: Map<string, FoundShape>, listings: ReturnType<typeof projectListings>, lookup?: TranscriptLookup): Steps<void> {
  if (!place.enabled || place.removed) return;
  const root = fs.realpath(place.path);
  if (!root || fs.lstatFull(root)?.kind !== 'directory') return;
  const budget = { left: PARENT_ENTRIES };
  function* visit(path: string, depth: number): Steps<void> {
    const previous = found.get(path);
    if (previous?.complete) return;
    const match = yield* shape(fs, path, budget, listings, false, lookup);
    if (match) {
      const files = previous ? mergeFiles(match.kind, [...previous.files, ...match.files]) : match.files;
      found.set(path, { ...match, files, complete: budget.left > 0 });
      return;
    }
    if (lookup?.folder === path || place.kind !== 'parent' || depth >= PARENT_DEPTH) return;
    for (const name of names(fs, path, budget)) {
      yield;
      const child = join(path, name);
      if (fs.lstatFull(child)?.kind === 'directory') yield* visit(child, depth + 1);
    }
  }
  yield* visit(root, 0);
}

export interface DesktopEntry {
  source: ImportSource;
  sessionId: string;
  accountId: string;
  title?: string;
  lastActivityAt?: string;
  archived?: boolean;
  prior: string[];
}

interface Catalog {
  desktop: Map<string, DesktopEntry>;
  prior: Set<string>;
  accounts: Map<string, NonNullable<ImportSource['account']>>;
  sourceIds: Map<string, Set<string>>;
  transcripts: Map<string, { source: ImportSource; id: string; path: string; size: number }>;
}

export interface SourceDetails extends Shape { catalog: Catalog }
export interface LocatedSourceFinder extends SourceFinder {
  details(source: ImportSource): SourceDetails | undefined;
}

const metadataString = (value: unknown) => typeof value === 'string' ? value : undefined;

export function createSourceFinder(deps: Pick<SourceHandlerDeps, 'fs' | 'home' | 'profileFolders' | 'profileOfFolder'>): LocatedSourceFinder {
  const { fs, home } = deps;
  const details = new WeakMap<ImportSource, SourceDetails>();
  return {
    details: source => details.get(source),
    async find(places, signal, lookup) {
      const found = new Map<string, FoundShape>();
      const catalog: Catalog = { desktop: new Map(), prior: new Set(), accounts: new Map(), sourceIds: new Map(), transcripts: new Map() };
      let work = 0;
      const checkpoint = async () => {
        if (++work % 64 === 0) await setImmediate();
        signal.throwIfAborted();
      };
      signal.throwIfAborted();
      const listings = projectListings(fs);
      try {
        for (const place of places) {
          for (const _ of discover(fs, place, found, listings, lookup)) await checkpoint();
        }
      } finally { listings.close(); }
      const profiles = new Map(deps.profileFolders().map(p => [fs.realpath(p.path), p.profileId]));
      const cli = fs.realpath(join(home, '.claude'));
      const sources: ImportSource[] = [];
      for (const match of found.values()) {
        await checkpoint();
        const { folder, files, kind } = match;
        const login = kind === 'claude' ? sourceLogin(fs, home, folder) : {};
        const { account } = login;
        if (account) catalog.accounts.set(account.accountUuid.toLowerCase(), account);
        const profileId = profiles.get(folder) ?? deps.profileOfFolder?.(folder);
        const source = {
          sourceId: createHash('sha256').update(folder).digest('hex'), kind,
          folderName: folder === cli ? '~/.claude' : basename(folder), sessionCount: files.length,
          ...(!match.complete && { incomplete: true as const }),
          ...login, ...(profileId && { profileId }),
        };
        details.set(source, { ...match, catalog });
        sources.push(source);
        for (const { id, path, size } of files) {
          await checkpoint();
          if (kind === 'claude') {
            const key = id.toLowerCase();
            const ids = catalog.sourceIds.get(key) ?? new Set<string>();
            ids.add(source.sourceId);
            catalog.sourceIds.set(key, ids);
            if (size > (catalog.transcripts.get(key)?.size ?? -1)) catalog.transcripts.set(key, { source, id, path, size });
            continue;
          }
          const json = fs.readJsonObjectNoFollow(path, DESKTOP_META_MAX_BYTES);
          if (json.kind !== 'ok') continue;
          const value = json.value;
          const session = uuid.safeParse(value['cliSessionId']);
          if (!session.success) continue;
          const title = metadataString(value['title']);
          const lastActivityAt = metadataString(value['lastActivityAt']);
          const prior = Array.isArray(value['priorCliSessionIds']) ? value['priorCliSessionIds'].filter((v): v is string => uuid.safeParse(v).success) : [];
          for (const old of prior) if (old.toLowerCase() !== session.data.toLowerCase()) catalog.prior.add(old.toLowerCase());
          catalog.desktop.set(session.data.toLowerCase(), { source, sessionId: session.data, accountId: id.toLowerCase(), prior: prior.slice(0, IMPORT_TOOLTIP_MAX),
            ...(title && { title }), ...(lastActivityAt && { lastActivityAt }),
            ...(typeof value['isArchived'] === 'boolean' && { archived: value['isArchived'] }),
          });
        }
      }
      for (const source of sources) {
        if (source.kind !== 'desktop') continue;
        const ids = new Set(details.get(source)!.files.map(file => file.id));
        const account = ids.size === 1 ? catalog.accounts.get(ids.values().next().value!.toLowerCase()) : undefined;
        if (account) Object.assign(source, { account });
      }
      return sources;
    },
  };
}
