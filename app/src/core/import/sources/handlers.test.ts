import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { nodeClaudeFs } from '../../claudefs';
import { expect, it, vi } from 'vitest';
import { IMPORT_RESULTS, importCandidatesInput } from '../schemas';
import { CommandRegistry } from '../../commands/CommandRegistry';
import { notBuiltHandlers } from '../../commands/commandTable';
import { IMPORT_COMMANDS, registerImportCommands } from '../commands';
import { DIRECTORY_REFUSALS, PAGE, PARENT_ENTRIES, type ImportState } from '../types';
import { fixture } from './fixtures';
import { directoryRule, type DirectoryRule } from '../directoryRule';
import { createSourceHandlers } from './index';
import { createScanSnapshots } from './scanSnapshots';

const ctx = { caller: { kind: 'ui' } } as const;
const filters = { hideArchived: true, hideImported: true };
const targetWith = (refusesDirectory: DirectoryRule) => ({ loginEmail: 'different', refusesDirectory });

it('opens the directory picker, revives a removed place and cancels without writing', async () => {
  const f = fixture();
  const picker = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined);
  f.deps.chooseDirectory = picker;
  const h = createSourceHandlers(f.deps);
  const entries = vi.spyOn(f.fs, 'entriesNoFollow');
  await h.import_places_get({}, ctx);
  expect(entries).not.toHaveBeenCalled();
  await h.import_place_remove({ placeId: 'default:claude' }, ctx);
  const before = f.fs.readFile('/app/imports/places.json');
  expect(await h.import_place_add({}, ctx)).toEqual({ cancelled: true });
  expect(f.fs.readFile('/app/imports/places.json')).toEqual(before);
  picker.mockResolvedValueOnce(f.cli);
  expect(await h.import_place_add({}, ctx)).toMatchObject({ place: { placeId: 'default:claude' } });
  expect(await h.import_place_set({ placeId: 'default:claude', enabled: false }, ctx)).toMatchObject({ place: { enabled: false } });
  expect(await h.import_place_remove({ placeId: 'unknown' }, ctx)).toEqual({ removed: false });
  expect(picker).toHaveBeenCalledTimes(2);
  expect(entries).not.toHaveBeenCalled();
});

it('pages in activity order and deduplicates by size before matching titles', async () => {
  const f = fixture();
  for (let i = 0; i < PAGE + 1; i++) {
    f.transcript(f.cli, [{ type: 'user', cwd: f.home, message: { content: 'topic' }, timestamp: new Date(i * 1000).toISOString() }], randomUUID());
  }
  f.transcript(f.cli, [{ type: 'ai-title', aiTitle: 'small' }]);
  f.transcript(f.profile, [{ type: 'custom-title', customTitle: 'larger chosen title', timestamp: '2021-01-02T03:04:05Z' }]);
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const sourceIds = sources.map(s => s.sourceId);
  const page = async (extra = {}) => IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...filters, sourceIds, ...extra }, ctx));
  const first = await page();
  const last = await page({ cursor: first.next });
  expect(first.items).toHaveLength(PAGE);
  expect(first.items[0]?.title).toBe('larger chosen title');
  expect(last.items.map(c => c.lastActiveAt)).toEqual([new Date(1000).toISOString(), new Date(0).toISOString()]);
  expect(last.next).toBeUndefined();
  expect((await page({ query: ' ChOsEn ' })).items).toHaveLength(1);
  expect((await page({ query: 'small' })).items).toHaveLength(0);
});

it.each(['pending', 'running', 'imported', 'failed', 'cancelled'] as const)('uses global %s history and the archive filter', async state => {
  const f = fixture();
  f.transcript(f.cli, []);
  f.metadata({ cliSessionId: f.id, isArchived: true });
  f.deps.importedIds = ids => new Map(ids.map(id => [id, [{ at: '', targetProfileId: 'elsewhere', state: state as ImportState }]]));
  const h = createSourceHandlers(f.deps);
  const sourceIds = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx)).sources.map(s => s.sourceId);
  const page = async (hideImported: boolean, hideArchived: boolean) => IMPORT_RESULTS.import_candidates.parse(
    await h.import_candidates({ sourceIds, hideArchived, hideImported }, ctx)).items;
  expect(await page(false, true)).toHaveLength(0);
  expect((await page(false, false))[0]?.imports[0]?.state).toBe(state);
  expect(await page(true, false)).toHaveLength(state === 'failed' || state === 'cancelled' ? 1 : 0);
});

