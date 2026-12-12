import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fixture } from '../sources/fixtures';
import { createImportPlacesStore, createSourceFinder, createSourceHandlers, createTranscriptScanner } from '../sources';
import { IMPORT_RESULTS } from '../schemas';
import { IMPORT_BATCH_MAX } from '../types';
import { importFixture } from '../worker/importFixture.testkit';
import { createImportHandlers, profileTarget } from './index';

const context = { caller: { kind: 'ui' as const } };
function rig() {
  const f = importFixture();
  const deps = {
    sources: f.sources, log: f.log, profileId: 'own', profiles: () => ['other', 'own', 'remote'].map(id => ({ id, name: id, colour: '#ffffff' })),
    target: (id: string) => id === 'remote' ? { unavailable: 'ssh' } : { folder: f.target },
    sessionMembership: () => () => false, loginEmail: vi.fn(() => undefined), folderExists: (id: string) => id === 'folder', changed: vi.fn(),
  };
  const handlers = createImportHandlers(deps);
  const input = { items: [{ sourceId: 'found', sessionId: 'parent' }], targetProfileId: 'own', mode: 'fork' as const, newFolderTitle: 'Imported' };
  return { ...f, deps, handlers, input, run: (patch = {}) => handlers.import_run({ ...input, ...patch }, context) };
}
describe('import handlers', () => {
  it('lists own profile first with only public target facts', () => {
    const f = rig();
    expect(f.handlers.import_targets({}, context)).toEqual({
      profiles: [
        { id: 'own', name: 'own', colour: '#ffffff', own: true }, { id: 'other', name: 'other', colour: '#ffffff', own: false }, { id: 'remote', name: 'remote', colour: '#ffffff', own: false, unavailable: 'ssh' },
      ]
    });
  });
  it.each(['ssh', 'openshell', 'container', 'fake'] as const)('reports the unavailable provider %s', provider => {
    const location = vi.fn(() => ({ ok: true as const, provider, claudeConfig: { mode: 'cli-default' as const } }));
    expect(profileTarget('/root', 'profile', '/home-test', location, () => undefined).unavailable).toContain(provider);
    expect(location).toHaveBeenCalledWith('/root', 'profile');
  });
  it('queues scanned facts, chooses a new fork UUID per request and wakes the own worker', async () => {
    const f = rig();
    const a = await f.run();
    const b = await f.run();
    const jobs = f.log.claim('own');
    expect(jobs.map(r => r.newSessionId)).toHaveLength(2);
    expect(jobs[0]!.newSessionId).not.toBe(jobs[1]!.newSessionId);
    for (const job of jobs) {
      expect(job.newSessionId).toMatch(/^[a-f0-9-]{36}$/);
      expect(job).toMatchObject({ sourceFolder: f.folder, sourceTitle: f.candidate.title, sourceCwd: f.cwd, folderTitle: 'Imported' });
    }
    expect(f.deps.changed.mock.calls).toEqual([[a.importIds, true], [b.importIds, true]]);
  });
  it('rejects duplicate selections before assigning fork ids', async () => {
    const f = rig();
    await expect(f.run({ items: [...f.input.items, { ...f.input.items[0]!, sessionId: 'PARENT' }] })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(f.log.claim('own')).toEqual([]);
  });

  it('queues the largest main transcript when one source has the id in two projects', async () => {
    const f = rig();
    vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () {
      yield { ...f.candidate, sizeBytes: 1, title: 'Short transcript' };
      yield f.candidate;
    });
    await f.run();
    expect(f.log.claim('own')[0]?.sourceTitle).toBe(f.candidate.title);
  });

  it('uses the parent id for an in-place import in another profile', async () => {
    const f = rig();
    const r = await f.run({ targetProfileId: 'other', mode: 'in-place' });
    expect(f.log.claim('other')[0]).toMatchObject({ newSessionId: 'parent', folderTitle: 'Imported' });
    expect(f.deps.changed).toHaveBeenCalledWith(r.importIds, false);
  });
  it.each(['id', 'batch', 'mode', 'unknown target', 'provider', 'both folders', 'blank title', 'unknown folder', 'foreign folder', 'one missing', 'running in place', 'missing cwd', 'empty transcript'])('refuses %s before enqueue', async reason => {
    const f = rig();
    let patch: object = {};
    switch (reason) {
      case 'id': patch = { items: [{ sourceId: 'found', sessionId: '../parent' }] }; break;
      case 'batch': patch = { items: Array.from({ length: IMPORT_BATCH_MAX + 1 }, (_, i) => ({ sessionId: String(i), sourceId: 'found' })) }; break;
      case 'mode': patch = { mode: 'replace' }; break;
      case 'unknown target': patch = { targetProfileId: 'missing' }; break;
      case 'provider': patch = { targetProfileId: 'remote' }; break;
      case 'both folders': patch = { folderId: 'folder' }; break;
      case 'blank title': patch = { newFolderTitle: '  ' }; break;
      case 'unknown folder': patch = { folderId: 'gone', newFolderTitle: undefined }; break;
      case 'foreign folder': patch = { targetProfileId: 'other', folderId: 'folder', newFolderTitle: undefined }; break;
      case 'one missing': patch = { items: [...f.input.items, { sessionId: 'missing', sourceId: 'found' }] }; break;
      case 'running in place': patch = { mode: 'in-place' }; vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () { yield { ...f.candidate, maybeRunning: true }; }); break;
      case 'missing cwd': vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () { yield { ...f.candidate, cwdExists: false }; }); break;
      case 'empty transcript': vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () { yield { ...f.candidate, sizeBytes: 0 }; }); break;
    }
    await expect(f.run(patch)).rejects.toThrow();
    if (reason === 'id' || reason === 'batch') expect(f.sources.finder.find, 'invalid selection never reaches discovery').not.toHaveBeenCalled();
    expect(f.log.list('own', undefined).rows, 'atomic rejection').toEqual([]);
  });
  it('lists scoped jobs, cancels and forgets with change events', async () => {
    const f = rig();
    const { importIds } = await f.run({ folderId: 'folder', newFolderTitle: undefined });
    f.log.enqueue([{ ...f.row, targetProfile: 'other' }]);
    expect(f.handlers.import_log({}, context).rows.map(r => r.importId)).toEqual(importIds);
    expect(f.handlers.import_log_remove({ importIds }, context)).toEqual({ removed: 0 });
    expect(f.handlers.import_stop({ importId: importIds[0]! }, context)).toEqual({ stopped: true });
    expect(f.handlers.import_log_remove({ importIds }, context)).toEqual({ removed: 1 });
  });
  it('keeps scan failures private', async () => {
    const f = rig();
    vi.mocked(f.sources.finder.find).mockRejectedValue(new Error(f.folder));
    await expect(f.run()).rejects.toMatchObject({ code: 'failed', message: expect.not.stringContaining(f.folder) });
  });
});

