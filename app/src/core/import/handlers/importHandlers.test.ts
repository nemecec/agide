import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fixture } from '../sources/fixtures';
import { createImportPlacesStore, createSourceFinder, createSourceHandlers, createTranscriptScanner } from '../sources';
import { IMPORT_RESULTS } from '../schemas';
import { openImportLog } from '../log';
import { CommandRegistry } from '../../commands/CommandRegistry';
import { IMPORT_COMMANDS } from '../commands';
import { IMPORT_BATCH_MAX } from '../types';
import { importFixture } from '../worker/importFixture.testkit';
import { createImportHandlers, profileTarget } from './index';
import type { DirectoryRule, ImportTarget } from '../directoryRule';

const context = { caller: { kind: 'ui' as const } };
function rig() {
  const f = importFixture();
  const deps = {
    sources: f.sources, log: f.log, profileId: 'own', profiles: () => ['other', 'own', 'remote'].map(id => ({ id, name: id, colour: '#ffffff' })),
    target: vi.fn((id: string): ImportTarget => ({ ...(id === 'remote' ? { unavailable: 'ssh' } : { folder: f.target }), refusesDirectory: () => undefined })),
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
  it.each([['srt', 'holds'], ['container', 'holds'], ['local', undefined]] as const)('takes the directory rule of a %s target from its provider', (provider, above) => {
    const location = () => ({ ok: true as const, provider, claudeConfig: { mode: 'cli-default' as const } });
    const { refusesDirectory } = profileTarget('/home-test/app-data', 'profile', '/home-test', location, () => undefined);
    expect(refusesDirectory('/home-test'), 'a directory above the app data').toBe(above);
    expect(refusesDirectory('/home-test/app-data/work'), 'a directory inside the app data').toBe('inside');
    expect(refusesDirectory('/home-test/beside'), 'a directory beside the app data').toBeUndefined();
  });
  it('refuses only directories inside the app data for a profile that cannot be read', () => {
    const { unavailable, refusesDirectory } = profileTarget('/home-test/app-data', 'profile', '/home-test', () => ({ ok: false, reason: 'unreadable' }), () => undefined);
    expect(unavailable, 'the target takes no import').toBe('unreadable');
    expect(refusesDirectory('/home-test'), 'a directory above the app data').toBeUndefined();
    expect(refusesDirectory('/home-test/app-data/work'), 'a directory inside the app data').toBe('inside');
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

describe.each(['memory', 'sqlite'])('%s job status lookup', backend => {
  function jobs() {
    const f = rig();
    const disk = backend === 'sqlite' ? openImportLog(f.root) : undefined;
    const log = disk ?? f.log;
    const h = createImportHandlers({ ...f.deps, log });
    const commands = new CommandRegistry();
    commands.register({ id: 'import_log', ...IMPORT_COMMANDS.import_log, run: h.import_log });
    return { ...f, log, h, close: () => disk?.close(),
      lookup: (ids: string[]) => commands.invoke('import_log', { importIds: ids }, context.caller) };
  }

  it('returns only requested jobs enqueued here or visible to the profile', async () => {
    const f = jobs();
    try {
      vi.mocked(f.sources.finder.find).mockResolvedValue([{ ...f.source,
        account: { email: 'private-account', accountUuid: randomUUID() } }]);
      const { importIds: [own] } = await f.h.import_run({ ...f.input, targetProfileId: 'other' }, context);
      const [foreign, visible, fromHere] = f.log.enqueue([
        { ...f.row, targetProfile: 'other' }, f.row,
        { ...f.row, sourceFolder: f.target, targetProfile: 'other', sourceEmail: 'another-account', sourceOrg: 'Group',
          sourceTitle: '/path/with' + '@' + 'email.example/x' },
      ]);
      f.log.claim('other');
      f.log.finish(own!, { state: 'imported', resultSessionId: 'result', resultLeafId: 'leaf' });
      const reply = await f.lookup([own!, foreign!, fromHere!, 'missing', own!]);
      expect(reply).toMatchObject({ ok: true });
      if (!reply.ok) return;
      for (const row of f.h.import_log({ importIds: [fromHere!] }, context).rows) {
        for (const key of ['sourceTitle', 'sourceCwd', 'sourceFolder', 'sourceEmail', 'sourceOrg']) {
          expect(row).not.toHaveProperty(key);
          expect(IMPORT_RESULTS.import_log.safeParse({ rows: [{ ...row, [key]: 'private' }] }).success).toBe(false);
        }
      }
      const { rows } = IMPORT_RESULTS.import_log.parse(reply.value);
      expect(rows.map(row => row.importId).sort()).toEqual([own, fromHere].sort());
      const status = rows.find(row => row.importId === own);
      expect(status).toEqual({ importId: own, state: 'imported', newSessionId: expect.any(String),
        requestedAt: expect.any(String), finishedAt: expect.any(String), targetProfile: 'other' });
      expect(await f.lookup([visible!])).toMatchObject({ ok: true, value: { rows: [{ importId: visible }] } });
      expect(await f.lookup([])).toEqual({ ok: true, value: { rows: [] } });
      expect(f.h.import_log({}, context).rows.map(row => row.importId).sort()).toEqual([visible, fromHere].sort());
      f.log.finish(fromHere!, { state: 'failed', error: 'copy_failed' });
      expect(await f.lookup([fromHere!])).toMatchObject({ ok: true, value: { rows: [{ state: 'failed', error: 'copy_failed' }] } });
    } finally { f.close(); }
  });

  it('accepts a full batch and rejects oversized batches and ids', async () => {
    const f = jobs();
    try {
      const ids = f.log.enqueue(Array.from({ length: IMPORT_BATCH_MAX }, () => f.row));
      const reply = await f.lookup(ids);
      expect(reply.ok).toBe(true);
      if (reply.ok) {
        const { rows } = IMPORT_RESULTS.import_log.parse(reply.value);
        expect(rows.map(row => row.importId).sort()).toEqual([...ids].sort());
      }
      expect(await f.lookup([...ids, 'extra'])).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
      expect(await f.lookup(['x'.repeat(129)])).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    } finally { f.close(); }
  });
});

describe('the directory of a queued session', () => {
  const refusing = (f: ReturnType<typeof rig>, rule: DirectoryRule) => { f.deps.target.mockImplementation(id => ({ folder: f.target, refusesDirectory: id === 'own' ? rule : () => undefined })); };
  const queuedNothing = (f: ReturnType<typeof rig>) => {
    expect(f.log.list('own', undefined).rows, 'queued jobs').toEqual([]);
    expect(f.deps.changed, 'announced jobs').not.toHaveBeenCalled();
  };

  it.each([
    ['recorded', 'holds', 'folder_refused'], ['real', 'holds', 'folder_refused'],
    ['recorded', 'inside', 'folder_in_app_data'], ['real', 'inside', 'folder_in_app_data'],
  ] as const)('refuses the %s directory that the rule answers with %s before enqueue', async (spelling, answer, reason) => {
    const f = rig();
    const alias = join(f.root, 'alias');
    f.fs.symlink(f.cwd, alias);
    vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () { yield { ...f.candidate, recordedCwd: alias }; });
    refusing(f, cwd => cwd === (spelling === 'recorded' ? alias : f.cwd) ? answer : undefined);
    await expect(f.run()).rejects.toMatchObject({ details: { reason } });
    queuedNothing(f);
  });

  it.each([
    ['is not recorded', { cwd: '', recordedCwd: '', cwdExists: false }],
    ['does not exist', { cwd: '/missing', recordedCwd: '/missing', cwdExists: false }],
  ])('is gone when it %s, and the rule is not asked', async (_name, patch) => {
    const f = rig();
    const rule = vi.fn<DirectoryRule>(() => 'inside');
    refusing(f, rule);
    vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () { yield { ...f.candidate, ...patch }; });
    await expect(f.run()).rejects.toMatchObject({ details: { reason: 'folder_gone' } });
    expect(rule, 'questions to the rule').not.toHaveBeenCalled();
    queuedNothing(f);
  });

  it('reads the target profile once for all sessions of a command', async () => {
    const f = rig();
    vi.mocked(f.sources.scanner.scan).mockImplementation(async function* () {
      yield f.candidate;
      yield { ...f.candidate, sessionId: 'second' };
    });
    await f.run({ items: [...f.input.items, { sourceId: 'found', sessionId: 'second' }] });
    expect(f.log.claim('own'), 'queued jobs').toHaveLength(2);
    expect(f.deps.target, 'reads of the target profile').toHaveBeenCalledExactlyOnceWith('own');
  });
});

it.each(['parent', 'PARENT'])('refuses an assistant fork before scanning %s', async sessionId => {
  const f = rig();
  const handlers = createImportHandlers({ ...f.deps, isAssistantSession: (id: string) => id.toLowerCase() === 'parent' });
  await expect(handlers.import_run({ ...f.input, items: [{ sourceId: 'found', sessionId }] }, context), 'assistant fork is refused').rejects.toMatchObject({ code: 'refused', message: "The assistant's transcript is not forked" });
  expect(f.sources.scanner.scan, 'refusal precedes scanning').not.toHaveBeenCalled();
  expect(f.log.claim('own'), 'no import is queued').toEqual([]);
});
it('queues an in-place import of an assistant transcript', async () => {
  const f = rig();
  const handlers = createImportHandlers({ ...f.deps, isAssistantSession: (id: string) => id.toLowerCase() === 'parent' });
  await handlers.import_run({ ...f.input, mode: 'in-place' }, context);
  expect(f.log.claim('own'), 'in-place import remains available').toHaveLength(1);
});