it('reports warnings for the selected target and source, including agent folders and a wide working directory', async () => {
  const f = fixture();
  const transcript = f.transcript(f.profile, [{ type: 'user', cwd: f.home }]);
  f.put(join(f.profile, '.claude.json'), JSON.stringify({ oauthAccount: f.account }));
  f.deps.sessionMembership = profile => () => profile === 'target';
  f.deps.target = id => targetWith(() => id === 'other' ? 'holds' : undefined);
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const items = [{ sessionId: f.id, sourceId: sources[0]!.sourceId }];
  const warnings = async () => IMPORT_RESULTS.import_preview.parse(await h.import_preview({ items, targetProfileId: 'target' }, ctx)).warnings.map(w => w.kind).sort();
  expect(await warnings()).toEqual(['account_differs', 'already_in_target', 'from_agent_folder', 'may_be_running']);
  f.deps.target = () => targetWith(() => 'holds');
  expect(await warnings()).toContain('wide_cwd');
  f.put(transcript, JSON.stringify({ type: 'user', cwd: '/missing' }));
  expect(await warnings()).toEqual(['account_differs', 'already_in_target', 'folder_gone', 'from_agent_folder', 'may_be_running']);
});

it('never opens credentials, token stores or desktop config and reports failures without source paths or account values', async () => {
  const f = fixture();
  f.transcript(f.profile, []);
  f.metadata({ cliSessionId: f.id });
  for (const file of ['.credentials.json', 'tokens.json', 'config.json']) {
    f.put(join(f.profile, file), f.email);
    f.put(join(f.desktop, 'claude-code-sessions', f.accountUuid, 'org', file), f.email);
  }
  f.put(join(f.profile, '.claude.json'), JSON.stringify({ oauthAccount: f.account }));
  const read = vi.spyOn(f.fs, 'readFile');
  const range = vi.spyOn(f.fs, 'readRange');
  const json = vi.spyOn(f.fs, 'readJsonObjectNoFollow');
  const log = vi.spyOn(console, 'log');
  const error = vi.spyOn(console, 'error');
  const warn = vi.spyOn(console, 'warn');
  const h = createSourceHandlers(f.deps);
  try {
    const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
    await h.import_candidates({ ...filters, sourceIds: sources.map(s => s.sourceId) }, ctx);
    for (const calls of [read.mock.calls, range.mock.calls, json.mock.calls]) {
      expect(calls.some(([p]) => /\/(?:\.credentials|tokens|config)\.json$/.test(p))).toBe(false);
    }
    const sourceId = sources.find(s => s.kind === 'claude')!.sourceId;
    range.mockImplementation(() => { throw new Error(f.profile); });
    const failure = await Promise.resolve(h.import_candidates({ ...filters, sourceIds: [sourceId] }, ctx)).catch(e => String(e));
    expect(failure).not.toContain(f.email);
    expect(failure).not.toContain(f.profile);
    expect([log, error, warn].flatMap(spy => spy.mock.calls)).toEqual([]);
  } finally { log.mockRestore(); error.mockRestore(); warn.mockRestore(); }
});

it('cancels a command during discovery and stops work after disposal', async () => {
  const f = fixture();
  for (let i = 0; i < 201; i++) f.transcript(f.cli, [], randomUUID());
  const h = createSourceHandlers(f.deps);
  const controller = new AbortController();
  const task = h.import_candidates({ ...filters, sourceIds: [] }, { ...ctx, signal: controller.signal });
  controller.abort();
  await expect(task).rejects.toThrow();
  h.dispose();
  await expect(h.import_sources({}, ctx)).rejects.toThrow();
});

it('warns for a CLI-default source used by an isolated profile, without creating another place', async () => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  f.deps.profileOfFolder = folder => folder === f.cli ? 'isolated' : undefined;
  f.deps.target = id => targetWith(() => id === 'isolated' ? 'holds' : undefined);
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const result = await h.import_preview({ items: [{ sessionId: f.id, sourceId: sources[0]!.sourceId }], targetProfileId: 'target' }, ctx);
  expect(IMPORT_RESULTS.import_preview.parse(result).warnings.map(w => w.kind)).toContain('from_agent_folder');
});

it('includes the source and target accounts in the preview shown to the user', async () => {
  const f = fixture();
  f.transcript(f.profile, []);
  f.put(join(f.profile, '.claude.json'), JSON.stringify({ oauthAccount: f.account }));
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const result = await h.import_preview({ items: [{ sessionId: f.id, sourceId: sources[0]!.sourceId }], targetProfileId: 'target' }, ctx);
  const warning = IMPORT_RESULTS.import_preview.parse(result).warnings.find(w => w.kind === 'account_differs');
  expect(warning?.detail.includes(f.email)).toBe(true);
  expect(warning?.detail).toContain('different');
});

