import { expect, it, vi } from 'vitest';
import type { Caller } from '../commands/types';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { TaskStartService, type TaskStartDeps } from './TaskStartService';

/** Where an agent may start a task. Every title outside its folder holds `SECRET`. */

const MARK = 'SECRET';

/** A task start over fakes: no process, no repository. `duringRead` runs while the pull request of the source is read. */
function rig(duringRead: (world: { tree: InMemoryTreeService; mine: string; below: string; other: string; session: { folderId: string } }) => void = () => {}) {
  const tree = new InMemoryTreeService();
  const above = tree.createFolder({ titleSource: 'user', title: `${MARK} above` }).id;
  const mine = tree.createFolder({ titleSource: 'user', title: 'mine', parentId: above }).id;
  const below = tree.createFolder({ titleSource: 'user', title: 'below', parentId: mine }).id;
  const other = tree.createFolder({ titleSource: 'user', title: `${MARK} other`, parentId: above }).id;
  const foreignLeaf = tree.createLeaf({ titleSource: 'user', title: `${MARK} note`, parentId: other, surfaceType: 'note', surfaceId: 'n1' }).id;
  const ownLeaf = tree.createLeaf({ titleSource: 'user', title: 'note', parentId: mine, surfaceType: 'note', surfaceId: 'n2' }).id;
  const session = { id: 'caller', folderId: mine, permissionMode: 'default', status: 'busy', title: 'Caller' };
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: mine, surfaceType: 'claude-session', surfaceId: 'caller' });
  const invoke = vi.fn(async (_id: string, _input: unknown, _caller: Caller) => ({ ok: true, value: { sessionId: 'started', leafId: 'leaf' } }));
  const createWorktree = vi.fn(async () => ({ path: '/worktree', branch: 'task', base: 'main' }));
  const service = new TaskStartService({
    tree,
    commands: { invoke },
    directories: { defaultDir: () => '/plain', findRepository: async () => ({ repoPath: '/repo', remote: 'origin' }), createWorktree, removeWorktree: async () => {}, readFileAtRevision: async () => undefined },
    sessions: { get: (id: string) => (id === 'caller' ? session : undefined), list: () => [session] },
    folderOf: () => session.folderId,
    store: { agentSessionIds: () => [], repositories: () => ['/repo-of-another-folder'], depthOf: () => 0, insert: () => {} },
    inbox: { post: () => {} },
    browser: { openTab: async () => ({ leafId: 'browser' }) },
    reader: {
      read: async () => {
        duringRead({ tree, mine, below, other, session });
        const leaf = tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 'caller')!;
        tree.move(leaf.id, { parentId: session.folderId });
        return { number: 2, title: 'Task', url: '', state: 'open', author: 'author', headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] };
      },
    },
    sourceDir: () => '/nonexistent/agide-task-source',
    emit: () => {},
  } as unknown as TaskStartDeps);
  const caller: Caller = { kind: 'mcp', sessionId: 'caller', folderId: mine };
  /** The parent of the folder that the start creates its session in. */
  const start = async (input: { source?: string; parentFolderId?: string; repoPath?: string }) => {
    const known = new Set(tree.list().map((node) => node.id));
    const result = await service.start({ source: 'Check the build', ...input }, caller).then(
      () => 'started' as const,
      (error: Error & { code?: string }) => ({ code: error.code, message: error.message }),
    );
    return { result, created: tree.list().filter((node) => !known.has(node.id)).map((node) => node.parentId) };
  };
  return { tree, above, mine, below, other, foreignLeaf, ownLeaf, start, invoke, createWorktree };
}

it('starts in the folder of the caller by default and in a folder below it when named', async () => {
  const r = rig();
  expect(await r.start({}), 'no parent').toEqual({ result: 'started', created: [r.mine] });
  expect(await r.start({ parentFolderId: r.below }), 'a folder below').toEqual({ result: 'started', created: [r.below] });
});

it('answers every node outside alike, so a leaf elsewhere is not told from a folder, and creates nothing', async () => {
  const r = rig();
  for (const parentFolderId of [r.above, r.other, r.foreignLeaf]) {
    const { result, created } = await r.start({ parentFolderId });
    expect(result, 'the refusal').toEqual({ code: 'out_of_scope', message: `node ${parentFolderId} is not in your folder ${r.mine}; call ui_list_tree to see the nodes you can change` });
    expect(created, 'no folder').toEqual([]);
  }
  expect(r.invoke, 'no session').not.toHaveBeenCalled();
});

it('says that a leaf of its own folder is not a folder', async () => {
  const r = rig();
  expect((await r.start({ parentFolderId: r.ownLeaf })).result, 'the refusal').toMatchObject({ code: 'invalid_source', message: `${r.ownLeaf} is not a folder` });
});

it('does not name the repositories that other folders used when it refuses a path', async () => {
  const r = rig();
  const { result, created } = await r.start({ repoPath: '/somewhere' });
  expect(result, 'the refusal').toEqual({ code: 'not_allowed', message: 'repoPath must be a repository the user already used in a task start' });
  expect(created, 'no folder').toEqual([]);
});

it.each([
  ['the parent folder moves out of the folder of the caller', ({ tree, below, other }) => void tree.move(below, { parentId: other })],
  ['the session of the caller moves to another folder', ({ session, other }) => void (session.folderId = other)],
  ['the parent folder is removed', ({ tree, below }) => void tree.remove(below)],
] as [string, NonNullable<Parameters<typeof rig>[0]>][])('starts nothing when, while the pull request is read, %s', async (_change, duringRead) => {
  const r = rig(duringRead);
  const { result, created } = await r.start({ source: 'sample/repo#2', parentFolderId: r.below });
  expect(result, 'refused').not.toBe('started');
  expect(created, 'no folder').toEqual([]);
  expect(r.createWorktree, 'no worktree').not.toHaveBeenCalled();
  expect(r.invoke, 'no session').not.toHaveBeenCalled();
});
