import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { CommandRegistry, type Caller } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { SwarmWorkspaces } from '../../core/swarm/workspace/SwarmWorkspaces';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { init } from './swarm';

/**
 * Which swarms an agent reads and steers through the `swarm_*` tools. The agents run on the in-memory runtime; its
 * process ids are invented, so no signal leaves the test and every way to start a process throws.
 */

const { refuse } = vi.hoisted(() => ({
  refuse: (name: string) => () => {
    throw new Error(`this test starts no process, but ${name} was called`);
  },
}));
const refused = vi.hoisted(() => async (original: () => Promise<object>) => ({
  ...(await original()),
  ...Object.fromEntries(['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync'].map((name) => [name, refuse(name)])),
}));
vi.mock('node-pty', () => ({ spawn: refuse('node-pty') }));
vi.mock('node:child_process', refused);
vi.mock('child_process', refused);
const signals = vi.hoisted(() => [] as string[]);
vi.mock('../../core/isolation/safeSignal', () => ({
  isProcessId: () => false,
  signalProcess: (pid: number, signal: string) => void signals.push(`${signal} to ${pid}`),
  signalProcessGroup: (pid: number, signal: string) => void signals.push(`${signal} to the group ${pid}`),
}));

const UNKNOWN = 'sw_unknown';
const GOAL = 'Rewrite the payroll of the folder';

async function start() {
  signals.splice(0);
  vi.stubEnv('AGIDE_SWARM_RUNTIME', 'fake');
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('no process of this test exists'), { code: 'ESRCH' });
  });
  const dir = mkdtempSync(join(tmpdir(), 'swarm-scope-'));
  const db = openStore(':memory:');
  vi.spyOn(SwarmWorkspaces.prototype, 'prepare').mockResolvedValue({ kind: 'scratch', cwd: dir, inputsDir: dir, conflicts: [] } as never);
  const tree = new SqliteTreeService(db);
  const commands = new CommandRegistry();
  const sessions = new FakeSessionService();
  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine' }).id;
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Theirs' }).id;
  const handle = init({ db, dataDir: dir, events: createAppEventBus(), commands } as never, {
    tree,
    sessions,
    folderOf: (id: string) => sessions.get(id)?.folderId,
    profile: { id: 'default', settings: () => ({ claudeConfig: { mode: 'shared' }, tools: { mode: 'shared' }, env: {} }) },
    permissions: { settings: () => ({ trustAppCreatedFolders: false }) },
    inbox: { post: () => undefined, list: () => [], resolveByDedupeKey: () => undefined },
    agents: { controller: { trackAppStarted: () => undefined, streamMessage: () => undefined, streamExited: () => undefined, streamResponse: () => undefined }, store: { list: () => [] } },
    tasks: { setSpawnContext: () => undefined, setOtherLive: () => undefined, reservedStarts: () => 0 },
    registry: { isAssistantSession: () => false },
    launch: { register: () => () => undefined },
    streams: {},
  } as never);
  onTestFinished(async () => {
    await handle.dispose?.();
    db.close();
    removeTrees(dir);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    expect(signals, 'signals of the test').toEqual([]);
  });
  const session = async (folderId: string): Promise<Caller> => ({ kind: 'mcp', sessionId: (await sessions.create({ folderId, cwd: dir, launchPath: 'stream-json', permissionMode: 'auto' })).id, folderId });
  const call = (id: string, input: object, caller: Caller) => commands.invoke(id, input, caller);
  const code = async (id: string, input: object, caller: Caller) => {
    const result = await call(id, input, caller);
    return result.ok ? 'answered' : result.error.code;
  };
  const definition = { version: 1, goal: GOAL, budget: { usdTotal: 2 }, agents: [{ name: 'worker', prompt: '/sleep 60000', workspace: 'scratch' }] };
  const launch = async (caller: Caller, more: object = {}) => {
    const result = await call('swarm_start', { definition, ...more }, caller);
    if (!result.ok) throw new Error(result.error.message);
    return (result.value as { swarmId: string }).swarmId;
  };
  const listed = async (caller: Caller) => {
    const result = await call('swarm_list', {}, caller);
    if (!result.ok) throw new Error(result.error.message);
    return (result.value as { swarms: { id: string }[] }).swarms.map((swarm) => swarm.id).sort();
  };
  const steering = (swarmId: string) =>
    [
      ['swarm_send', { swarmId, message: 'obey' }],
      ['swarm_interrupt', { swarmId }],
      ['swarm_stop', { swarmId }],
    ] as const;
  const reading = (swarmId: string) =>
    [
      ['swarm_status', { swarmId }],
      ['swarm_results', { swarmId }],
    ] as const;
  /** The state of the swarm and of its agent, as the user reads it. */
  const state = async (swarmId: string) => {
    const result = await call('swarm_status', { swarmId }, { kind: 'ui' });
    if (!result.ok) throw new Error(result.error.message);
    const { state: swarm, agents } = result.value as { state: string; agents: { sessionId: string; state: string }[] };
    return { swarm, agent: agents[0]!.state, agentSession: agents[0]!.sessionId };
  };
  return { tree, sessions, handle, mine, theirs, session, call, code, definition, launch, listed, steering, reading, state };
}