it('uses the calling profile store for a shared Claude folder', async () => {
  const f = fixture();
  f.transcript(f.profile, [{ type: 'user', cwd: f.home }]);
  f.fs.symlink(f.profile, '/alias');
  const h = createSourceHandlers({ ...f.deps, profileId: 'caller', ownFolder: () => '/alias',
    profileFolders: () => [{ profileId: 'caller', path: '/alias' }, { profileId: 'other', path: f.profile }],
    sessionMembership: profile => () => profile === 'caller' });
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  expect(sources.map(source => source.profileId)).toEqual(['other']);
  for (const hideImported of [true, false]) {
    const { items } = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({
      ...filters, hideImported, sourceIds: sources.map(source => source.sourceId),
    }, ctx));
    expect(items.map(row => row.sessionId)).toEqual(hideImported ? [] : [f.id]);
  }
});

it('gives two windows the same preview for a remote profile', async () => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  for (const profileId of ['first', 'second', 'target']) {
    const h = createSourceHandlers({ ...f.deps, profileId, sessionMembership: () => () => true });
    const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
    const { warnings } = IMPORT_RESULTS.import_preview.parse(await h.import_preview({
      items: [{ sessionId: f.id, sourceId: sources[0]!.sourceId }], targetProfileId: 'target',
    }, ctx));
    expect(warnings.some(w => w.kind === 'already_in_target')).toBe(profileId === 'target');
  }
});

it('resolves a linked working directory for existence and the refused directory warning', async () => {
  const f = fixture();
  f.fs.symlink(f.home, '/alias');
  f.transcript(f.cli, [{ type: 'user', cwd: '/alias' }]);
  f.fs.symlink(f.home, '/home-alias');
  const h = createSourceHandlers({ ...f.deps, home: '/home-alias', target: () => targetWith(cwd => cwd === f.home ? 'holds' : undefined) });
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const { items } = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...filters, sourceIds: [sources[0]!.sourceId] }, ctx));
  expect(items[0]).toMatchObject({ cwdExists: true, cwd: f.home });
  const { warnings } = IMPORT_RESULTS.import_preview.parse(await h.import_preview({ items, targetProfileId: 'target' }, ctx));
  expect(warnings.map(w => w.kind)).toContain('wide_cwd');
  expect(warnings.map(w => w.kind)).not.toContain('folder_gone');
});

it('returns validated account, duplicate source and prior session details', async () => {
  const f = fixture();
  const prior = randomUUID();
  f.transcript(f.profile, [{ type: 'user', cwd: f.home }]);
  f.transcript(f.cli, []);
  f.fs.symlink('/absent', join(f.profile, '.claude.json'));
  f.metadata({ cliSessionId: f.id, priorCliSessionIds: [prior, 'bad'] });
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const source = sources.find(s => s.profileId === 'other')!;
  expect(source).toMatchObject({ accountNote: 'link' });
  expect(IMPORT_RESULTS.import_sources.safeParse({ sources: [{ ...source, accountNote: 'other' }] }).success).toBe(false);
  const page = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...filters, sourceIds: [source.sourceId] }, ctx));
  const { items } = page;
  const other = sources.find(s => s.folderName === '~/.claude')!;
  expect(items[0]).toMatchObject({ otherSourceIds: [other.sourceId], priorCliSessionIds: [prior] });
  for (const fields of [{ otherSourceIds: ['bad/path'] }, { priorCliSessionIds: ['bad'] },
    { otherSourceIds: Array(20001).fill(other.sourceId) }, { priorCliSessionIds: Array(20001).fill(prior) }]) {
    expect(IMPORT_RESULTS.import_candidates.safeParse({ ...page, items: [{ ...items[0], ...fields }] }).success).toBe(false);
  }
});

it('hides a larger backup when the calling profile has the same session in its own folder', async () => {
  const f = fixture();
  f.transcript(f.cli, []);
  f.transcript(f.profile, [{ type: 'user', cwd: f.home, message: { content: 'Backup copy' } }]);
  const h = createSourceHandlers({ ...f.deps, sessionMembership: profile => id => profile === f.deps.profileId && id === f.id });
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const backup = sources.find(source => source.profileId === 'other')!;
  const own = sources.find(source => source.folderName === '~/.claude')!;
  for (const sourceIds of [[backup.sourceId, own.sourceId], [backup.sourceId]]) {
    const page = async (hideImported: boolean) => IMPORT_RESULTS.import_candidates.parse(
      await h.import_candidates({ ...filters, sourceIds, hideImported }, ctx)).items;
    expect(await page(false)).toMatchObject([{ sessionId: f.id, sourceId: backup.sourceId, otherSourceIds: [own.sourceId] }]);
    expect(await page(true)).toEqual([]);
  }
});

