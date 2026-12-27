import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { CommandRegistry } from '../commands';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { FakeSessionService } from '../session/FakeSessionService';
import { openStore } from '../store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { GitWorkingDirectoryManager } from './GitWorkingDirectoryManager';
import { DEFAULT_INSTRUCTION } from './promptComposer';
import { TaskStartService } from './TaskStartService';
import { TaskStartStore } from './TaskStartStore';

function rig(agentCap?: number, prTitle = 'Sample') {
  const dir = mkdtempSync(join(tmpdir(), 'task-label-'));
  const tree = new InMemoryTreeService();
  const db = openStore(':memory:');
  const inbox = new InMemoryInboxService(tree);
  onTestFinished(() => { inbox.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const commands = new CommandRegistry();
  vi.spyOn(commands, 'invoke').mockResolvedValue({ ok: true, value: { sessionId: 'started', leafId: 'leaf' } });
  const directories = new GitWorkingDirectoryManager({ baseDir: dir, appRoot: dir, env: () => ({}), knownRepositories: () => [] });
  vi.spyOn(directories, 'defaultDir').mockReturnValue(dir);
  vi.spyOn(directories, 'findRepository').mockResolvedValue({ repoPath: dir, remote: 'origin' });
  vi.spyOn(directories, 'createWorktree').mockResolvedValue({ path: dir, branch: 'task', base: 'main' });
  vi.spyOn(directories, 'readFileAtRevision').mockResolvedValue(undefined);
  vi.spyOn(directories, 'removeWorktree').mockResolvedValue(undefined);
  const addTaskStartLabel = vi.fn();
  const sessions = new FakeSessionService();
  const service = new TaskStartService({
    tree, commands, directories, inbox, ...(agentCap === undefined ? {} : { agentCap }), store: new TaskStartStore(db), sessions,
    browser: { openTab: async () => ({ leafId: 'browser' }) },
    reader: { read: async source => ({ ...source, url: '', title: prTitle, author: 'author', state: 'open',
      headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }) },
    labels: { addTaskStartLabel }, sourceDir: () => dir, emit: () => {},
  });
  return { service, addTaskStartLabel, tree, commands, db, inbox, directories, sessions };
}

it.each([
  ['sample/repo#2', undefined, 'review'],
  ['sample/repo#2', '', 'review'],
  ['sample/repo#2', ' \t ', 'review'],
  ['sample/repo#2', DEFAULT_INSTRUCTION['pull-request'], 'review'],
  ['sample/repo#2', 'Update the tests', 'mentioned'],
  ['DEMO-2', undefined, 'mentioned'],
  ['Describe the project', undefined, undefined],
] as const)('labels a task from %s with instruction %j', async (source, instruction, relation) => {
  const { service, addTaskStartLabel } = rig();
  const result = await service.start({ source, instruction }, { kind: 'ui' });
  if (relation) expect(addTaskStartLabel).toHaveBeenCalledExactlyOnceWith(result.sessionId, source, relation);
  else expect(addTaskStartLabel).not.toHaveBeenCalled();
});

it('cuts a long pull request title at a whole character in the folder and in the task', async () => {
  for (const title of ['🚀'.repeat(200), `a${'🚀'.repeat(200)}`]) {
    const { service, tree, commands } = rig(undefined, title);
    const { folderId } = await service.start({ source: 'sample/repo#2' }, { kind: 'ui' });
    const task = vi.mocked(commands.invoke).mock.calls.find(([id]) => id === 'task_create')?.[1] as { title: string } | undefined;
    for (const shown of [tree.get(folderId)?.title, task?.title]) {
      expect(shown, 'the start of the title').toMatch(/^PR #2 a?🚀/u);
      expect(shown, 'no half character').not.toMatch(/\p{Cs}/u);
    }
  }
});

it('keeps the task session when its label cannot be written', async () => {
  const { service, addTaskStartLabel } = rig();
  addTaskStartLabel.mockRejectedValue(new Error('store unavailable'));
  await expect(service.start({ source: 'DEMO-2' }, { kind: 'ui' })).resolves.toMatchObject({ sessionId: 'started' });
  expect(addTaskStartLabel).toHaveBeenCalledOnce();
});

it.each(['ui', 'agent', 'assistant'] as const)('records each task title source for %s', async kind => {
  for (const source of ['sample/repo#2', 'DEMO-2', 'Describe the project']) {
    const { service, tree, commands, sessions } = rig();
    const folderId = tree.createFolder({ title: 'Scope', titleSource: 'user' }).id;
    await sessions.create({ id: 'caller', folderId, title: 'Caller', cwd: '/tmp' });
    tree.createLeaf({ title: 'Caller', titleSource: 'user', parentId: folderId, surfaceType: 'claude-session', surfaceId: 'caller' });
    const caller = kind === 'ui' ? { kind: 'ui' } as const : { kind: 'mcp', sessionId: 'caller', folderId, ...(kind === 'assistant' ? { toolSet: 'assistant' as const } : {}) } as const;
    const result = await service.start({ source }, caller);
    const expected = source.includes('#') || (source === 'DEMO-2' && kind === 'assistant') ? 'external' : kind === 'ui' ? 'user' : kind;
    expect(tree.get(result.folderId)?.titleSource, source).toBe(expected);
    expect(commands.invoke).toHaveBeenCalledWith('session_create', expect.objectContaining({ titleSource: expected }), { kind: 'ui' }, undefined);
  }
});

it.each(['ui', 'agent', 'assistant'] as const)('sends progress instructions only to an ordinary agent starter: %s', async kind => {
  const { service, tree, commands, db, sessions } = rig();
  const folderId = tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await sessions.create({ id: 'starter', folderId, title: 'Starter', cwd: '/tmp' });
  tree.createLeaf({ title: 'Starter', titleSource: 'user', parentId: folderId, surfaceType: 'claude-session', surfaceId: 'starter' });
  const caller = kind === 'ui' ? { kind: 'ui' } as const : { kind: 'mcp', sessionId: 'starter', folderId, ...(kind === 'assistant' ? { toolSet: 'assistant' as const } : {}) } as const;
  await service.start({ source: 'Write tests' }, caller);
  const input = vi.mocked(commands.invoke).mock.calls.find(call => call[0] === 'session_create')?.[1];
  expect(JSON.stringify(input).includes('Report your progress'), 'only ordinary agents receive reports').toBe(kind === 'agent');
  const row = db.prepare('SELECT started_by_session FROM task_starts').get() as { started_by_session: string | null };
  expect(row.started_by_session, 'starter identity remains in storage').toBe(kind === 'ui' ? null : 'starter');
  if (kind !== 'ui') expect(JSON.stringify(input), 'agent instruction heading stays').toContain('Instruction from agent session');
});

it('posts the cap alert in the derived target with the assistant session', async () => {
  const { service, tree, inbox, sessions } = rig(0);
  const folderId = tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await sessions.create({ id: 'assistant', folderId, title: 'Assistant', cwd: '/tmp' });
  await expect(service.start({ source: 'Write tests' }, { kind: 'mcp', sessionId: 'assistant', folderId, toolSet: 'assistant' }), 'cap refuses start').rejects.toMatchObject({ code: 'at_cap' });
  expect(inbox.list({ kinds: ['alert'] })[0], 'alert belongs to target and starter').toMatchObject({ folderId, sessionId: 'assistant', origin: 'tasks:agent_cap' });
});

it('asks for a start refusal after planning and leaves no folder, session or row', async () => {
  const r = rig();
  const folderId = r.tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await r.sessions.create({ id: 'assistant', folderId, title: 'Assistant', cwd: '/tmp' });
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(r.directories.findRepository).mockImplementation(async () => { entered(); await gate; return { repoPath: '/repo', remote: 'origin' }; });
  let reason: string | undefined;
  const startRefusal = vi.fn(() => reason);
  const pending = r.service.start({ source: 'sample/repo#2' }, { kind: 'mcp', sessionId: 'assistant', folderId, toolSet: 'assistant', startRefusal });
  await waiting;
  expect(startRefusal, 'check follows the planning wait').not.toHaveBeenCalled();
  reason = 'Start refused'; release();
  await expect(pending, 'start refuses after planning').rejects.toMatchObject({ message: reason });
  expect(startRefusal, 'one check before creation').toHaveBeenCalledOnce();
  expect(r.tree.children(folderId), 'no task folder').toEqual([]);
  expect(r.commands.invoke, 'no session command').not.toHaveBeenCalled();
  expect(r.db.prepare('SELECT * FROM task_starts').all(), 'no task row').toEqual([]);
});

it('gives the refusal of the starter when the target went during planning', async () => {
  const r = rig();
  const folderId = r.tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await r.sessions.create({ id: 'assistant', folderId, title: 'Assistant', cwd: '/tmp' });
  vi.mocked(r.directories.findRepository).mockImplementation(async () => { r.tree.remove(folderId); return { repoPath: '/repo', remote: 'origin' }; });
  await expect(r.service.start({ source: 'sample/repo#2' }, { kind: 'mcp', sessionId: 'assistant', folderId, toolSet: 'assistant', startRefusal: () => 'The folder is gone' }), 'the reason of the starter').rejects.toMatchObject({ code: 'not_allowed', message: 'The folder is gone' });
  expect(r.commands.invoke, 'no session command').not.toHaveBeenCalled();
});

it.each([false, true])('tracks folders during a pending start, failure %s', async fail => {
  const { service, commands, tree } = rig();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(commands.invoke).mockImplementationOnce(async () => { await gate; return fail ? { ok: false, error: { code: 'failed', message: 'failed' } } : { ok: true, value: { sessionId: 'started', leafId: 'leaf' } }; });
  const result = service.start({ source: 'Write tests' }, { kind: 'ui' }).catch(() => undefined);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const folder = tree.children(null)[0]!;
  expect(service.isStartingFolder(folder.id), 'pending folder is protected').toBe(true);
  release(); await result;
  expect(service.isStartingFolder(folder.id), 'finished start releases pending membership').toBe(false);
});

it.each(['move', 'deny', 'mode'])('checks the start gate after worktree creation: %s', async change => {
  const r = rig(); const folderId = r.tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await r.sessions.create({ id: 'assistant', folderId, cwd: '/tmp' });
  let release!: () => void; let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(r.directories.createWorktree).mockImplementation(async () => { entered(); await gate; return { path: '/worktree', branch: 'task', base: 'main' }; });
  let reason: string | undefined; const startRefusal = vi.fn(() => reason);
  const pending = r.service.start({ source: 'sample/repo#2' }, { kind: 'mcp', sessionId: 'assistant', folderId, toolSet: 'assistant', startRefusal });
  await waiting;
  expect(startRefusal, 'gate checked before folder creation').toHaveBeenCalledTimes(1);
  reason = change; release();
  await expect(pending, 'changed gate refuses session start').rejects.toMatchObject({ code: 'not_allowed', message: change });
  expect(startRefusal, 'gate checked again after worktree wait').toHaveBeenCalledTimes(2);
  expect(r.commands.invoke, 'refusal starts no session').not.toHaveBeenCalled();
  expect(r.tree.children(folderId), 'refusal removes the task folder').toEqual([]);
  expect(r.directories.removeWorktree, 'refusal removes the working copy').toHaveBeenCalledWith(expect.objectContaining({ path: '/worktree' }), { force: true, deleteBranch: true });
});

it('asks the starter for its refusal before the other checks after the worktree wait, and starts the session without a wait', async () => {
  const r = rig(); const folderId = r.tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await r.sessions.create({ id: 'assistant', folderId, cwd: '/tmp' });
  let reason: string | undefined; const startRefusal = vi.fn(() => reason);
  vi.mocked(r.directories.readFileAtRevision).mockImplementation(async () => { reason = 'The starter is gone'; await r.sessions.close('assistant'); return undefined; });
  const caller = { kind: 'mcp', sessionId: 'assistant', folderId, toolSet: 'assistant', startRefusal } as const;
  await expect(r.service.start({ source: 'sample/repo#2' }, caller), 'the reason of the starter, not the ended session').rejects.toMatchObject({ code: 'not_allowed', message: 'The starter is gone' });
  expect(r.commands.invoke, 'no session').not.toHaveBeenCalled();

  const other = rig(); const target = other.tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  await other.sessions.create({ id: 'assistant', folderId: target, cwd: '/tmp' });
  let waited = false; let created = false; let asked = 0;
  const last = vi.fn(() => { if (++asked === 2) void Promise.resolve().then(() => { waited = !created; }); return undefined; });
  vi.mocked(other.commands.invoke).mockImplementation(async id => { if (id === 'session_create') created = true; return { ok: true, value: { sessionId: 'started', leafId: 'leaf' } }; });
  await other.service.start({ source: 'sample/repo#2' }, { ...caller, folderId: target, startRefusal: last });
  expect([asked, created, waited], 'the session is asked for in the turn of the last check').toEqual([2, true, false]);
});

it.each(['ui', 'agent'] as const)('keeps the existing result when a task folder is moved outside its parent for %s', async kind => {
  const r = rig(); const parent = r.tree.createFolder({ title: 'Target', titleSource: 'user' });
  const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
  await r.sessions.create({ id: 'starter', folderId: parent.id, cwd: '/tmp' });
  r.tree.createLeaf({ title: 'Starter', titleSource: 'user', parentId: parent.id, surfaceType: 'claude-session', surfaceId: 'starter' });
  vi.mocked(r.directories.createWorktree).mockImplementation(async ({ folderId }) => {
    r.tree.move(folderId, { parentId: outside.id });
    return { path: '/worktree', branch: 'task', base: 'main' };
  });
  const caller = kind === 'ui' ? { kind: 'ui' } as const : { kind: 'mcp', sessionId: 'starter', folderId: parent.id } as const;
  const pending = r.service.start({ source: 'sample/repo#2', parentFolderId: parent.id }, caller);
  if (kind === 'ui') {
    const result = await pending;
    expect(r.tree.get(result.folderId)?.parentId, 'a user start follows the moved folder').toBe(outside.id);
    expect(r.directories.removeWorktree, 'the user start keeps its working copy').not.toHaveBeenCalled();
  } else {
    await expect(pending, 'an ordinary agent keeps the scope error').rejects.toMatchObject({ code: 'out_of_scope' });
    expect(r.commands.invoke, 'an ordinary agent starts no session outside its scope').not.toHaveBeenCalled();
    expect(r.directories.removeWorktree, 'the refused agent start removes its working copy').toHaveBeenCalledTimes(1);
  }
});

it('shows the warnings of a worktree in the folder of the task, and a program that the checkout did not use once for the repository', async () => {
  const { service, directories, inbox } = rig();
  const repository = vi.spyOn(directories, 'repositoryRoot').mockResolvedValue('/repo');
  const hook = `/repo/${'deep/'.repeat(30)}post-checkout`;
  const made = (warnings: readonly string[], ...names: string[]) => vi.mocked(directories.createWorktree).mockResolvedValueOnce({ path: '/work', branch: 'task', base: 'main', ...(warnings.length > 0 && { warnings }), ...(names.length > 0 && { leftOut: [{ names, warning: `did not run ${names.join()}` }] }) });
  const start = async (): Promise<string> => (await service.start({ source: 'Write tests', repoPath: '/repo' }, { kind: 'ui' })).folderId;
  const shown = (folderId: string) => inbox.list({ folderId }).map(({ kind, origin, sessionId, message, details }) => ({ kind, origin, sessionId, message, details })).sort((a, b) => a.message.localeCompare(b.message));
  const item = (message: string, details = message) => ({ kind: 'alert', origin: 'tasks:worktree', sessionId: 'started', message, details });

  made(['git fetch failed'], hook);
  const long = `did not run ${hook}. The app says this once for the repository`;
  expect(shown(await start()), 'one item for each warning, the whole text in the details').toEqual([item(`${long.slice(0, 139)}…`, long), item('git fetch failed')]);
  made(['git fetch failed'], hook);
  expect(shown(await start()), 'the second start shows its own failure alone').toEqual([item('git fetch failed')]);
  for (const { id } of inbox.list()) inbox.resolve(id, 'dismissed');
  made([], hook);
  expect(shown(await start()), 'the user dismissed the item').toEqual([]);
  made([], 'filter.local.smudge');
  expect(shown(await start()), 'another program').toEqual([item('did not run filter.local.smudge. The app says this once for the repository')]);
  repository.mockResolvedValue('/other');
  made([], hook);
  expect(shown(await start()), 'the same hook in another repository').toHaveLength(1);
});

it('starts the task when a warning cannot be shown', async () => {
  const { service, directories, inbox } = rig();
  vi.spyOn(directories, 'repositoryRoot').mockResolvedValue('/repo');
  vi.mocked(directories.createWorktree).mockResolvedValue({ path: '/work', branch: 'task', base: 'main', warnings: ['git fetch failed'] });
  vi.spyOn(inbox, 'post').mockImplementation(() => { throw new Error('store unavailable'); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  await expect(service.start({ source: 'Write tests', repoPath: '/repo' }, { kind: 'ui' })).resolves.toMatchObject({ sessionId: 'started' });
  expect(warn, 'the log says so').toHaveBeenCalledOnce();
});

it('refuses a task without room for its session before making a worktree', async () => {
  const { service, tree, directories, commands } = rig();
  let parentId: string | null = null;
  for (let i = 0; i < 63; i++) parentId = tree.createFolder({ title: 'parent', titleSource: 'user', parentId }).id;
  await expect(service.start({ source: 'sample/repo#2', parentFolderId: parentId! }, { kind: 'ui' }), 'task admission reserves its leaf').rejects.toThrow(/top level/);
  expect(directories.createWorktree, 'refusal precedes worktree creation').not.toHaveBeenCalled();
  expect(commands.invoke, 'refusal precedes session launch').not.toHaveBeenCalled();
});