it.each(['same folder', 'other folder', 'case variant', 'unknown'] as const)('uses the desktop account at selection and enqueue for %s', async which => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  f.put(join(f.home, '.claude.json'), JSON.stringify({ oauthAccount: {
    ...f.account, accountUuid: which === 'same folder' ? f.accountUuid : randomUUID(),
    emailAddress: which === 'same folder' ? f.email : 'different',
  } }));
  f.metadata({ cliSessionId: f.id });
  if (which === 'other folder' || which === 'case variant') {
    f.transcript(f.profile, [], randomUUID());
    f.put(join(f.profile, '.claude.json'), JSON.stringify({ oauthAccount: {
      ...f.account, accountUuid: which === 'case variant' ? f.accountUuid.toUpperCase() : f.accountUuid,
    } }));
  }
  const h = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, context));
  const { items } = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({
    sourceIds: sources.filter(s => s.kind === 'desktop').map(s => s.sourceId), hideImported: false, hideArchived: false,
  }, context));
  const item = items[0]!;
  expect(item.accountFrom).toBe('desktop');
  const expectedEmail = which === 'unknown' ? undefined : f.email;
  expect(item.account?.email).toBe(expectedEmail);
  const job = rig();
  const finder = createSourceFinder(f.deps);
  const handlers = createImportHandlers({ ...job.deps, sources: { fs: f.fs, finder, places: createImportPlacesStore(f.deps),
    sourceFolder: source => finder.details(source)?.folder, scanner: createTranscriptScanner(f.deps, finder) } });
  await handlers.import_run({ ...job.input, items: [{ sourceId: item.sourceId, sessionId: item.sessionId }] }, context);
  const [stored] = job.log.claim('own');
  expect(stored?.sourceEmail).toBe(expectedEmail);
  expect(stored?.sourceOrg).toBe(which === 'unknown' ? undefined : f.account.organizationName);
});

it('keeps the folder account for a CLI candidate without its own login fields', async () => {
  const f = rig();
  const account = { email: 'folder-login', accountUuid: randomUUID(), organization: 'group' };
  vi.mocked(f.sources.finder.find).mockResolvedValue([{ ...f.source, account }]);
  await f.run();
  expect(f.log.claim('own')[0]).toMatchObject({ sourceEmail: account.email, sourceOrg: account.organization });
});

it('uses one target membership index to assign free fork ids for the batch', async () => {
  const f = rig();
  const occupied = vi.fn((_id: string) => false).mockReturnValueOnce(true);
  const sessionMembership = vi.fn(() => occupied);
  const h = createImportHandlers({ ...f.deps, sessionMembership });
  vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () {
    yield f.candidate;
    yield { ...f.candidate, sessionId: 'second' };
  });
  const items = [...f.input.items, { sourceId: 'found', sessionId: 'second' }];
  await h.import_run({ ...f.input, items }, context);
  expect(sessionMembership).toHaveBeenCalledExactlyOnceWith('own');
  expect(occupied).toHaveBeenCalledTimes(3);
  const ids = f.log.claim('own').map(row => row.newSessionId);
  expect(occupied.mock.calls.slice(1).map(call => call[0])).toEqual(expect.arrayContaining(ids));
});