it('continues a capped page from the activity used to sort its last session', async () => {
  const f = fixture();
  const ids = Array.from({ length: PAGE + 1 }, () => randomUUID());
  for (const [i, id] of ids.entries()) {
    f.transcript(f.cli, [{ type: 'user', cwd: f.home, timestamp: new Date(i * 1000).toISOString() }], id);
  }
  const projects = join(f.cli, 'projects');
  f.fs.ensureDir(join(projects, 'padding'));
  f.put(join(projects, 'last', ids[1] + '.jsonl'), JSON.stringify({
    type: 'user', cwd: f.home, timestamp: new Date(0).toISOString(), message: { content: 'Larger copy' },
  }));
  const list = f.fs.entriesNoFollow.bind(f.fs);
  f.fs.entriesNoFollow = function* (path) {
    yield* list(path);
    if (path === join(projects, 'padding')) {
      for (let i = 0; i < PARENT_ENTRIES; i++) yield String(i);
    }
  };
  const handlers = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await handlers.import_sources({}, ctx));
  const page = async (cursor?: string) => IMPORT_RESULTS.import_candidates.parse(await handlers.import_candidates({
    ...filters, sourceIds: [sources[0]!.sourceId], ...(cursor && { cursor }),
  }, ctx));
  const first = await page();
  expect(first.items.at(-1)).toMatchObject({ sessionId: ids[1], title: 'Larger copy', lastActiveAt: new Date(0).toISOString() });
  expect(first.next).toBeDefined();
  const reads = vi.spyOn(f.fs, 'readRange');
  const second = await page(first.next);
  expect(second.items.map(item => item.sessionId)).toEqual([ids[0]]);
  expect(reads, 'the exact file has a title in the scan').not.toHaveBeenCalled();
  const stats = vi.spyOn(f.fs, 'lstatFull');
  expect((await page(second.cursor)).items).toEqual(second.items);
  expect(stats).toHaveBeenCalledTimes(second.items.length);
  expect(reads).not.toHaveBeenCalled();
});

async function pagedSource() {
  const f = fixture();
  const ids = Array.from({ length: PAGE + 4 }, () => randomUUID());
  for (const [i, id] of ids.entries()) {
    f.transcript(f.cli, [{ type: 'custom-title', customTitle: i === 1 ? 'Other' : 'Topic',
      timestamp: new Date(i * 1000).toISOString() }], id);
  }
  f.metadata({ cliSessionId: ids[2], isArchived: true });
  f.transcript(f.profile, [], f.id);
  f.deps.chooseDirectory = async () => '/picked';
  let time = 0;
  const h = createSourceHandlers(f.deps, () => time);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const own = sources.find(s => s.folderName === '~/.claude')!.sourceId;
  const other = sources.find(s => s.profileId === 'other')!.sourceId;
  const input = { sourceIds: [own], hideArchived: false, hideImported: false };
  const page = async (cursor?: string, extra: Partial<typeof input> & { query?: string } = {}) =>
    IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...input, cursor, ...extra }, ctx));
  const read = f.fs.readRange.bind(f.fs);
  const reads = vi.spyOn(f.fs, 'readRange');
  return { f, h, ids, input, own, other, page, read, reads, advance: (ms: number) => { time += ms; } };
}

it('rescans from a legacy or unknown cursor boundary', async () => {
  const { page, reads } = await pagedSource();
  const first = await page();
  const last = first.items.at(-1)!;
  const boundary = last.lastActiveAt + '|' + last.sessionId;
  const expected = await page(first.next);
  for (const cursor of [boundary, randomUUID() + '~' + boundary]) {
    reads.mockClear();
    expect(await page(cursor)).toMatchObject({ items: expected.items });
    expect(reads).toHaveBeenCalled();
  }
});

it('matches a snapshot by the set of selected sources', async () => {
  const { page, own, other, reads } = await pagedSource();
  const both = await page(undefined, { sourceIds: [own, other] });
  reads.mockClear();
  const same = await page(both.next, { sourceIds: [other, own, own] });
  expect(reads).not.toHaveBeenCalled();
  const changed = await page(both.next, { sourceIds: [own] });
  expect(reads).toHaveBeenCalled();
  const boundary = both.next!.split('~').at(-1);
  expect(changed.items).toEqual((await page(boundary, { sourceIds: [own] })).items);
  expect(same.items.length).toBeGreaterThan(0);
});

