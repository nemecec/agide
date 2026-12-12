import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { IMPORT_RESULTS } from '../schemas';
import { PAGE, PARENT_ENTRIES, type ImportState } from '../types';
import { fixture } from './fixtures';
import { createSourceHandlers } from './index';

const ctx = { caller: { kind: 'ui' } } as const;
const filters = { hideArchived: true, hideImported: true };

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
  f.deps.providerOf = id => id === 'other' ? 'srt' : 'local';
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  const items = [{ sessionId: f.id, sourceId: sources[0]!.sourceId }];
  const warnings = async () => IMPORT_RESULTS.import_preview.parse(await h.import_preview({ items, targetProfileId: 'target' }, ctx)).warnings.map(w => w.kind).sort();
  expect(await warnings()).toEqual(['account_differs', 'already_in_target', 'from_agent_folder', 'may_be_running']);
  f.deps.providerOf = () => 'srt';
  expect(await warnings()).toContain('wide_cwd');
  f.put(transcript, JSON.stringify({ type: 'user', cwd: '/missing' }));
  expect(await warnings()).toContain('folder_gone');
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
  f.deps.providerOf = id => id === 'isolated' ? 'srt' : 'local';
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

it('resolves a linked working directory for existence and the writable home warning', async () => {
  const f = fixture();
  f.fs.symlink(f.home, '/alias');
  f.transcript(f.cli, [{ type: 'user', cwd: '/alias' }]);
  f.fs.symlink(f.home, '/home-alias');
  const h = createSourceHandlers({ ...f.deps, home: '/home-alias', providerOf: () => 'srt' });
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
  const { items } = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...filters, sourceIds: [source.sourceId] }, ctx));
  const other = sources.find(s => s.folderName === '~/.claude')!;
  expect(items[0]).toMatchObject({ otherSourceIds: [other.sourceId], priorCliSessionIds: [prior] });
  for (const fields of [{ otherSourceIds: ['bad/path'] }, { priorCliSessionIds: ['bad'] },
    { otherSourceIds: Array(20001).fill(other.sourceId) }, { priorCliSessionIds: Array(20001).fill(prior) }]) {
    expect(IMPORT_RESULTS.import_candidates.safeParse({ items: [{ ...items[0], ...fields }] }).success).toBe(false);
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
  expect((await page(first.next)).items.map(item => item.sessionId)).toEqual([ids[0]]);
});