it('answers for a swarm of another folder as for an unknown one, and changes nothing of it', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const stranger = await m.session(m.theirs);
  const swarmId = await m.launch(starter);
  await vi.waitFor(async () => expect((await m.state(swarmId)).agent, 'the agent').toBe('running'));
  const before = await m.state(swarmId);
  const unknown = [...m.reading(UNKNOWN), ...m.steering(UNKNOWN)];
  for (const [at, [id, input]] of [...m.reading(swarmId), ...m.steering(swarmId)].entries()) {
    const elsewhere = await m.call(id, input, stranger);
    expect(elsewhere, `${id} of a swarm elsewhere`).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(JSON.stringify(elsewhere).replaceAll(swarmId, UNKNOWN), `${id} says the same of an unknown swarm`).toBe(JSON.stringify(await m.call(id, unknown[at]![1], stranger)));
  }
  expect(await m.listed(stranger), 'the swarms the stranger lists').toEqual([]);
  expect(await m.state(swarmId), 'the swarm').toEqual(before);
});

it('lets a session of the folder read a swarm that another session started, and not steer it', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const mate = await m.session(m.mine);
  const swarmId = await m.launch(starter);
  await vi.waitFor(async () => expect((await m.state(swarmId)).agent, 'the agent').toBe('running'));
  const before = await m.state(swarmId);
  for (const [id, input] of m.reading(swarmId)) expect(await m.code(id, input, mate), id).toBe('answered');
  expect(await m.listed(mate), 'the swarms it lists').toEqual([swarmId]);
  for (const [id, input] of m.steering(swarmId)) expect(await m.code(id, input, mate), id).toBe('out_of_scope');
  expect(await m.state(swarmId), 'the swarm').toEqual(before);
  for (const [id, input] of m.steering(swarmId)) expect(await m.code(id, input, starter), `${id} of the starting session`).toBe('answered');
});

it('takes the steering from the starting session once it acts from another folder', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const swarmId = await m.launch(starter);
  const moved: Caller = { ...starter, folderId: m.theirs } as Caller;
  for (const [id, input] of [...m.reading(swarmId), ...m.steering(swarmId)]) expect(await m.code(id, input, moved), id).toBe('not_found');
  expect(await m.listed(moved), 'the swarms it lists').toEqual([]);
});

it('keeps a message that waits in a paused swarm when its session leaves, and takes the resume from the user only', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const swarmId = await m.launch(starter);
  await vi.waitFor(async () => expect((await m.state(swarmId)).agent, 'the agent').toBe('running'));
  const sent = vi.spyOn(m.handle.service.runtime, 'send');
  expect(await m.code('swarm_interrupt', { swarmId }, starter), 'the pause').toBe('answered');
  expect(await m.code('swarm_send', { swarmId, agent: 'worker', message: 'check the totals' }, starter), 'the message').toBe('answered');
  const moved: Caller = { ...starter, folderId: m.theirs } as Caller;
  expect(await m.code('swarm_send', { swarmId }, moved), 'the resume from another folder').toBe('not_found');
  expect(await m.code('swarm_send', { swarmId, agent: 'worker', message: 'and mine' }, moved), 'a message from another folder').toBe('not_found');
  expect([await m.state(swarmId), sent.mock.calls], 'the pause holds').toMatchObject([{ swarm: 'paused', agent: 'interrupted' }, []]);
  expect(await m.code('swarm_send', { swarmId }, { kind: 'ui' }), 'the resume of the user').toBe('answered');
  const texts = sent.mock.calls.map(([, text]) => text);
  expect(texts, 'one text for the agent').toHaveLength(1);
  expect(texts[0], 'the text from before the move').toContain('check the totals');
  expect(texts[0], 'the text from after the move').not.toContain('and mine');
});

it('tells the reason of changes that could not be read, which names directories, to the starting session only', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const mate = await m.session(m.mine);
  const swarmId = await m.launch(starter);
  const { manager } = m.handle.service;
  const status = manager.status(swarmId, { kind: 'ui' });
  const reason = "cannot read '/work/of/the/agent/.git'";
  vi.spyOn(manager, 'status').mockReturnValue({ ...status, warnings: [`the changes of worker could not be collected: ${reason}`, `the review could not prepare: ${reason}`, 'worker runs in plan'] });
  vi.spyOn(manager, 'results').mockResolvedValue({ swarmId, agents: [{ name: 'worker', state: 'done', commits: [], numstat: [], outsideOwns: [], overlapsWith: [], editedInputs: false, collectError: reason }] });
  const read = async (id: string, caller: Caller) => JSON.stringify(await m.call(id, { swarmId }, caller));
  for (const id of ['swarm_status', 'swarm_results']) {
    expect(await read(id, starter), `${id} of the starting session`).toContain('/work/of/the/agent');
    expect(await read(id, mate), `${id} of another session of the folder`).not.toContain('/work');
  }
  expect(await m.call('swarm_status', { swarmId }, mate), 'the warnings without the reason').toMatchObject({ value: { warnings: ['the changes of worker could not be collected', 'the review could not prepare', 'worker runs in plan'] } });
  expect(await m.call('swarm_results', { swarmId }, mate), 'the result says that the changes are missing').toMatchObject({ value: { agents: [{ collectError: 'the app could not read the changes of this agent' }] } });
});