it('expires a snapshot five minutes after the last page request', async () => {
  const { page, reads, advance } = await pagedSource();
  const { next } = await page();
  reads.mockClear();
  advance(299_999);
  const expected = await page(next);
  advance(299_999);
  expect(await page(next)).toEqual(expected);
  expect(reads).not.toHaveBeenCalled();
  advance(300_000);
  expect((await page(next)).items).toEqual(expected.items);
  expect(reads).toHaveBeenCalled();
});

it('evicts the least recently used snapshot on the third scan', async () => {
  const { page, reads } = await pagedSource();
  const first = await page();
  const second = await page();
  expect(first.next).not.toBe(second.next);
  const expected = await page(first.next);
  const third = await page();
  reads.mockClear();
  expect(await page(first.next)).toEqual(expected);
  expect((await page(third.next)).items).toEqual(expected.items);
  expect(reads).not.toHaveBeenCalled();
  expect((await page(second.next)).items).toEqual(expected.items);
  expect(reads).toHaveBeenCalled();
});

it.each(['open', 'add', 'set', 'remove'] as const)('drops candidate snapshots on %s', async action => {
  const { h, page, reads } = await pagedSource();
  const { next } = await page();
  const expected = await page(next);
  reads.mockClear();
  expect(await page(next)).toEqual(expected);
  expect(reads).not.toHaveBeenCalled();
  if (action === 'open') await h.import_sources({}, ctx);
  if (action === 'add') await h.import_place_add({}, ctx);
  if (action === 'set') await h.import_place_set({ placeId: 'profile:other', enabled: false }, ctx);
  if (action === 'remove') await h.import_place_remove({ placeId: 'profile:other' }, ctx);
  reads.mockClear();
  expect((await page(next)).items).toEqual(expected.items);
  expect(reads).toHaveBeenCalled();
});

it('rejects a disposed cursor and rescans its boundary in a new handler', async () => {
  const { h, f, input, reads, page } = await pagedSource();
  const { next } = await page();
  const expected = await page(next);
  h.dispose();
  await expect(page(next)).rejects.toThrow('Import cancelled.');
  const reopened = createSourceHandlers(f.deps);
  reads.mockClear();
  expect(await reopened.import_candidates({ ...input, cursor: next }, ctx)).toMatchObject({ items: expected.items });
  expect(reads).toHaveBeenCalled();
});

it('applies current title, archive, import history and own-session filters to a snapshot page', async () => {
  const { page, ids, reads, f } = await pagedSource();
  const { next } = await page(undefined, { hideImported: true, hideArchived: true, query: 'Topic' });
  f.deps.importedIds = () => new Map([[ids[0]!, [{ at: '', targetProfileId: 'other', state: 'running' }]]]);
  f.deps.sessionMembership = () => id => id === ids[3];
  reads.mockClear();
  expect((await page(next, { hideImported: true, hideArchived: true, query: 'Topic' })).items).toEqual([]);
  const visible = await page(next);
  expect(visible.items.map(row => row.sessionId)).toEqual(ids.slice(0, 4).reverse());
  expect(visible.items.at(-1)?.imports[0]?.state).toBe('running');
  expect(reads).not.toHaveBeenCalled();
});

it('keeps completed snapshots when a new scan is cancelled during a transcript read', async () => {
  const { h, input, page, reads } = await pagedSource();
  const first = await page();
  const second = await page();
  const expected = await page(first.next);
  const controller = new AbortController();
  reads.mockImplementationOnce(() => { controller.abort(); return undefined; });
  await expect(h.import_candidates(input, { ...ctx, signal: controller.signal })).rejects.toThrow('Import cancelled.');
  reads.mockClear();
  expect(await page(first.next)).toEqual(expected);
  expect((await page(second.next)).items).toEqual(expected.items);
  expect(reads).not.toHaveBeenCalled();
});

it('releases the scan when its handler lifetime ends', async () => {
  const lifetime = new AbortController();
  const snapshots = createScanSnapshots(() => 0, lifetime.signal);
  const build = vi.fn(async () => ({}));
  const first = await snapshots.open(undefined, ['source'], build);
  const cursor = first.id + '~boundary';
  await snapshots.open(cursor, ['source'], build);
  expect(build).toHaveBeenCalledTimes(1);
  lifetime.abort();
  const after = await snapshots.open(cursor, ['source'], build);
  expect(after.boundary).toBe('boundary');
  expect(build).toHaveBeenCalledTimes(2);
});

