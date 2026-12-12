import { isAbsolute, relative, sep } from 'node:path';
import type { z } from 'zod';
import type { IMPORT_RESULTS } from '../schemas';
import { CommandError, type CommandContext } from '../../commands/types';
import { normalizeCandidateCursor } from '../candidateCursor';
import { summaryTextOf } from '../../summary/summaryText';
import type { SourceHandlers } from '../sourceHandlers';
import { PAGE, type ImportCandidate, type ImportSource } from '../types';
import { createSourceFinder } from './discovery';
import { createImportPlacesStore } from './places';
import { createTranscriptScanner } from './scanner';
import { createScanSnapshots } from './scanSnapshots';
import type { SourceHandlerDeps } from './types';

export const matchesText = (haystack: string, needle = ''): boolean => haystack.toLowerCase().includes(needle.trim().toLowerCase());

const cursorOf = (c: ImportCandidate): string => c.lastActiveAt + '|' + c.sessionId;

interface CandidateGroup {
  listed: ImportCandidate;
  resolved?: ImportCandidate;
  copies: Map<string, ImportCandidate>;
}

function pageStart(rows: CandidateGroup[], boundary: string | undefined): number {
  if (boundary === undefined) return 0;
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (cursorOf(rows[mid]!.listed).localeCompare(boundary) >= 0) start = mid + 1;
    else end = mid;
  }
  return start;
}

function largerCandidate(first: ImportCandidate | undefined, next: ImportCandidate): ImportCandidate {
  return first && first.sizeBytes >= next.sizeBytes ? first : next;
}