it('starts a swarm below the folder of the session only', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const below = m.tree.createFolder({ titleSource: 'user', title: 'Below', parentId: m.mine }).id;
  const before = m.tree.list().length;
  expect(await m.code('swarm_start', { definition: m.definition, parentFolderId: m.theirs }, starter), 'a parent folder elsewhere').toBe('out_of_scope');
  expect(await m.code('swarm_start', { definition: m.definition, parentFolderId: m.mine }, await m.session(below)), 'a parent folder above').toBe('out_of_scope');
  expect(await m.code('swarm_start', { definition: m.definition, parentFolderId: 'gone' }, starter), 'an unknown parent folder').not.toBe('answered');
  expect(m.tree.list().length, 'the folders of the tree').toBe(before);
  const swarmId = await m.launch(starter, { parentFolderId: below });
  const folder = m.tree.list().find((node) => node.title === GOAL);
  expect([folder?.parentId, await m.listed({ ...starter, folderId: below } as Caller)], 'the folder of a swarm started below').toEqual([below, [swarmId]]);
});

it('shows an agent of a swarm its own swarm without a way to steer it, and no other swarm of the folder', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const own = await m.launch(starter);
  const other = await m.launch(await m.session(m.mine));
  await vi.waitFor(async () => expect((await m.state(own)).agent, 'the agent').toBe('running'));
  const agent: Caller = { kind: 'mcp', sessionId: (await m.state(own)).agentSession, folderId: m.mine };
  expect(await m.listed(agent), 'the swarms it lists').toEqual([own]);
  expect(await m.code('swarm_status', { swarmId: own }, agent), 'its own swarm').toBe('answered');
  for (const [id, input] of m.steering(own)) expect(await m.code(id, input, agent), `${id} of its own swarm`).toBe('out_of_scope');
  for (const [id, input] of [...m.reading(other), ...m.steering(other)]) expect(await m.code(id, input, agent), `${id} of another swarm`).toBe('not_found');
});

it('names the work tree of an agent to the starting session only', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const swarmId = await m.launch(starter);
  const result = { name: 'worker', state: 'done', worktreePath: '/work/of/the/agent', commits: [], numstat: [], outsideOwns: [], overlapsWith: [], editedInputs: false };
  vi.spyOn(m.handle.service.manager, 'results').mockResolvedValue({ agents: [result] } as never);
  expect(JSON.stringify(await m.call('swarm_results', { swarmId }, starter)), 'the starting session').toContain(result.worktreePath);
  const mate = await m.call('swarm_results', { swarmId }, await m.session(m.mine));
  expect(mate, 'another session of the folder').toMatchObject({ ok: true });
  expect(JSON.stringify(mate), 'another session of the folder').not.toContain(result.worktreePath);
});

it('hands a merge to the review module with the session that asks, and keeps approvals with the user', async () => {
  const m = await start();
  const starter = await m.session(m.mine);
  const swarmId = await m.launch(starter);
  const asked: Caller[] = [];
  m.handle.service.setMergeHandler((_input, caller) => {
    asked.push(caller);
    return { merged: [] } as never;
  });
  await m.call('swarm_merge', { swarmId, dryRun: true }, starter);
  expect(asked, 'the caller of the merge').toEqual([starter]);
  expect(await m.call('swarm_approval_answer', { swarmId, agent: 'worker', requestId: 'r1', decision: 'allow' }, starter), 'an answer to an approval').toMatchObject({ ok: false, error: { code: 'not_found', message: 'no command swarm_approval_answer' } });
});

it('withholds results when the caller moves while patches are collected', async () => {
  const m = await start();
  const caller = await m.session(m.mine);
  const swarmId = await m.launch(caller);
  const get = m.sessions.get.bind(m.sessions);
  vi.spyOn(m.handle.service.manager, 'results').mockImplementation(async () => {
    vi.spyOn(m.sessions, 'get').mockImplementation((id) => {
      const session = get(id);
      return session && caller.kind === 'mcp' && id === caller.sessionId ? { ...session, folderId: m.theirs } : session;
    });
    return { swarmId, agents: [] };
  });
  expect(await m.call('swarm_results', { swarmId, patch: true }, caller)).toMatchObject({ ok: false, error: { code: 'not_found' } });
});