it('discards a scan that overlaps a new dialog opening', async () => {
  const { h, page, read, reads } = await pagedSource();
  let opening: ReturnType<typeof h.import_sources> | undefined;
  reads.mockImplementationOnce((...args) => {
    opening = h.import_sources({}, ctx);
    return read(...args);
  });
  const first = await page();
  await opening;
  reads.mockClear();
  expect((await page(first.next)).items).toHaveLength(4);
  expect(reads).toHaveBeenCalled();
});

it('releases idle scans while the dialog receives no page requests', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const start = Date.now();
    const snapshots = createScanSnapshots(Date.now, new AbortController().signal);
    const build = vi.fn(async () => ({}));
    const first = await snapshots.open(undefined, ['source'], build);
    const cursor = first.id + '~boundary';
    vi.advanceTimersByTime(299_999);
    await snapshots.open(cursor, ['source'], build);
    vi.advanceTimersByTime(299_999);
    expect((await snapshots.open(cursor, ['source'], build)).id).toBe(first.id);
    expect(build).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300_000);
    // Moving the clock back cannot recover a released scan.
    vi.setSystemTime(start);
    expect((await snapshots.open(cursor, ['source'], build)).id).not.toBe(first.id);
    expect(build).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it('reopens the first page without transcript reads and rebuilds an expired snapshot once', async () => {
  const { page, reads, advance, h } = await pagedSource();
  try {
    const first = await page(undefined, { query: 'Other' });
    const scanReads = reads.mock.calls.length;
    expect(scanReads).toBeGreaterThan(0);
    expect(first.next).toBeUndefined();
    expect(first.firstCursor).toEqual(expect.any(String));
    reads.mockClear();
    const refresh = (cursor: string) => page(cursor, { query: 'Other' });
    expect((await refresh(first.firstCursor)).items).toEqual(first.items);
    expect(reads).not.toHaveBeenCalled();
    advance(300_000);
    const rebuilt = await refresh(first.firstCursor);
    expect(rebuilt.items).toEqual(first.items);
    expect(rebuilt.firstCursor).not.toBe(first.firstCursor);
    expect(reads).toHaveBeenCalledTimes(scanReads);
    await refresh(rebuilt.firstCursor);
    expect(reads).toHaveBeenCalledTimes(scanReads);
  } finally { h.dispose(); }
});

it('refreshes folder existence and transcript size with one file stat per served row', async () => {
  const f = fixture();
  f.fs.ensureDir('/work');
  const moved = f.transcript(f.cli, [{ type: 'user', cwd: '/work' }]);
  const empty = f.transcript(f.cli, [{ type: 'user', cwd: f.home }], randomUUID());
  const h = createSourceHandlers(f.deps);
  try {
    const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
    const input = { ...filters, sourceIds: sources.map(source => source.sourceId) };
    const first = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates(input, ctx));
    expect(first.items.every(row => row.cwdExists && row.sizeBytes > 0)).toBe(true);
    f.fs.symlink('/moved-away', '/work');
    f.put(empty, '');
    const stat = vi.spyOn(f.fs, 'lstatFull');
    const reads = vi.spyOn(f.fs, 'readRange');
    const page = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...input, cursor: first.cursor }, ctx));
    expect(page.items.find(row => row.sessionId === f.id)?.cwdExists).toBe(false);
    expect(page.items.find(row => row.sessionId !== f.id)?.sizeBytes).toBe(0);
    expect(page.items.map(row => [row.sessionId, row.title])).toEqual(first.items.map(row => [row.sessionId, row.title]));
    expect(reads).not.toHaveBeenCalled();
    expect(stat.mock.calls.map(([path]) => path).sort()).toEqual([moved, empty].sort());
  } finally { h.dispose(); }
});