export function createSourceHandlers(deps: SourceHandlerDeps, now: () => number = Date.now): SourceHandlers & { dispose(): void } {
  const places = createImportPlacesStore(deps);
  const finder = createSourceFinder(deps);
  const scanner = createTranscriptScanner(deps, finder);
  const lifetime = new AbortController();
  let opened = false;

  async function buildScan(selected: Set<string>, signal: AbortSignal) {
    const sources = await finder.find(places.list(), signal);
    opened = true;
    const groups = new Map<string, CandidateGroup>();
    for (const source of sources) {
      if (!selected.has(source.sourceId)) continue;
      for await (const row of scanner.scan(source, signal)) {
        const key = row.sessionId.toLowerCase();
        const group = groups.get(key);
        if (group) {
          group.copies.set(row.sourceId, row);
          group.listed = largerCandidate(group.listed, row);
        } else {
          groups.set(key, { listed: row, copies: new Map([[row.sourceId, row]]) });
        }
      }
    }
    const byId = new Map<string, ImportSource>();
    const folders = new Map<string, Pick<ImportSource, 'sourceId' | 'profileId'>>();
    const ownMembership = new Map<string, Set<string>>();
    const rows = [...groups.values()].sort((a, b) => cursorOf(b.listed).localeCompare(cursorOf(a.listed)));
    if (sources.length) {
      // Each discovery owns its catalog. Keep only the facts used by these rows and their exact lookups.
      const catalog = finder.details(sources[0]!)!.catalog;
      const listedSources = new Set<string>();
      const copySources = new Set<string>();
      const retained: typeof catalog = { sourceIds: ownMembership, accounts: new Map(), desktop: new Map(),
        prior: new Set(), transcripts: new Map() };
      for (const [id, group] of groups) {
        const ids = catalog.sourceIds.get(id);
        if (ids) {
          ownMembership.set(id, ids);
          for (const sourceId of ids) copySources.add(sourceId);
        }
        for (const sourceId of group.copies.keys()) listedSources.add(sourceId);
        const meta = catalog.desktop.get(id);
        if (meta) {
          retained.desktop.set(id, meta);
          const account = catalog.accounts.get(meta.accountId);
          if (account) retained.accounts.set(meta.accountId, account);
        }
      }
      for (const source of sources) {
        const details = finder.details(source)!;
        if (copySources.has(source.sourceId)) folders.set(details.folder, { ...source });
        if (listedSources.has(source.sourceId) && source.incomplete && source.kind === 'claude') byId.set(source.sourceId, source);
        details.catalog = retained;
        details.files = [];
      }
    }
    signal.throwIfAborted();
    return { rows, byId, folders, ownMembership };
  }

  const snapshots = createScanSnapshots<Awaited<ReturnType<typeof buildScan>>>(now, lifetime.signal);

  async function resolveGroup(group: CandidateGroup, byId: ReadonlyMap<string, ImportSource>, signal: AbortSignal) {
    if (group.resolved) return group.resolved;
    let largest: ImportCandidate | undefined;
    for (const copy of group.copies.values()) {
      const source = byId.get(copy.sourceId);
      const resolved = source
        ? await scanner.resolveListed(source, copy.sessionId, signal, copy) : copy;
      if (resolved) largest = largerCandidate(largest, resolved);
    }
    if (largest) group.resolved = largest;
    return largest;
  }

  async function run<T>(ctx: CommandContext, work: (signal: AbortSignal) => T | Promise<T>, sourceId?: string): Promise<T> {
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, lifetime.signal]) : lifetime.signal;
    if (signal.aborted) throw new Error('Import cancelled.');
    try {
      const result = await work(signal);
      signal.throwIfAborted();
      return result;
    } catch {
      if (signal.aborted) throw new Error('Import cancelled.');
      throw new Error(sourceId && /^[a-f0-9]{64}$/.test(sourceId) ? 'Cannot read import source ' + sourceId : 'Cannot read or update import places.');
    }
  }

  function candidatePage(input: Parameters<SourceHandlers['import_candidates']>[0], ctx: CommandContext, normalized?: string) {
    return run(ctx, async signal => {
      const { id, scan, boundary, retained } = await snapshots.open(normalized, input.sourceIds, selected => buildScan(selected, signal));
      const firstCursor = id + '~';
      const cursor = firstCursor + (boundary ?? '');
      const { rows, byId, folders, ownMembership } = scan;
      const own = deps.ownFolder();
      const ownFolder = own && deps.fs.realpath(own);
      const ownSource = ownFolder && folders.get(ownFolder);
      const hasSession = input.hideImported && ownSource ? deps.sessionMembership(deps.profileId) : undefined;
      const items: ImportCandidate[] = [];
      let lastScanCursor = '';
      for (let at = pageStart(rows, boundary); at < rows.length; at += PAGE) {
        const batch = rows.slice(at, at + PAGE).filter(({ listed }) =>
          (!input.hideArchived || !listed.archived) && matchesText(listed.title, input.query));
        if (!batch.length) continue;
        const history = deps.importedIds(batch.map(group => group.listed.sessionId));
        for (const group of batch) {
          signal.throwIfAborted();
          const row = group.listed;
          const imports = history.get(row.sessionId) ?? [];
          if (input.hideImported && (imports.some(r => r.state === 'pending' || r.state === 'running' || r.state === 'imported')
            || (ownSource && ownMembership.get(row.sessionId.toLowerCase())?.has(ownSource.sourceId) && hasSession?.(row.sessionId)))) continue;
          if (items.length === PAGE) return { items, firstCursor, cursor, next: firstCursor + lastScanCursor };
          const resolved = await resolveGroup(group, byId, signal);
          if (!resolved) continue;
          const current = retained ? scanner.refreshListed(resolved, signal) : resolved;
          items.push({ ...current, imports });
          lastScanCursor = cursorOf(row);
        }
      }
      return { items, firstCursor, cursor };
    }, input.sourceIds.length === 1 ? input.sourceIds[0] : undefined);
  }

  return {
    dispose() { lifetime.abort(); opened = false; },
    import_places_get: (_, ctx) => run(ctx, () => ({ places: places.list() })),
    import_place_add: (_, ctx) => run(ctx, async signal => {
      const path = await deps.chooseDirectory();
      signal.throwIfAborted();
      if (path === undefined) return { cancelled: true };
      const place = places.add(path);
      snapshots.clear();
      return { place };
    }),
    import_place_set: ({ placeId, enabled }, ctx) => run(ctx, () => {
      places.setEnabled(placeId, enabled);
      snapshots.clear();
      return { place: places.list().find(p => p.placeId === placeId)! };
    }),
    import_place_remove: ({ placeId }, ctx) => run(ctx, () => {
      const removed = places.list().some(place => place.placeId === placeId);
      places.remove(placeId);
      if (removed) snapshots.clear();
      return { removed };
    }),
    import_sources: (_, ctx) => run(ctx, async signal => {
      snapshots.clear();
      const sources = await finder.find(places.list(), signal);
      opened = true;
      return { sources };
    }),
    import_candidates: async (input, ctx) => {
      const normalized = input.cursor === undefined ? undefined : normalizeCandidateCursor(input.cursor);
      if (input.cursor !== undefined && normalized === undefined) throw new CommandError('invalid_input', 'Invalid candidate cursor.');
      return candidatePage(input, ctx, normalized);
    },
    import_preview: (input, ctx) => run(ctx, async signal => {
      const warnings: z.infer<typeof IMPORT_RESULTS.import_preview>['warnings'] = [];
      const selected = new Map<string, Set<string>>();
      for (const item of input.items) {
        const ids = selected.get(item.sourceId) ?? new Set<string>();
        ids.add(item.sessionId.toLowerCase());
        selected.set(item.sourceId, ids);
      }
      const sources = opened ? await finder.find(places.list(), signal) : [];
      const candidates = new Map<string, ImportCandidate>();
      for (const source of sources) {
        const ids = selected.get(source.sourceId);
        if (!ids) continue;
        for await (const row of scanner.scan(source, signal, ids)) {
          const id = row.sessionId.toLowerCase();
          if (ids.has(id)) {
            const key = source.sourceId + '/' + id;
            if (row.sizeBytes > (candidates.get(key)?.sizeBytes ?? -1)) candidates.set(key, row);
          }
        }
      }
      const login = candidates.size ? deps.targetLogin(input.targetProfileId) : undefined;
      const target = candidates.size ? deps.providerOf(input.targetProfileId) : undefined;
      const inTarget = input.targetProfileId === deps.profileId && deps.sessionMembership(deps.profileId);
      const byId = new Map<string, ImportSource>(sources.map(s => [s.sourceId, s]));
      for (const { sourceId, sessionId } of input.items) {
        const row = candidates.get(sourceId + '/' + sessionId.toLowerCase());
        const warn = (kind: (typeof warnings)[number]['kind'], detail: string) => warnings.push({ sessionId, kind, detail });
        if (!row?.cwdExists) warn('folder_gone', 'The working directory is unavailable.');
        if (!row) continue;
        if (row.account?.email && login && row.account.email.toLowerCase() !== login.toLowerCase()) {
          const sourceAccount = summaryTextOf(row.account.email.toWellFormed(), 320);
          const targetAccount = summaryTextOf(login.toWellFormed(), 320);
          const origin = row.accountFrom === 'folder' ? 'The source folder is signed in as' : 'The desktop session belongs to';
          const note = row.accountFrom === 'folder' ? ' Older sessions may use another account.' : '';
          warn('account_differs', origin + ' ' + sourceAccount + '. The target is signed in as ' + targetAccount + '.' + note);
        }
        if (row.maybeRunning) warn('may_be_running', 'The transcript changed in the last two minutes.');
        if (inTarget && inTarget(sessionId)) warn('already_in_target', 'The target profile already has this session.');
        if (byId.get(row.sourceId)?.profileId) warn('from_agent_folder', 'Agents can write transcripts in the source profile folder.');
        if (target === 'srt' && row.cwd && isAbsolute(row.cwd)) {
          const path = relative(row.cwd, deps.fs.realpath(deps.home) ?? deps.home);
          if (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)) warn('wide_cwd', 'Resuming makes the home directory or a parent writable.');
        }
      }
      return { warnings };
    }, input.items[0]?.sourceId),
  };
}
