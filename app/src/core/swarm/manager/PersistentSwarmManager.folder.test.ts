import { expect, it, onTestFinished, vi } from 'vitest';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { openStore } from '../../store/Store';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import type { NodeId } from '../../tree/types';
import { InMemoryAgentRuntime } from '../runtime/InMemoryAgentRuntime';
import { PersistentSwarmManager, type PersistentSwarmManagerDeps } from './PersistentSwarmManager';
import { BudgetLedger } from './BudgetLedger';
import { SwarmStore } from './SwarmStore';
import { ManualClock } from './timers';
import { TreeFolders } from './TreeFolders';
vi.mock('../../isolation/hostTools', () => ({ systemExecFileSync: () => { throw new Error('process forbidden'); } }));
vi.mock('../../isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('signal forbidden'); }, signalProcessGroup: () => { throw new Error('signal forbidden'); } }));

const UI = { kind: 'ui' } as const;
const DEFINITION = { version: 1, goal: 'Task', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt: '/text complete', workspace: 'scratch' }] };

/** A manager over the tree of the app, whose agents get their leaves as in the swarm module. */
function rig() {
  const db = openStore(':memory:'), tree = new SqliteTreeService(db), runtime = new InMemoryAgentRuntime(), clock = new ManualClock();
  const inbox = new InMemoryInboxService(tree), store = new SwarmStore(db);
  const state = { cap: 0 };
  const leafOf = (sessionId: string): NodeId | undefined => tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === sessionId)?.id;
  const workspaces = { prepare: vi.fn(async () => ({ cwd: '/tmp', conflicts: [] })), removeScratchAndInputs: async () => {} };
  const build = () => new PersistentSwarmManager({
    runtime, inbox, workspaces, store, folders: new TreeFolders(tree), cap: () => state.cap, retryDelayMs: false, timers: clock, now: clock.now, leafOf,
    processes: { alive: () => false, commandLine: () => undefined, terminate: () => { throw new Error('process forbidden'); } },
    onStarted: ({ folderId, agent, sessionId }: Parameters<NonNullable<PersistentSwarmManagerDeps['onStarted']>>[0]) => {
      if (folderId !== null && leafOf(sessionId) === undefined) tree.createLeaf({ title: agent, titleSource: 'user', parentId: folderId, surfaceType: 'claude-session', surfaceId: sessionId });
    },
  } as unknown as PersistentSwarmManagerDeps);
  const managers = [build()];
  onTestFinished(async () => { for (const manager of managers) await manager.shutdown(); await runtime.dispose(); inbox.dispose(); db.close(); });
  /** A folder with `levels` folders up to the top, itself included. */
  const chain = (levels: number): NodeId => {
    let parentId: NodeId | null = null;
    for (let i = 0; i < levels; i++) parentId = tree.createFolder({ title: 'parent', titleSource: 'user', parentId }).id;
    return parentId!;
  };
  return { db, tree, runtime, inbox, state, workspaces, chain, manager: managers[0]!, restart: () => { managers.push(build()); return managers.at(-1)!; } };
}
const agentOf = (manager: PersistentSwarmManager, swarmId: string) => manager.status(swarmId, UI).agents[0]!;

it.each(['the same run', 'a restart'])('fails a waiting agent whose folder has no room for its leaf, before a process starts, in %s', async (run) => {
  const r = rig();
  const { swarmId, folderId } = await r.manager.start({ definition: DEFINITION }, UI);
  expect(agentOf(r.manager, swarmId).state, 'no slot is free').toBe('queued');
  r.tree.move(folderId, { parentId: r.chain(63) });
  const manager = run === 'a restart' ? r.restart() : r.manager;
  r.state.cap = 4;
  await manager.send(swarmId, {}, UI);
  expect(r.runtime.launches, 'no process starts').toEqual([]);
  expect(r.workspaces.prepare, 'no workspace is made').not.toHaveBeenCalled();
  expect(agentOf(manager, swarmId), 'the agent failed for its folder and does not try again').toMatchObject({ state: 'failed', reason: 'folder' });
  expect(manager.status(swarmId, UI).state, 'the swarm ended').toBe('failed');
  expect(r.inbox.list({}).map((item) => item.details), 'the inbox says what to do').toEqual([expect.stringMatching(/closer to the top level/)]);
});