it('rechecks a moved working directory and an emptied transcript on disk', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'import-page-')));
  const cli = join(home, '.claude');
  const projects = join(cli, 'projects', 'sample');
  const cwd = join(home, 'work');
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const paths = ids.map(id => join(projects, id + '.jsonl'));
  const fs = { ...nodeClaudeFs };
  const handlers = createSourceHandlers({ ...fixture().deps, fs, home, importsDir: join(home, 'imports'),
    profileFolders: () => [], ownFolder: () => cli });
  try {
    mkdirSync(projects, { recursive: true });
    mkdirSync(cwd);
    for (const [i, path] of paths.entries()) {
      writeFileSync(path, JSON.stringify({ type: 'user', cwd: i === 0 ? cwd : home, message: { content: 'Draft ' + i } }));
    }
    const { sources } = IMPORT_RESULTS.import_sources.parse(await handlers.import_sources({}, ctx));
    const page = async (cursor?: string) => IMPORT_RESULTS.import_candidates.parse(await handlers.import_candidates({
      ...filters, sourceIds: sources.map(source => source.sourceId), cursor,
    }, ctx));
    const first = await page();
    expect(first.items).toHaveLength(3);
    expect(first.items.every(row => row.cwdExists && row.sizeBytes > 0)).toBe(true);
    renameSync(cwd, cwd + '-moved');
    writeFileSync(cwd, '');
    writeFileSync(paths[1]!, '');
    const reads = vi.spyOn(fs, 'readRange');
    const stats = vi.spyOn(fs, 'lstatFull');
    const refreshed = await page(first.cursor);
    expect(refreshed.items.map(row => row.title)).toEqual(first.items.map(row => row.title));
    expect(refreshed.items.find(row => row.sessionId === ids[0])?.cwdExists).toBe(false);
    expect(refreshed.items.find(row => row.sessionId === ids[1])?.sizeBytes).toBe(0);
    expect(refreshed.items.filter(row => row.cwdExists && row.sizeBytes).map(row => row.sessionId)).toEqual([ids[2]]);
    expect(reads).not.toHaveBeenCalled();
    expect(stats.mock.calls.map(([path]) => path).sort()).toEqual(paths.sort());
  } finally {
    handlers.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

it('rejects malformed candidate cursors at the command input and round trips every issued cursor', async () => {
  const { h, input } = await pagedSource();
  const registry = new CommandRegistry();
  registerImportCommands(registry, { ...notBuiltHandlers(IMPORT_COMMANDS), ...h });
  const call = (cursor?: string) => registry.invoke('import_candidates', { ...input, cursor }, ctx.caller);
  async function page(cursor?: string) {
    const result = await call(cursor);
    if (!result.ok) throw new Error(result.error.code);
    return IMPORT_RESULTS.import_candidates.parse(result.value);
  }
  try {
    for (const cursor of ['x'.repeat(4096), 'x'.repeat(4097), randomUUID() + '~bad', 'bad~', '~', '', 'yesterday|' + randomUUID(), new Date(0).toISOString() + '|bad']) {
      expect(importCandidatesInput.safeParse({ ...input, cursor }).success).toBe(false);
      expect(await call(cursor)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    }
    const first = await page();
    const last = first.items.at(-1)!;
    const boundary = last.lastActiveAt + '|' + last.sessionId;
    const next = await page(first.next);
    for (const cursor of [boundary, boundary.replace('|', '~'), randomUUID() + '~' + boundary]) {
      const result = await page(cursor);
      expect(result.items).toEqual(next.items);
      for (const issued of [first.next!, result.firstCursor, result.cursor]) {
        expect(importCandidatesInput.safeParse({ ...input, cursor: issued }).success).toBe(true);
        await page(issued);
      }
    }
  } finally { h.dispose(); }
});

it('stops checking a snapshot page when the first transcript stat aborts', async () => {
  const { h, f, input, page } = await pagedSource();
  const first = await page();
  const controller = new AbortController();
  const stat = f.fs.lstatFull.bind(f.fs);
  const checks = vi.spyOn(f.fs, 'lstatFull').mockImplementation(path => {
    controller.abort();
    return stat(path);
  });
  await expect(h.import_candidates({ ...input, cursor: first.cursor }, { ...ctx, signal: controller.signal }))
    .rejects.toThrow('Import cancelled.');
  expect(checks.mock.calls.length, 'transcript stats after cancellation').toBe(1);
});

it('stops between the directory check and transcript stat on a retained page', async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) f.transcript(f.cli, [{ type: 'user', cwd: f.home }], randomUUID());
  const h = createSourceHandlers(f.deps);
  try {
    const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
    const input = { ...filters, sourceIds: sources.map(source => source.sourceId) };
    const first = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates(input, ctx));
    const controller = new AbortController();
    const directory = vi.spyOn(f.fs, 'directoryExists').mockImplementation(() => { controller.abort(); return true; });
    const stat = vi.spyOn(f.fs, 'lstatFull');
    await expect(h.import_candidates({ ...input, cursor: first.cursor }, { ...ctx, signal: controller.signal }))
      .rejects.toThrow('Import cancelled.');
    expect(directory, 'directory checks before cancellation').toHaveBeenCalledTimes(1);
    expect(stat, 'transcript stats after the directory check aborted').not.toHaveBeenCalled();
  } finally { h.dispose(); }
});

