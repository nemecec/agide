import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { hold } from '../../core/swarm/manager/managerProbe';
import { SwarmWorkspaces } from '../../core/swarm/workspace/SwarmWorkspaces';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { init as swarmInit } from './swarm';
import { init as tasksInit } from './tasks';

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('process forbidden'); } }));
vi.mock('../../core/isolation/hostTools', () => ({ systemExecFileSync: () => { throw new Error('process forbidden'); } }));
vi.mock('../../core/isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('signal forbidden'); }, signalProcessGroup: () => { throw new Error('signal forbidden'); } }));
vi.mock('../../core/tasks/claudeTrust', () => ({ isFolderTrusted: () => false, claudeJsonPath: () => '/unused' }));

/** The swarm and the tasks module of one profile with a cap of one, and the steps in which each of them has taken a slot without a row. */
async function rig() {
  vi.stubEnv('AGIDE_SWARM_RUNTIME', 'fake');
  const dir = mkdtempSync(join(tmpdir(), 'swarm-cap-')), db = openStore(':memory:');
  const tree = new SqliteTreeService(db), sessions = new FakeSessionService(), commands = new CommandRegistry();
  const folder = tree.createFolder({ titleSource: 'user', title: 'mine' }).id;
  const caller = await sessions.create({ folderId: folder, cwd: dir, launchPath: 'stream-json', permissionMode: 'auto' });
  const running = new Set<string>();
  const deps = {
    tree, sessions, folderOf: () => folder,
    profile: { id: 'default', settings: () => ({ claudeConfig: { mode: 'shared' }, tools: { mode: 'shared' }, env: {}, agents: { maxConcurrentAppStarted: 1 } }) },
    permissions: { settings: () => ({ trustAppCreatedFolders: false }) },
    inbox: { post: () => {}, list: () => [], resolveByDedupeKey: () => {} },
    agents: {
      controller: { appStartedRunning: () => running.size, trackAppStarted: (id: string) => { running.add(id); }, streamMessage: () => {}, streamExited: (id: string) => { running.delete(id); } },
      store: { list: () => [...running].map((sessionId) => ({ ref: { sessionId }, origin: 'app-started' })) },
    },
    browser: { openTab: async () => ({}) }, launch: { register: () => () => {} }, streams: {},
  };
  const ctx = { db, dataDir: dir, events: createAppEventBus(), commands };
  const tasks = tasksInit(ctx as never, deps as never);
  const swarm = swarmInit(ctx as never, { ...deps, tasks: tasks.service } as never);
  onTestFinished(async () => { await swarm.dispose?.(); await tasks.dispose?.(); db.close(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  const preparation = hold(), creation = hold();
  vi.spyOn(SwarmWorkspaces.prototype, 'prepare').mockImplementation(async () => { await preparation.arrive(); return { kind: 'scratch', cwd: dir, inputsDir: dir, conflicts: [] }; });
  const task = { fails: false, sessionId: '' };
  commands.register({
    id: 'session_create', title: 'create', description: 'create', input: z.any(), ui: false, mcp: false, mcpExempt: 'test',
    run: async ({ folderId }: { folderId: string }) => {
      await creation.arrive();
      if (task.fails) throw new Error('no session');
      task.sessionId = (await sessions.create({ folderId, cwd: dir, launchPath: 'stream-json' })).id;
      return { sessionId: task.sessionId, leafId: tree.createLeaf({ titleSource: 'user', title: 'task', parentId: folderId, surfaceType: 'claude-session', surfaceId: task.sessionId }).id };
    },
  } as never);
  const definition = { version: 1, goal: 'swarm', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt: '/sleep 10000', workspace: 'scratch' }] };
  return {
    sessions, preparation, creation, task,
    startTask: () => commands.invoke('task_start', { source: 'task' }, { kind: 'mcp', sessionId: caller.id, folderId: folder }),
    startSwarm: () => commands.invoke('swarm_start', { definition }, { kind: 'ui' }),
    agent: () => { const { id } = swarm.service.manager.list({}, { kind: 'ui' })[0]!; return swarm.service.manager.status(id, { kind: 'ui' }).agents[0]!; },
  };
}

it('refuses a task start while the workspace of a swarm agent is prepared', async () => {
  const r = await rig();
  r.creation.release();
  const starting = r.startSwarm();
  await r.preparation.reached;
  expect(await r.startTask(), 'the agent holds the only slot').toMatchObject({ ok: false, error: { message: expect.stringContaining('1 app-started agents already run') } });
  r.preparation.release();
  await starting;
  expect(await r.startTask(), 'the running agent holds the slot').toMatchObject({ ok: false });
  expect(r.agent().state, 'the agent of the swarm runs').toBe('running');
});

it('queues a swarm agent while the session of a task start is created, and starts it when that session has ended', async () => {
  const r = await rig();
  r.preparation.release();
  const task = r.startTask();
  await r.creation.reached;
  await r.startSwarm();
  expect(r.agent(), 'the start of the task holds the only slot').toMatchObject({ state: 'queued', queuedFor: 'slot' });
  r.creation.release();
  expect(await task, 'the task starts').toMatchObject({ ok: true });
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  expect(r.agent(), 'the session of the task holds the slot').toMatchObject({ state: 'queued', queuedFor: 'slot' });
  await r.sessions.close(r.task.sessionId);
  await vi.waitFor(() => expect(r.agent().state, 'the agent takes the free slot').toBe('running'), 3_000);
});

it('gives the slot of a task start that fails to the swarm', async () => {
  const r = await rig();
  r.preparation.release();
  const task = r.startTask();
  await r.creation.reached;
  await r.startSwarm();
  r.task.fails = true;
  r.creation.release();
  expect(await task, 'the task fails').toMatchObject({ ok: false });
  await vi.waitFor(() => expect(r.agent().state, 'the agent takes the free slot').toBe('running'), 3_000);
});