it('fails the agent when the folder moves while its workspace is prepared', async () => {
  const r = rig();
  const { swarmId, folderId } = await r.manager.start({ definition: DEFINITION }, UI);
  const parentId = r.chain(63);
  r.workspaces.prepare.mockImplementationOnce(async () => { r.tree.move(folderId, { parentId }); return { cwd: '/tmp', conflicts: [] }; });
  r.state.cap = 4;
  await r.manager.send(swarmId, {}, UI);
  expect(r.runtime.launches, 'no process starts').toEqual([]);
  expect(agentOf(r.manager, swarmId)).toMatchObject({ state: 'failed', reason: 'folder' });
});

it('ends the process of an agent that gets no leaf, when the folder moves during the start', async () => {
  const r = rig();
  const { swarmId, folderId } = await r.manager.start({ definition: { ...DEFINITION, agents: [{ name: 'a', prompt: '/sleep 60000', workspace: 'scratch' }] } }, UI);
  const parentId = r.chain(63), launch = r.runtime.launch.bind(r.runtime);
  vi.spyOn(r.runtime, 'launch').mockImplementationOnce(async (spec) => { r.tree.move(folderId, { parentId }); await launch(spec); });
  r.state.cap = 4;
  await r.manager.send(swarmId, {}, UI);
  await vi.waitFor(() => expect(agentOf(r.manager, swarmId), 'the agent ends').toMatchObject({ state: 'failed', reason: 'folder' }));
  expect(r.runtime.launches.map((spec) => r.runtime.isLive(spec.sessionId)), 'the process is gone').toEqual([false]);
  expect(r.inbox.list({}).map((item) => item.details), 'the inbox says what to do').toEqual([expect.stringMatching(/closer to the top level/)]);
});

it('fails a waiting agent whose folder was removed, and stores the end of its swarm', async () => {
  const r = rig();
  const { swarmId, folderId } = await r.manager.start({ definition: DEFINITION }, UI);
  r.tree.remove(folderId);
  r.state.cap = 4;
  await r.manager.send(swarmId, {}, UI);
  expect(r.runtime.launches, 'no process starts').toEqual([]);
  expect(agentOf(r.manager, swarmId)).toMatchObject({ state: 'failed', reason: 'folder' });
  expect(r.db.prepare('SELECT state, folder_id FROM swarms').all(), 'the row has the end and no folder').toEqual([{ state: 'failed', folder_id: null }]);
});

it('resumes an agent that has its leaf, also where the tree takes no new one', async () => {
  const r = rig();
  r.state.cap = 4;
  const { swarmId, folderId } = await r.manager.start({ definition: DEFINITION }, UI);
  await vi.waitFor(() => expect(agentOf(r.manager, swarmId).state, 'the first run ends').toBe('done'));
  // A tree from before the limit: the move of a folder with a leaf below it is refused.
  r.db.prepare('UPDATE tree_nodes SET parent_id = ? WHERE id = ?').run(r.chain(64), folderId);
  await r.manager.send(swarmId, { agent: 'a', message: 'Go on' }, UI);
  expect(r.runtime.launches.map((spec) => spec.firstMessage).at(-1), 'the message starts the agent again').toContain('Go on');
  await vi.waitFor(() => expect(agentOf(r.manager, swarmId).state, 'the second run ends').toBe('done'));
});

it.each(['folder', 'spawn', 'budget'] as const)('schedules a dependent stage after a start ends without an exit: %s', async cause => {
  const r = rig();
  const { swarmId, folderId } = await r.manager.start({ definition: { ...DEFINITION, failurePolicy: 'continue', agents: [
    { name: 'a', prompt: '/text first', workspace: 'scratch', stage: 0 },
    { name: 'b', prompt: '/text second', workspace: 'scratch', stage: 1 },
  ] } }, UI);
  if (cause === 'folder') r.tree.move(folderId, { parentId: r.chain(63) });
  else if (cause === 'budget') {
    const reserve = vi.spyOn(BudgetLedger.prototype, 'reserve').mockReturnValueOnce({ ok: false, reason: 'agent-spent' });
    onTestFinished(() => reserve.mockRestore());
  }
  else vi.spyOn(r.runtime, 'launch').mockRejectedValueOnce(new Error('spawn refused'));
  r.state.cap = 4;
  await r.manager.send(swarmId, {}, UI);
  await vi.waitFor(() => expect(r.manager.status(swarmId, UI).agents.map(agent => agent.state), 'both stages finish without another scheduling event').toEqual(['failed', cause === 'folder' ? 'failed' : 'done']));
});