async function previewed(f: ReturnType<typeof fixture>, h = createSourceHandlers(f.deps)) {
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const input = { items: [{ sessionId: f.id, sourceId: sources[0]!.sourceId }], targetProfileId: 'target' };
  return IMPORT_RESULTS.import_preview.parse(await h.import_preview(input, ctx)).warnings.map(({ kind, detail }) => ({ kind, detail }));
}

it('previews the refusal of an app root parent only for a target with a sandbox', async () => {
  const f = fixture();
  const appRoot = join(f.home, 'app-data');
  const beside = join(f.home, 'beside');
  f.fs.ensureDir(appRoot);
  f.fs.ensureDir(beside);
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  const under = (confined: boolean) => { f.deps.target = () => targetWith(directoryRule(appRoot, confined)); };
  under(true);
  const refused = { kind: 'wide_cwd', detail: DIRECTORY_REFUSALS.folder_refused };
  expect(await previewed(f), 'a sandbox and a directory above the app data').toContainEqual(refused);
  expect(refused.detail, 'the remedy').toContain('Choose a target profile without a sandbox.');
  under(false);
  expect((await previewed(f)).map(w => w.kind), 'no sandbox').not.toContain('wide_cwd');
  under(true);
  f.transcript(f.cli, [{ type: 'user', cwd: beside }]);
  expect((await previewed(f)).map(w => w.kind), 'a sandbox and a directory beside the app data').not.toContain('wide_cwd');
});

it.each([true, false])('previews that a session inside the app data cannot be imported, with a sandboxed target %s', async confined => {
  const f = fixture();
  const cwd = join(f.home, 'app-data', 'work');
  f.fs.ensureDir(cwd);
  f.transcript(f.cli, [{ type: 'user', cwd }]);
  f.deps.target = () => targetWith(directoryRule(join(f.home, 'app-data'), confined));
  expect(await previewed(f)).toContainEqual({ kind: 'wide_cwd', detail: DIRECTORY_REFUSALS.folder_in_app_data });
  expect(DIRECTORY_REFUSALS.folder_in_app_data, 'the consequence').toContain('cannot be imported');
});

it('previews the recorded directory when its link resolves beside the app data', async () => {
  const f = fixture();
  const recorded = join(f.home, 'app-data', 'link');
  const real = join(f.home, 'beside');
  f.fs.ensureDir(real);
  f.fs.ensureDir(join(f.home, 'app-data'));
  f.fs.symlink(real, recorded);
  expect(f.fs.realpath(recorded)).toBe(real);
  f.transcript(f.cli, [{ type: 'user', cwd: recorded }]);
  f.deps.target = () => targetWith(cwd => cwd === recorded ? 'inside' : undefined);
  expect((await previewed(f)).map(w => w.kind)).toContain('wide_cwd');
});

it.each([['no directory', undefined], ['a directory that does not exist', '/missing'], ['a relative directory', 'work']])('previews a transcript with %s as gone and does not ask the directory rule', async (_name, cwd) => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd }]);
  const rule = vi.fn<DirectoryRule>(() => 'inside');
  f.deps.target = () => targetWith(rule);
  // The disk resolves a relative path against the working directory of the process.
  const realpath = f.fs.realpath.bind(f.fs);
  vi.spyOn(f.fs, 'realpath').mockImplementation(path => path === 'work' ? f.home : realpath(path));
  const kinds = (await previewed(f)).map(w => w.kind);
  expect(kinds, 'the directory is gone').toContain('folder_gone');
  expect(kinds, 'no refusal').not.toContain('wide_cwd');
  expect(rule, 'questions to the rule').not.toHaveBeenCalled();
});

it('reads the target profile once for all sessions of a preview', async () => {
  const f = fixture();
  const ids = [f.id, randomUUID(), randomUUID()];
  for (const id of ids) f.transcript(f.cli, [{ type: 'user', cwd: f.home }], id);
  const target = vi.fn(() => targetWith(() => 'holds'));
  f.deps.target = target;
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const items = ids.map(sessionId => ({ sessionId, sourceId: sources[0]!.sourceId }));
  const { warnings } = IMPORT_RESULTS.import_preview.parse(await h.import_preview({ items, targetProfileId: 'target' }, ctx));
  expect(warnings.filter(w => w.kind === 'wide_cwd').map(w => w.sessionId), 'refused sessions').toEqual(ids);
  expect(target, 'reads of the target profile').toHaveBeenCalledExactlyOnceWith('target');
});
