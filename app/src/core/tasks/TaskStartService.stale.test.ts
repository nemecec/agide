import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, onTestFinished } from 'vitest';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import type { PermissionMode } from '../session/types';
import { TaskStartService, type TaskStartDeps } from './TaskStartService';

const gate = () => { let open!: () => void; const wait = new Promise<void>(r => { open = r; }); return { wait, open }; };
function rig(stage: 'plan' | 'worktree') {
  const held = gate(), reached = gate();
  const tree = new InMemoryTreeService();
  const mine = tree.createFolder({ titleSource: 'user', title: 'mine' }).id;
  const other = tree.createFolder({ titleSource: 'user', title: 'other' }).id;
  const parent = tree.createFolder({ titleSource: 'user', title: 'parent', parentId: mine }).id;
  let session: { folderId: string; permissionMode: PermissionMode; status: string; title: string } | undefined = { folderId: mine, permissionMode: 'acceptEdits', status: 'idle', title: 'Caller' };
  let cap = 1;
  const recorded: string[] = [];
  const inbox = { post: vi.fn() };
  const labels = { addTaskStartLabel: vi.fn(async () => {}) };
  const close = vi.fn(async (_id: string) => {});
  const insert = vi.fn((record: { sessionId: string }) => { recorded.push(record.sessionId); });
  const pause = async () => { reached.open(); await held.wait; };
  const commands = { invoke: vi.fn(async () => ({ ok: true, value: { sessionId: 'new', leafId: 'leaf' } })) };
  const directories = {
    findRepository: async () => ({ repoPath: '/repo', remote: 'origin' }),
    createWorktree: vi.fn(async () => { if (stage === 'worktree') await pause(); return { path: '/worktree', branch: 'task', base: 'main' }; }),
    removeWorktree: vi.fn(async () => {}), readFileAtRevision: async () => undefined,
  };
  const sourceRoot = mkdtempSync(join(tmpdir(), 'task-stale-'));
  onTestFinished(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const service = new TaskStartService({ tree, commands, directories,
    folderOf: () => session?.folderId,
    sessions: { get: (id: string) => id === 'caller' || recorded.includes(id) ? session : undefined, list: () => [], close },
    store: { agentSessionIds: () => recorded, repositories: () => [], depthOf: () => 0, insert },
    labels, inbox, browser: { openTab: async () => ({ leafId: 'browser' }) },
    reader: { read: async () => { if (stage === 'plan') await pause(); return { number: 2, title: 'Task', baseRefName: 'main', files: [], body: '', author: 'author', url: '', state: 'open', headRefName: 'topic', isCrossRepository: false }; } },
    sourceDir: (id: string) => join(sourceRoot, id), emit: () => {}, appStarted: { cap: () => cap, otherLive: () => 0 },
  } as unknown as TaskStartDeps);
  return { inbox, labels, closeSession: close, insert, setCap: (value: number) => { cap = value; }, service, tree, mine, other, parent, commands, directories, held, reached, session: () => session!, close: () => { session = undefined; }, lowerCap: () => { cap = 0; } };
}
it.each(['plan', 'worktree'] as const)('checks current authority after %s', async stage => {
  for (const change of ['move-parent', 'move-created', 'move-caller', 'mode', 'close', 'exit', 'cap', 'abort'] as const) {
    if (change === 'move-created' && stage === 'plan') continue;
    const r = rig(stage), controller = new AbortController();
    const start = r.service.start({ source: 'sample/repo#2', parentFolderId: r.parent, permissionMode: 'acceptEdits' }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine }, controller.signal);
    await r.reached.wait;
    if (change === 'move-created' && stage === 'worktree') r.tree.move(r.tree.children(r.parent)[0]!.id, { parentId: r.other });
    if (change === 'move-parent') r.tree.move(r.parent, { parentId: r.other });
    if (change === 'move-caller') r.session().folderId = r.other;
    if (change === 'mode') r.session().permissionMode = 'plan';
    if (change === 'close') r.close();
    if (change === 'exit') r.session().status = 'exited';
    if (change === 'cap') r.lowerCap();
    if (change === 'abort') controller.abort();
    r.held.open();
    await expect(start, change).rejects.toThrow();
    expect(r.commands.invoke, change).not.toHaveBeenCalled();
    if (stage === 'plan') expect(r.directories.createWorktree, change).not.toHaveBeenCalled();
    expect(r.tree.children(r.parent), change).toHaveLength(0);
    if (stage === 'worktree') expect(r.directories.removeWorktree, change).toHaveBeenCalledOnce();
  }
});
it('uses the present default mode and does not count its own reservation twice', async () => {
  const r = rig('plan'), controller = new AbortController();
  const start = r.service.start({ source: 'sample/repo#2', parentFolderId: r.parent }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine }, controller.signal);
  await r.reached.wait; r.session().permissionMode = 'plan'; r.held.open(); await start;
  expect(r.commands.invoke).toHaveBeenCalledWith('session_create', expect.objectContaining({ permissionMode: 'plan' }), { kind: 'ui' }, controller.signal);
});

it('refuses an already aborted start', async () => {
  const r = rig('plan'), controller = new AbortController(); controller.abort();
  const reading = vi.spyOn(r.directories, 'findRepository');
  r.held.open();
  await expect(r.service.start({ source: 'sample/repo#2' }, { kind: 'ui' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(reading).not.toHaveBeenCalled();
  expect(r.commands.invoke).not.toHaveBeenCalled();
});

it('cleans up when the command is aborted during session creation', async () => {
  const r = rig('plan'), controller = new AbortController(), held = gate(), reached = gate();
  r.commands.invoke.mockImplementationOnce(async () => { reached.open(); await held.wait; return { ok: true, value: { sessionId: 'new', leafId: 'leaf' } }; });
  r.held.open();
  const start = r.service.start({ source: 'sample/repo#2', parentFolderId: r.parent }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine }, controller.signal);
  await reached.wait; controller.abort(); held.open();
  await expect(start).rejects.toMatchObject({ name: 'AbortError' });
  expect(r.tree.children(r.parent)).toHaveLength(0);
  expect(r.directories.removeWorktree).toHaveBeenCalledOnce();
});

it('removes the folder and the worktree of a failed start after the process of its session has ended', async () => {
  for (const how of ['abort', 'row'] as const)
    for (const closes of [true, false]) {
      const r = rig('plan'), controller = new AbortController(), closing = gate(), ended = gate();
      r.held.open();
      r.commands.invoke.mockImplementationOnce(async () => { if (how === 'abort') controller.abort(); return { ok: true, value: { sessionId: 'new', leafId: 'leaf' } }; });
      if (how === 'row') r.insert.mockImplementationOnce(() => { throw new Error('the disk is full'); });
      r.closeSession.mockImplementationOnce(async () => { closing.open(); await ended.wait; if (!closes) throw new Error('no such session'); });
      const start = r.service.start({ source: 'sample/repo#2', parentFolderId: r.parent }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine }, controller.signal);
      const failed = expect(start, how).rejects.toThrow(how === 'row' ? 'the disk is full' : 'aborted');
      await closing.wait;
      expect(r.closeSession, 'the session of the start closes').toHaveBeenCalledExactlyOnceWith('new');
      expect(r.directories.removeWorktree, 'the worktree waits for the process').not.toHaveBeenCalled();
      expect(r.tree.children(r.parent), 'and so does the folder').toHaveLength(1);
      ended.open(); await failed;
      expect(r.tree.children(r.parent), 'the folder has gone').toHaveLength(0);
      expect(r.directories.removeWorktree, `the worktree has gone, the close ${closes ? 'worked' : 'failed'}`).toHaveBeenCalledOnce();
    }
});

it('keeps cleaning up after the task folder is removed during preparation', async () => {
  const r = rig('worktree');
  const start = r.service.start({ source: 'sample/repo#2', parentFolderId: r.parent }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine });
  await r.reached.wait;
  r.tree.remove(r.parent);
  r.held.open();
  await expect(start).rejects.toMatchObject({ code: 'not_found' });
  expect(r.directories.removeWorktree).toHaveBeenCalledOnce();
});
it('answers an unknown parent as not_found', async () => {
  const r = rig('plan');
  await expect(r.service.start({ source: 'task', parentFolderId: 'missing' }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine })).rejects.toMatchObject({ code: 'not_found' });
});
it('refuses a leaf as the parent before it counts the agents, so no alert of the cap goes out', async () => {
  const r = rig('plan');
  r.lowerCap();
  const leaf = r.tree.createLeaf({ titleSource: 'user', title: 'note', parentId: r.mine, surfaceType: 'note', surfaceId: 'a-note' }).id;
  await expect(r.service.start({ source: 'task', parentFolderId: leaf }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine }), 'the refusal names the parent').rejects.toMatchObject({ code: 'invalid_source' });
  expect(r.inbox.post, 'the alert of the cap').not.toHaveBeenCalled();
});
it('refuses a caller without a present folder', async () => {
  const r = rig('plan');
  const start = r.service.start({ source: 'sample/repo#2' }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine });
  await r.reached.wait;
  Object.assign(r.session(), { folderId: undefined });
  r.held.open();
  await expect(start).rejects.toMatchObject({ code: 'out_of_scope', message: 'the caller session must have a folder' });
});

it('releases the reservation when a row is inserted while linking waits', async () => {
  const r = rig('plan'), reached = gate(), held = gate();
  r.setCap(2); r.held.open();
  r.labels.addTaskStartLabel.mockImplementationOnce(async () => { reached.open(); await held.wait; });
  const caller = { kind: 'mcp', sessionId: 'caller', folderId: r.mine } as const;
  const first = r.service.start({ source: 'sample/repo#2' }, caller);
  await reached.wait;
  await expect(r.service.start({ source: 'sample/repo#2' }, caller)).resolves.toHaveProperty('sessionId');
  held.open(); await first;
  await expect(r.service.start({ source: 'sample/repo#2' }, caller)).rejects.toThrow('2 app-started agents');
});

it('finishes recording when cancellation arrives during the label step', async () => {
  const r = rig('plan'), controller = new AbortController();
  r.held.open();
  r.labels.addTaskStartLabel.mockImplementationOnce(async () => { controller.abort(); });
  await expect(r.service.start({ source: 'sample/repo#2' }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine }, controller.signal)).resolves.toHaveProperty('sessionId');
  expect(r.directories.removeWorktree).not.toHaveBeenCalled();
});

it('posts the cap alert in the present folder after the caller moves during planning', async () => {
  const r = rig('plan');
  const start = r.service.start({ source: 'sample/repo#2', parentFolderId: r.parent }, { kind: 'mcp', sessionId: 'caller', folderId: r.mine });
  await r.reached.wait;
  r.session().folderId = r.other;
  r.tree.move(r.parent, { parentId: r.other });
  r.lowerCap();
  r.held.open();
  await expect(start).rejects.toMatchObject({ code: 'at_cap' });
  expect(r.inbox.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ folderId: r.other, origin: 'tasks:agent_cap' }));
  expect(r.commands.invoke).not.toHaveBeenCalled();
});
