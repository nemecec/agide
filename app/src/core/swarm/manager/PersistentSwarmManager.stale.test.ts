import { mkdtempSync, mkdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { InMemoryAgentRuntime } from '../runtime/InMemoryAgentRuntime';
import { InMemorySwarmFolders } from './InMemorySwarmManager';
import { PersistentSwarmManager, type PersistentSwarmManagerDeps } from './PersistentSwarmManager';
import { RuntimeError } from '../runtime/types';
import { openStore } from '../../store/Store';
import { SwarmStore } from './SwarmStore';
import { ManualClock } from './timers';
vi.mock('../../isolation/hostTools', () => ({ systemExecFileSync: () => { throw new Error('process forbidden'); } }));
vi.mock('../../isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('signal forbidden'); }, signalProcessGroup: () => { throw new Error('signal forbidden'); } }));
const UI = { kind: 'ui' } as const;
const caller = { kind: 'session', sessionId: 'caller', folderId: 'mine', permissionMode: 'auto', depth: 0 } as const;
const gate = () => { let open!: () => void; const wait = new Promise<void>(r => { open = r; }); return { wait, open }; };
const definition = (prompt = '/sleep 10000\n/text complete') => ({ version: 1, goal: 'Task', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt, workspace: 'scratch' }] });
function rig(overrides: Partial<PersistentSwarmManagerDeps> = {}) {
  const runtime = new InMemoryAgentRuntime(), folders = new InMemorySwarmFolders(), clock = new ManualClock(), db = openStore(':memory:');
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  const store = new SwarmStore(db), create = folders.create.bind(folders);
  folders.create = (title, parent, titleSource) => { const id = create(title, parent, titleSource); db.prepare('INSERT INTO tree_nodes (id) VALUES (?)').run(id); return id; };
  folders.add('mine'); folders.add('sub', 'mine'); folders.add('other');
  const inbox = new InMemoryInboxService(new InMemoryTreeService());
  const workspaces = { hasChanges: async () => true, patchPath: (id: string, name: string) => `/patches/${id}/${name}.patch`, prepare: async (_request: { name: string }): Promise<{ cwd: string; branch?: string; conflicts: [] }> => ({ cwd: '/tmp', conflicts: [] }), collect: vi.fn(async () => ({ commits: [], numstat: [], patch: '', patchFile: '', notCollected: [] })), resolveRepository: vi.fn(async () => ({ root: '/repo', commit: 'abc' })), removeReadonly: vi.fn(async (_repo: string, _cwd: string) => {}), removeScratchAndInputs: vi.fn(async () => {}), removeWorktree: vi.fn(async () => ({ removed: false })) };
  const build = () => new PersistentSwarmManager({ runtime, folders, inbox, workspaces, store,
    knownRepositories: () => ['/repo'], cap: () => 4, timers: clock, now: clock.now, retryDelayMs: false,
    processes: { alive: () => false, commandLine: () => undefined, terminate: () => { throw new Error('process forbidden'); } },
    ...overrides,
  } as unknown as PersistentSwarmManagerDeps);
  const manager = build();
  onTestFinished(async () => { await manager.shutdown(); await runtime.dispose(); inbox.dispose(); db.close(); });
  return { manager, build, runtime, folders, clock, workspaces, store };
}
it('registers parallel starts within the caller limit', async () => {
  const r = rig();
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => r.manager.start({ definition: definition() }, caller)));
  expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(2);
});
it('rechecks the parent after repository validation', async () => {
  const r = rig(), held = gate(), reached = gate();
  r.workspaces.resolveRepository.mockImplementation(async () => { reached.open(); await held.wait; return { root: '/repo', commit: 'abc' }; });
  const start = r.manager.start({ definition: { ...definition(), repository: { path: '/repo' } }, parentFolderId: 'sub' }, caller);
  await reached.wait; r.folders.add('sub', 'other'); held.open();
  await expect(start).rejects.toMatchObject({ code: 'out_of_scope' });
  expect(r.manager.list({}, UI)).toHaveLength(0);
});
it('interrupts a launch paused before its process exists and expires its keep timer', async () => {
  const r = rig(), held = gate(), reached = gate();
  const launch = r.runtime.launch.bind(r.runtime);
  vi.spyOn(r.runtime, 'launch').mockImplementation(async spec => { reached.open(); await held.wait; await launch(spec); });
  const interrupt = vi.spyOn(r.runtime, 'interrupt');
  const start = r.manager.start({ definition: definition() }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); held.open(); await start;
  const agent = r.manager.status(id, UI).agents[0]!;
  expect(interrupt).toHaveBeenCalledWith(agent.sessionId);
  expect(agent.state).toBe('interrupted');
  expect(r.runtime.isLive(agent.sessionId!)).toBe(true);
  r.clock.advance(301000);
  await vi.waitFor(() => expect(r.runtime.isLive(agent.sessionId!)).toBe(false));
});
it('refuses individual and group sends during removal', async () => {
  const r = rig(), held = gate(), reached = gate();
  const { swarmId } = await r.manager.start({ definition: definition('/text complete') }, caller);
  await vi.waitFor(() => expect(r.manager.status(swarmId, UI).state).toBe('done'));
  r.workspaces.removeScratchAndInputs.mockImplementation(async () => { reached.open(); await held.wait; });
  const removing = r.manager.remove(swarmId, {}, UI); await reached.wait;
  await expect(r.manager.send(swarmId, { agent: 'a', message: 'Continue' }, caller)).rejects.toThrow('being removed');
  await expect(r.manager.send(swarmId, {}, UI)).rejects.toThrow('being removed');
  await expect(r.manager.remove(swarmId, {}, UI)).rejects.toThrow('being removed');
  held.open(); await expect(removing).resolves.toMatchObject({ removed: true });
  expect(r.runtime.launches).toHaveLength(1);
});
it.each(['kept', 'error'] as const)('clears the removal mark after cleanup is %s', async outcome => {
  const r = rig();
  const { swarmId } = await r.manager.start({ definition: definition('/text complete') }, caller);
  await vi.waitFor(() => expect(r.manager.status(swarmId, UI).state).toBe('done'));
  const internals = r.manager as unknown as { swarms: Map<string, import('./entries').SwarmEntry> };
  const swarm = internals.swarms.get(swarmId)!;
  Object.assign(swarm, { repoRoot: '/repo' });
  Object.assign(swarm.agents[0]!.spec, { workspace: 'worktree' });
  if (outcome === 'error') r.workspaces.removeWorktree.mockRejectedValueOnce(new Error('cleanup failed'));
  const removed = r.manager.remove(swarmId, {}, UI);
  if (outcome === 'error') await expect(removed).rejects.toThrow('cleanup failed');
  else await expect(removed).resolves.toMatchObject({ removed: false });
  await expect(r.manager.send(swarmId, { agent: 'a', message: '/sleep 10000' }, caller)).resolves.toBeUndefined();
});
it('refuses a start if shutdown finishes during validation', async () => {
  const r = rig(), held = gate(), reached = gate();
  r.workspaces.resolveRepository.mockImplementation(async () => { reached.open(); await held.wait; return { root: '/repo', commit: 'abc' }; });
  const start = r.manager.start({ definition: { ...definition(), repository: { path: '/repo' } } }, caller);
  await reached.wait; await r.manager.shutdown(); held.open();
  await expect(start).rejects.toThrow('closing');
  expect(r.manager.list({}, UI)).toHaveLength(0);
});

it.each(['mode', 'folder', 'closed', 'abort'] as const)('reads the caller again at registration: %s', async change => {
  const r = rig(), held = gate(), reached = gate(), controller = new AbortController();
  let current = { ...caller } as import('../types').SwarmCaller;
  let closed = false;
  r.workspaces.resolveRepository.mockImplementation(async () => { reached.open(); await held.wait; return { root: '/repo', commit: 'abc' }; });
  const start = r.manager.start({ definition: { ...definition(), permissionMode: 'auto', repository: { path: '/repo' } }, parentFolderId: 'sub' }, caller, {
    signal: controller.signal, callerNow: () => { if (closed) throw new Error('caller closed'); return current; },
  });
  await reached.wait;
  if (change === 'mode') current = { ...caller, permissionMode: 'plan' };
  if (change === 'folder') current = { ...caller, folderId: 'other' };
  if (change === 'closed') closed = true;
  if (change === 'abort') controller.abort();
  held.open();
  if (change === 'mode') {
    const result = await start;
    expect(r.manager.status(result.swarmId, UI).agents[0]!.permissionMode).toBe('plan');
  } else {
    await expect(start).rejects.toThrow();
    expect(r.manager.list({}, UI)).toHaveLength(0);
  }
});
it('a late interrupt failure stops the process without blocking other launches', async () => {
  const r = rig(), held = gate(), reached = gate(), interrupted = gate(), failed = gate();
  const launch = r.runtime.launch.bind(r.runtime);
  vi.spyOn(r.runtime, 'launch').mockImplementationOnce(async spec => { reached.open(); await held.wait; await launch(spec); });
  vi.spyOn(r.runtime, 'interrupt').mockImplementationOnce(async () => { interrupted.open(); await failed.wait; throw new Error('no response'); });
  const stop = vi.spyOn(r.runtime, 'stop');
  const start = r.manager.start({ definition: definition() }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); held.open(); await interrupted.wait;
  let scheduled = false;
  const next = start.then(() => r.manager.start({ definition: definition() }, UI)).then(() => { scheduled = true; });
  for (let round = 0; round < 100 && !scheduled; round += 1) await Promise.resolve();
  failed.open();
  expect(scheduled).toBe(true);
  await next;
  await vi.waitFor(() => {
    expect(stop).toHaveBeenCalled();
    expect(r.runtime.isLive(r.manager.status(id, UI).agents[0]!.sessionId!)).toBe(false);
  });
});
it.each([false, true])('starts fresh after preparation was interrupted, resume before completion: %s', async early => {
  const r = rig(), held = gate(), reached = gate();
  vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
  const send = vi.spyOn(r.runtime, 'send');
  const start = r.manager.start({ definition: definition() }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI);
  const resume = early ? r.manager.send(id, { message: 'use the other file' }, UI) : undefined;
  held.open(); await start;
  if (resume) await resume;
  else {
    expect(r.manager.status(id, UI).agents[0]!.sessionId).toBeUndefined();
    await r.manager.send(id, { message: 'use the other file' }, UI);
  }
  expect(r.runtime.launches).toHaveLength(1);
  expect(r.runtime.launches[0]!.firstMessage).toContain('/sleep 10000');
  expect(send).toHaveBeenCalledWith(expect.any(String), 'use the other file', { now: false });
});
it('waits for workspace preparation before removing a stopped swarm', async () => {
  const r = rig(), held = gate(), reached = gate();
  vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
  const start = r.manager.start({ definition: { ...definition(), repository: { path: '/repo' }, agents: [{ name: 'a', prompt: 'task', workspace: 'worktree' }] } }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.stop(id, {}, UI);
  const remove = r.manager.remove(id, {}, UI);
  expect(r.workspaces.removeScratchAndInputs).not.toHaveBeenCalled();
  held.open(); await start; await remove;
  expect(r.workspaces.removeWorktree).toHaveBeenCalledOnce();
});
it('does not interrupt a process that exited before launch returned', async () => {
  const r = rig(), held = gate(), reached = gate();
  vi.spyOn(r.runtime, 'launch').mockImplementationOnce(async () => { reached.open(); await held.wait; });
  const interrupt = vi.spyOn(r.runtime, 'interrupt');
  const start = r.manager.start({ definition: definition() }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); held.open(); await start;
  expect(interrupt).not.toHaveBeenCalled();
});
it('clears an unused session and reservation when paused preparation fails', async () => {
  const r = rig(), held = gate(), reached = gate();
  vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; throw new Error('preparation failed'); });
  const start = r.manager.start({ definition: definition() }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); held.open(); await start;
  const status = r.manager.status(id, UI);
  expect(status.agents[0]!.sessionId).toBeUndefined();
  expect(status.agents[0]!.spend.reservedUsd).toBe(0);
  await r.manager.send(id, { message: 'try again' }, UI);
  expect(r.runtime.launches).toHaveLength(1);
});

it.each(['pause', 'permission'] as const)('keeps the resume message until accepted across %s', async boundary => {
  const r = rig(), prepared = gate(), preparing = gate(), launched = gate(), launching = gate();
  vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { preparing.open(); await prepared.wait; return { cwd: '/tmp', conflicts: [] }; });
  const launch = r.runtime.launch.bind(r.runtime);
  vi.spyOn(r.runtime, 'launch').mockImplementationOnce(async spec => { launching.open(); await launched.wait; await launch(spec); });
  const send = vi.spyOn(r.runtime, 'send');
  const start = r.manager.start({ definition: definition(boundary === 'permission' ? '/tool Read {}\n/sleep 10000' : undefined) }, UI);
  await preparing.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); prepared.open(); await start;
  const resume = r.manager.send(id, { message: 'use the other file' }, UI);
  await launching.wait;
  if (boundary === 'pause') await r.manager.interrupt(id, {}, UI);
  launched.open(); await resume;
  const agent = (r.manager as unknown as { swarms: Map<string, import('./entries').SwarmEntry> }).swarms.get(id)!.agents[0]!;
  if (boundary === 'permission') {
    expect(agent.state).toBe('waiting');
    expect(send).toHaveBeenCalledWith(agent.sessionId, 'use the other file', { now: false });
    expect(agent.resumeWith).toBeUndefined();
  } else {
    expect(agent.resumeWith).toBe('use the other file');
    await r.manager.send(id, { message: '/sleep 10000' }, UI);
    expect(send).toHaveBeenLastCalledWith(agent.sessionId, 'use the other file\n\n/sleep 10000', { now: false });
    expect(agent.resumeWith).toBeUndefined();
  }
});
it('reuses the path and branch prepared before a pause', async () => {
  const r = rig(), held = gate(), reached = gate();
  const prepare = vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', branch: 'prepared-branch', conflicts: [] }; });
  const start = r.manager.start({ definition: { ...definition(), repository: { path: '/repo' }, agents: [{ name: 'a', prompt: '/sleep 10000', workspace: 'worktree' }] } }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); held.open(); await start;
  await r.manager.send(id, { message: '/sleep 10000' }, UI);
  expect(prepare).toHaveBeenCalledOnce();
  expect(r.runtime.launches[0]!.cwd).toBe('/tmp');
  expect(r.manager.status(id, UI).agents[0]!.branch).toBe('prepared-branch');
});
it('finalizes late readonly preparation and awaits cleanup before removal', async () => {
  const r = rig(), held = gate(), reached = gate(), cleaning = gate(), cleaned = gate();
  vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
  r.workspaces.removeReadonly.mockImplementation(async () => { cleaning.open(); await cleaned.wait; });
  const start = r.manager.start({ definition: { ...definition(), repository: { path: '/repo' }, agents: [{ name: 'a', prompt: 'task', workspace: 'readonly' }] } }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.stop(id, {}, UI);
  let removed = false;
  const remove = r.manager.remove(id, {}, UI).then(value => { removed = true; return value; });
  held.open(); await start; await cleaning.wait;
  try {
    expect(removed).toBe(false);
    expect(r.workspaces.removeScratchAndInputs).not.toHaveBeenCalled();
    expect(r.workspaces.removeReadonly, 'the removal of the swarm waits for the clean-up').toHaveBeenCalledExactlyOnceWith('/repo', '/tmp', 'abc');
  } finally { cleaned.open(); }
  await expect(remove).resolves.toMatchObject({ removed: true });
});

type Rig = ReturnType<typeof rig>;
const RETRY = 'Your last turn ended on an error. Continue the task.';
const FIRST = '/sleep 10000', SECOND = '/sleep 20000', THIRD = '/sleep 30000';
const both = (...texts: string[]) => texts.join('\n\n');
/** Runs everything that waits on settled promises; no time passes. */
const settled = async () => { for (let round = 0; round < 300; round += 1) await Promise.resolve(); };
const agentOf = (r: Rig, name = 'a') => r.manager.status(r.manager.list({}, UI)[0]!.id, UI).agents.find(agent => agent.name === name)!;
const rowOf = (r: Rig, name = 'a') => r.store.agents(r.manager.list({}, UI)[0]!.id).find(row => row.name === name)!;
/** What the processes got, in order: the first message of a start and every message sent to a live process. */
function deliveries(r: Rig): string[] {
  const log: string[] = [], send = r.runtime.send.bind(r.runtime);
  r.runtime.subscribe(event => { if (event.type === 'started') log.push(`start ${r.runtime.launches.at(-1)!.firstMessage}`); });
  vi.spyOn(r.runtime, 'send').mockImplementation((id, text, options) => { send(id, text, options); log.push(`${options?.now === true ? 'now' : 'send'} ${text}`); });
  return log;
}
/** Holds the next launch or resume before its process exists, or after the process has its first message. */
function holdStart(r: Rig, how: 'launch' | 'resume', at: 'before' | 'after') {
  const held = gate(), reached = gate(), start = r.runtime[how].bind(r.runtime);
  vi.spyOn(r.runtime, how).mockImplementationOnce(async spec => {
    if (at === 'after') await start(spec);
    reached.open(); await held.wait;
    if (at === 'before') await start(spec);
  });
  return { reached: reached.wait, release: held.open };
}
/** A swarm of one agent that is interrupted and whose process has ended, so a message resumes it. */
async function resumable(r: Rig): Promise<string> {
  const { swarmId } = await r.manager.start({ definition: definition() }, UI);
  await r.manager.interrupt(swarmId, { agent: 'a' }, UI);
  await r.runtime.stop(agentOf(r).sessionId!);
  return swarmId;
}
const MOMENTS = ['before', 'after'] as const;

describe('a message that arrives while a process starts', () => {
  it.each(MOMENTS)('follows the message of a resume once, %s the process exists', async at => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', at);
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    expect(rowOf(r).resume_message, 'the row keeps the message of the start').toBe(FIRST);
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    await settled();
    expect(rowOf(r).resume_message, 'the row keeps both messages, in order').toBe(both(FIRST, SECOND));
    hold.release(); await Promise.all([first, second]);
    expect(log, 'the process gets each message once').toEqual([`start ${FIRST}`, `send ${SECOND}`]);
    expect(r.runtime.launches, 'one process follows the first one').toHaveLength(2);
    expect(agentOf(r).state).toBe('running');
    expect(rowOf(r).resume_message, 'nothing waits').toBeNull();
  });
  it('is gone from the row as soon as the runtime has the message', async () => {
    const r = rig(), id = await resumable(r);
    await r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    expect(rowOf(r).resume_message, 'after the start').toBeNull();
    await r.manager.interrupt(id, { agent: 'a' }, UI);
    const live = (r.manager as unknown as { swarms: Map<string, import('./entries').SwarmEntry> }).swarms.get(id)!.agents[0]!;
    live.resumeWith = SECOND;
    await r.manager.send(id, { agent: 'a', message: THIRD }, UI);
    expect(rowOf(r).resume_message, 'after the message to the live process').toBeNull();
  });
  it.each(MOMENTS)('follows the prompt of a fresh start once, %s the process exists', async at => {
    const r = rig(), log = deliveries(r), hold = holdStart(r, 'launch', at);
    const start = r.manager.start({ definition: definition() }, UI);
    await hold.reached;
    const sending = r.manager.send(r.manager.list({}, UI)[0]!.id, { agent: 'a', message: SECOND }, UI);
    hold.release(); await Promise.all([start, sending]);
    expect(log.map(line => line.split('\n')[0]), 'the prompt, then the message').toEqual([`start ${FIRST}`, `send ${SECOND}`]);
    expect(r.runtime.launches).toHaveLength(1);
  });
  it('ends the first turn when it is marked now', async () => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', 'before');
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    const second = r.manager.send(id, { agent: 'a', message: SECOND, now: true }, UI);
    hold.release(); await Promise.all([first, second]);
    expect(log).toEqual([`start ${FIRST}`, `now ${SECOND}`]);
  });
  it.each(MOMENTS)('continues an agent that was paused during the same start, %s the process exists', async at => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', at);
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached; await r.manager.interrupt(id, {}, UI);
    const second = r.manager.send(id, { message: SECOND }, UI);
    hold.release(); await Promise.all([first, second]);
    expect(log).toEqual([`start ${FIRST}`, `send ${SECOND}`]);
    expect(agentOf(r).state).toBe('running');
  });
  it.each(MOMENTS)('is not repeated by the message after a pause, %s the process exists', async at => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', at);
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached; await r.manager.interrupt(id, { agent: 'a' }, UI);
    hold.release(); await first; await settled();
    expect(agentOf(r).state).toBe('interrupted');
    await r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    expect(log).toEqual([`start ${FIRST}`, `send ${SECOND}`]);
  });
  it('waits for the next message when the process of a paused agent exits', async () => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', 'before');
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    await settled(); await r.manager.interrupt(id, { agent: 'a' }, UI);
    hold.release(); await Promise.all([first, second]); await settled();
    await r.runtime.stop(agentOf(r).sessionId!); await settled();
    expect(agentOf(r).state, 'the pause holds').toBe('interrupted');
    await r.manager.send(id, { agent: 'a', message: THIRD }, UI);
    expect(log).toEqual([`start ${FIRST}`, `start ${both(SECOND, THIRD)}`]);
  });
  it('waits behind the message of a start that a pause ended before the process', async () => {
    const r = rig(), id = await resumable(r), log = deliveries(r), held = gate(), reached = gate();
    const live = (r.manager as unknown as { swarms: Map<string, import('./entries').SwarmEntry> }).swarms.get(id)!.agents[0]!;
    live.cwd = '/no/such/directory';
    vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await reached.wait;
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    await settled(); await r.manager.interrupt(id, {}, UI);
    held.open(); await Promise.all([first, second]);
    expect(log, 'no process started').toEqual([]);
    expect(agentOf(r).spend.reservedUsd, 'the reservation is free').toBe(0);
    await r.manager.send(id, { message: THIRD }, UI);
    expect(log).toEqual([`start ${both(FIRST, SECOND, THIRD)}`]);
  });
  it.each([false, 30_000] as const)('stays with the message of a start that failed, retry delay %s', async retryDelayMs => {
    const r = rig({ retryDelayMs }), id = await resumable(r), log = deliveries(r), held = gate(), reached = gate();
    vi.spyOn(r.runtime, 'resume').mockImplementationOnce(async () => { reached.open(); await held.wait; throw new RuntimeError('spawn', 'cannot start'); });
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await reached.wait;
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    held.open(); await Promise.all([first, second]);
    if (retryDelayMs === false) {
      expect(agentOf(r)).toMatchObject({ state: 'failed', reason: 'spawn' });
      await r.manager.send(id, { agent: 'a', message: THIRD }, UI);
      expect(log).toEqual([`start ${both(FIRST, SECOND, THIRD)}`]);
    } else {
      expect(agentOf(r).state, 'the retry waits').toBe('queued');
      r.clock.advance(30_000); await settled();
      expect(log, 'the retry carries the messages instead of its own text').toEqual([`start ${both(FIRST, SECOND)}`]);
    }
  });
  it.each(['starts', 'fails'] as const)('follows the text of a retry that %s', async outcome => {
    const r = rig({ retryDelayMs: 30_000 }), log = deliveries(r), held = gate(), reached = gate(), resume = r.runtime.resume.bind(r.runtime);
    const { swarmId } = await r.manager.start({ definition: definition('/fail api_error') }, UI);
    await settled();
    vi.spyOn(r.runtime, 'resume').mockImplementationOnce(async spec => { reached.open(); await held.wait; if (outcome === 'fails') throw new RuntimeError('spawn', 'cannot start'); await resume(spec); });
    r.clock.advance(30_000); await reached.wait;
    const sending = r.manager.send(swarmId, { agent: 'a', message: SECOND }, UI);
    held.open(); await sending;
    if (outcome === 'starts') expect(log.slice(1)).toEqual([`start ${RETRY}`, `send ${SECOND}`]);
    else {
      expect(agentOf(r).state).toBe('failed');
      await r.manager.send(swarmId, { agent: 'a', message: THIRD }, UI);
      expect(log.slice(1), 'the text of the app gives way to the messages').toEqual([`start ${both(SECOND, THIRD)}`]);
    }
  });
  it('starts the next process when the first has closed its input', async () => {
    const r = rig(), log = deliveries(r), hold = holdStart(r, 'launch', 'after');
    r.runtime.holdExits = true;
    const start = r.manager.start({ definition: definition('/text complete') }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id, sessionId = agentOf(r).sessionId!;
    expect(r.runtime.heldExits(), 'the process has ended its only turn and closed its input').toEqual([sessionId]);
    const sending = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    hold.release(); await Promise.all([start, sending]);
    expect(agentOf(r).state, 'the agent waits for the exit').toBe('queued');
    r.runtime.holdExits = false; r.runtime.finishExit(sessionId); await settled();
    expect(log.slice(1)).toEqual([`start ${SECOND}`]);
    expect(agentOf(r).state).toBe('running');
  });
  it.each(['a result', 'an exit'] as const)('goes on after %s of the first turn that comes before the start returns', async end => {
    const r = rig(), log = deliveries(r), hold = holdStart(r, 'launch', 'after');
    const start = r.manager.start({ definition: definition(`/tool Read {}\n${end === 'an exit' ? '/exit 3' : '/text complete'}`) }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    const sending = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    r.manager.answerApproval(id, 'a', agentOf(r).openApprovals[0]!.requestId, 'allow'); await settled();
    hold.release(); await Promise.all([start, sending]); await settled();
    expect(log.slice(1)).toEqual([end === 'an exit' ? `start ${SECOND}` : `send ${SECOND}`]);
    expect(agentOf(r).state).toBe('running');
  });
  it('keeps a message away from a process that is ending for its mode', async () => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', 'before'), stopping = gate(), stop = r.runtime.stop.bind(r.runtime);
    r.runtime.reportMode = () => 'bypassPermissions';
    vi.spyOn(r.runtime, 'stop').mockImplementationOnce(async session => { await stopping.wait; await stop(session); });
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    hold.release(); await Promise.all([first, second]);
    expect(log).toEqual([`start ${FIRST}`]);
    stopping.open(); await settled();
    expect(agentOf(r)).toMatchObject({ state: 'failed', reason: 'mode-mismatch' });
    expect(rowOf(r).resume_message, 'the message waits for the next start').toBe(SECOND);
  });
});

describe('the end of the app while a process starts', () => {
  it('keeps the message when it comes before the process', async () => {
    const r = rig(), id = await resumable(r), log = deliveries(r), held = gate(), reached = gate();
    const live = (r.manager as unknown as { swarms: Map<string, import('./entries').SwarmEntry> }).swarms.get(id)!.agents[0]!;
    live.cwd = '/no/such/directory';
    vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
    const sending = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await reached.wait; await r.manager.shutdown();
    held.open(); await sending;
    expect(log, 'no process starts').toEqual([]);
    expect(rowOf(r)).toMatchObject({ state: 'interrupted', interrupted_by: 'quit', resume_message: FIRST });
  });
  it('keeps the later message only when the process has the first one', async () => {
    const r = rig(), id = await resumable(r), hold = holdStart(r, 'resume', 'after');
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    await settled(); await r.manager.shutdown();
    hold.release(); await Promise.all([first, second]);
    expect(rowOf(r)).toMatchObject({ state: 'interrupted', interrupted_by: 'quit', resume_message: SECOND });
  });
});

describe('a stop while a process starts', () => {
  it.each(MOMENTS)('drops the message of the start, and a later message starts the next process once, %s the process exists', async at => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', at);
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    const stopped = r.manager.stop(id, { agent: 'a' }, UI); await settled();
    expect(agentOf(r)).toMatchObject({ state: 'stopped', reason: 'user' });
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    hold.release(); await Promise.all([first, second, stopped]); await settled();
    expect(log).toEqual([`start ${FIRST}`, `start ${SECOND}`]);
    expect(agentOf(r).state).toBe('running');
  });
  it('sends no message to the late process that is being ended', async () => {
    const r = rig(), id = await resumable(r), log = deliveries(r), hold = holdStart(r, 'resume', 'before'), stopping = gate(), reached = gate(), stop = r.runtime.stop.bind(r.runtime);
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await hold.reached;
    const stopped = r.manager.stop(id, { agent: 'a' }, UI); await settled();
    vi.spyOn(r.runtime, 'stop').mockImplementationOnce(async session => { reached.open(); await stopping.wait; await stop(session); });
    hold.release(); await reached.wait;
    const second = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    await settled();
    expect(log, 'the message waits for the exit').toEqual([`start ${FIRST}`]);
    stopping.open(); await Promise.all([first, second, stopped]); await settled();
    expect(log).toEqual([`start ${FIRST}`, `start ${SECOND}`]);
  });
  it.each([false, true])('ends the agent as stopped when the process dies before it reports anything, paused before: %s', async paused => {
    const r = rig({ retryDelayMs: 30_000 }), id = await resumable(r), log = deliveries(r), died = gate(), reached = gate();
    vi.spyOn(r.runtime, 'resume').mockImplementationOnce(async () => { reached.open(); await died.wait; throw new RuntimeError('spawn', 'claude exited'); });
    const first = r.manager.send(id, { agent: 'a', message: FIRST }, UI);
    await reached.wait;
    if (paused) await r.manager.interrupt(id, { agent: 'a' }, UI);
    vi.spyOn(r.runtime, 'isLive').mockReturnValueOnce(true);
    const stopped = r.manager.stop(id, { agent: 'a' }, UI);
    await expect(r.manager.send(id, { agent: 'a', message: SECOND }, UI), 'the process has died and its start has not returned').rejects.toMatchObject({ code: 'refused' });
    died.open(); await Promise.all([first, stopped]);
    expect(agentOf(r)).toMatchObject({ state: 'stopped', reason: 'user' });
    expect(rowOf(r).resume_message, 'the stop drops the message').toBeNull();
    r.clock.advance(30_000); await settled();
    expect(log, 'no retry starts').toEqual([]);
  });
});

it('starts an agent afresh after a restart when a pause came before its first process', async () => {
  const r = rig(), held = gate(), reached = gate(), log = deliveries(r);
  vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
  const start = r.manager.start({ definition: definition() }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  await r.manager.interrupt(id, {}, UI); held.open(); await start;
  expect(agentOf(r)).toMatchObject({ state: 'interrupted', interruptedBy: 'pause' });
  await r.manager.shutdown();
  const again = r.build();
  onTestFinished(() => again.shutdown());
  await again.send(id, {}, UI);
  expect(log.map(line => line.split('\n')[0]), 'the prompt of the agent').toEqual([`start ${FIRST}`]);
});
it('goes on with a text of the app after a restart when a pause ended the turn of its process', async () => {
  const r = rig(), log = deliveries(r);
  const { swarmId } = await r.manager.start({ definition: definition() }, UI);
  await r.manager.interrupt(swarmId, {}, UI);
  await r.manager.shutdown();
  const again = r.build();
  onTestFinished(() => again.shutdown());
  await again.send(swarmId, {}, UI);
  expect(log.at(-1), 'the resumed process reads that it goes on').toBe('start Continue where you stopped.');
});
it('keeps the retry of an agent that never started when it refuses a message', async () => {
  const r = rig({ retryDelayMs: 30_000 });
  vi.spyOn(r.runtime, 'launch').mockRejectedValueOnce(new RuntimeError('spawn', 'cannot start'));
  const { swarmId } = await r.manager.start({ definition: definition() }, UI);
  await expect(r.manager.send(swarmId, { agent: 'a', message: SECOND }, UI)).rejects.toMatchObject({ code: 'invalid_input' });
  r.clock.advance(30_000); await settled();
  expect(r.runtime.launches).toHaveLength(1);
});

describe('a group resume without a message', () => {
  const CONTINUE = 'Continue where you stopped.';
  const firstLines = (log: string[]) => log.map(line => line.split('\n')[0]);
  function holdPreparation(r: Rig) {
    const held = gate(), reached = gate();
    vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
    return { reached: reached.wait, release: held.open };
  }
  it.each(['during', 'after'] as const)('gives the prompt alone to an agent that was paused during its preparation, resumed %s it', async moment => {
    const r = rig(), log = deliveries(r), hold = holdPreparation(r);
    const start = r.manager.start({ definition: definition() }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    await r.manager.interrupt(id, {}, UI);
    if (moment === 'after') { hold.release(); await start; }
    const resume = r.manager.send(id, {}, UI);
    hold.release(); await Promise.all([start, resume]); await settled();
    expect(firstLines(log)).toEqual([`start ${FIRST}`]);
    expect(agentOf(r).state).toBe('running');
  });
  it.each(['before', 'after'] as const)('gives the text of the app to an agent that was paused during its start only when the pause ended a turn, paused %s the process exists', async at => {
    const r = rig(), log = deliveries(r), launch = r.runtime.launch.bind(r.runtime), created = gate(), returned = gate(), launching = gate(), live = gate();
    vi.spyOn(r.runtime, 'launch').mockImplementationOnce(async spec => { launching.open(); await created.wait; await launch(spec); live.open(); await returned.wait; });
    const start = r.manager.start({ definition: definition() }, UI);
    await launching.wait;
    const id = r.manager.list({}, UI)[0]!.id;
    if (at === 'before') await r.manager.interrupt(id, {}, UI);
    created.open(); await live.wait;
    if (at === 'after') await r.manager.interrupt(id, {}, UI);
    const resume = r.manager.send(id, {}, UI);
    returned.open(); await Promise.all([start, resume]);
    expect(firstLines(log)).toEqual(at === 'before' ? [`start ${FIRST}`] : [`start ${FIRST}`, `send ${CONTINUE}`]);
    expect(agentOf(r).state, 'the prompt runs, or the text of the app is answered').toBe(at === 'before' ? 'running' : 'done');
  });
  it.each(['before', 'after'] as const)('adds the text of the app to a text that waits when the start ends paused, paused %s the process exists', async at => {
    const r = rig(), launch = r.runtime.launch.bind(r.runtime), created = gate(), returned = gate(), launching = gate(), live = gate();
    vi.spyOn(r.runtime, 'launch').mockImplementationOnce(async spec => { launching.open(); await created.wait; await launch(spec); live.open(); await returned.wait; });
    const sent = vi.spyOn(r.runtime, 'send');
    const start = r.manager.start({ definition: definition() }, UI);
    await launching.wait;
    const id = r.manager.list({}, UI)[0]!.id;
    const sending = r.manager.send(id, { agent: 'a', message: SECOND }, UI); await settled();
    if (at === 'before') await r.manager.interrupt(id, {}, UI);
    created.open(); await live.wait;
    if (at === 'after') await r.manager.interrupt(id, {}, UI);
    returned.open(); await Promise.all([start, sending]); await settled();
    await r.manager.send(id, {}, UI);
    expect(sent.mock.calls.map(call => call[1]), 'the message of the user, then the text that goes on with the turn').toEqual([`${SECOND}\n\n${CONTINUE}`]);
  });
  it('gives the text that waits to an agent that was paused during its preparation', async () => {
    const r = rig(), log = deliveries(r), hold = holdPreparation(r);
    const start = r.manager.start({ definition: definition() }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    const sending = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    await settled(); await r.manager.interrupt(id, {}, UI);
    hold.release(); await Promise.all([start, sending]);
    await r.manager.send(id, {}, UI);
    expect(firstLines(log), 'the prompt, then the message of the user').toEqual([`start ${FIRST}`, `send ${SECOND}`]);
  });
  it.each([true, false])('gives the text of the app to an agent whose turn ended by the pause, process live: %s', async live => {
    const r = rig(), log = deliveries(r);
    const { swarmId } = await r.manager.start({ definition: definition() }, UI);
    await r.manager.interrupt(swarmId, {}, UI);
    if (!live) await r.runtime.stop(agentOf(r).sessionId!);
    await r.manager.send(swarmId, {}, UI);
    expect(log.slice(1)).toEqual([`${live ? 'send' : 'start'} ${CONTINUE}`]);
  });
});

describe('a dependent that has not started', () => {
  const chain = (workspace: 'readonly' | 'worktree') => ({ ...definition(), repository: { path: '/repo' }, agents: [{ name: 'a', prompt: '/text first', workspace: 'worktree' }, { name: 'b', prompt: FIRST, workspace, dependsOn: ['a'] }] });
  /** Every preparation makes a directory of its own, as the real workspaces do. */
  function directories(r: Rig) {
    const base = mkdtempSync(join(tmpdir(), 'swarm-stale-')), made: string[] = [], held = gate(), reached = gate();
    const remove = (cwd: string) => { try { rmdirSync(cwd); } catch { /* already gone */ } };
    let hold = '';
    vi.spyOn(r.workspaces, 'prepare').mockImplementation(async ({ name }) => {
      if (name === hold) { hold = ''; reached.open(); await held.wait; }
      const cwd = join(base, `${name}-${made.length}`); mkdirSync(cwd); made.push(cwd); return { cwd, conflicts: [] };
    });
    r.workspaces.removeReadonly.mockImplementation(async (_repo, cwd) => remove(cwd));
    onTestFinished(() => { for (const cwd of [...made, base]) remove(cwd); });
    return { made: (name: string) => made.filter(cwd => cwd.startsWith(join(base, `${name}-`))), remove, reached: reached.wait, release: held.open, holdPreparation: (name: string) => { hold = name; } };
  }
  /** `b` is paused during its preparation and has a workspace and no session. */
  async function pausedDependent(r: Rig, workspace: 'readonly' | 'worktree') {
    const dirs = directories(r); dirs.holdPreparation('b');
    const start = r.manager.start({ definition: chain(workspace) }, UI);
    await dirs.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    await r.manager.interrupt(id, {}, UI); dirs.release(); await start; await settled();
    expect(agentOf(r, 'b').sessionId).toBeUndefined();
    return { id, dirs };
  }
  const startsOf = (r: Rig, name: string) => r.runtime.launches.filter(spec => spec.title === name);

  it.each([undefined, SECOND])('waits behind a dependency that runs again, resumed with the message %s', async message => {
    const r = rig(), { id } = await pausedDependent(r, 'readonly');
    await r.manager.send(id, { agent: 'a', message: '/tool Read {}\n/text second' }, UI);
    await r.manager.send(id, { ...(message === undefined ? {} : { message }) }, UI); await settled();
    expect(agentOf(r, 'b')).toMatchObject({ state: 'queued', queuedFor: 'dependencies' });
    r.manager.answerApproval(id, 'a', agentOf(r, 'a').openApprovals[0]!.requestId, 'allow'); await settled();
    expect(startsOf(r, 'b')).toHaveLength(1);
    expect(agentOf(r, 'b').state).toBe('running');
  });
  /** `b` prepares its workspace, and `a` got a message that it has not taken yet. */
  async function correctedDuringPreparation(r: Rig, paused: boolean) {
    const dirs = directories(r); dirs.holdPreparation('b');
    const start = r.manager.start({ definition: chain('readonly') }, UI);
    await dirs.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    if (paused) await r.manager.interrupt(id, {}, UI);
    // Each call ends once the launch that prepares `b` is over.
    const calls = [start, r.manager.send(id, { agent: 'a', message: '/tool Read {}\n/text second' }, UI)];
    await settled();
    if (paused) calls.push(r.manager.send(id, {}, UI));
    await settled();
    return { id, dirs, go: async () => { dirs.release(); await Promise.all(calls); await settled(); } };
  }
  it.each([true, false])('waits for a dependency that goes on during its preparation, swarm paused and resumed: %s', async paused => {
    const r = rig(), { id, dirs, go } = await correctedDuringPreparation(r, paused);
    await go();
    expect(startsOf(r, 'b')).toHaveLength(0);
    expect(agentOf(r, 'b')).toMatchObject({ state: 'queued', queuedFor: 'dependencies' });
    r.manager.answerApproval(id, 'a', agentOf(r, 'a').openApprovals[0]!.requestId, 'allow'); await settled();
    expect(startsOf(r, 'b').map(spec => spec.cwd), 'one start, in the preview of the later work').toEqual([dirs.made('b')[1]]);
  });
  it('starts when a dependency that went on is stopped during its preparation', async () => {
    const r = rig(), { id, go } = await correctedDuringPreparation(r, false);
    const stop = r.manager.stop(id, { agent: 'a' }, UI);
    await settled(); await go(); await stop;
    expect(startsOf(r, 'b')).toHaveLength(1);
  });
  it('ends by the failure policy when one dependency goes on and another is stopped during its preparation', async () => {
    const r = rig(), dirs = directories(r); dirs.holdPreparation('b');
    const work = (name: string) => ({ name, prompt: '/text first', workspace: 'scratch' });
    const start = r.manager.start({ definition: { ...chain('readonly'), agents: [work('a1'), work('a2'), { name: 'b', prompt: FIRST, workspace: 'readonly', dependsOn: ['a1', 'a2'] }] } }, UI);
    await dirs.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    const calls = [start, ...['a1', 'a2'].map(agent => r.manager.send(id, { agent, message: '/text second' }, UI))];
    await settled(); calls.push(r.manager.stop(id, { agent: 'a1' }, UI)); await settled();
    dirs.release(); await Promise.all(calls); await settled();
    expect(startsOf(r, 'b')).toHaveLength(0);
    expect(['a1', 'a2', 'b'].map(name => agentOf(r, name).state)).toEqual(['stopped', 'done', 'failed']);
    expect(agentOf(r, 'b').reason).toBe('dependency');
    expect(r.manager.status(id, UI).state, 'the swarm ends').toBe('failed');
  });
  it.each(['removed', 'kept by an error'] as const)('gets a new merge preview at its first start, the old one is %s', async old => {
    const r = rig(), { id, dirs } = await pausedDependent(r, 'readonly');
    if (old !== 'removed') r.workspaces.removeReadonly.mockRejectedValueOnce(new Error('cannot remove'));
    await r.manager.send(id, {}, UI);
    const [first, second] = dirs.made('b');
    expect(r.workspaces.removeReadonly).toHaveBeenCalledExactlyOnceWith('/repo', first, 'abc');
    expect(startsOf(r, 'b').map(spec => spec.cwd)).toEqual([second]);
    if (old !== 'removed') expect(r.manager.status(id, UI).warnings).toContain(`b: merge preview ${JSON.stringify(first)} kept: cannot remove`);
  });
  it('keeps the worktree it edits', async () => {
    const r = rig(), { id, dirs } = await pausedDependent(r, 'worktree');
    await r.manager.send(id, {}, UI);
    expect(startsOf(r, 'b').map(spec => spec.cwd)).toEqual(dirs.made('b'));
    expect(r.workspaces.removeReadonly).not.toHaveBeenCalled();
  });
  it('keeps its merge preview when it continues its session', async () => {
    const r = rig(), { id, dirs } = await pausedDependent(r, 'readonly');
    await r.manager.send(id, {}, UI);
    await r.manager.interrupt(id, {}, UI); await r.runtime.stop(agentOf(r, 'b').sessionId!);
    await r.manager.send(id, {}, UI);
    expect(startsOf(r, 'b').map(spec => spec.cwd), 'both processes run in one preview').toEqual([dirs.made('b')[1], dirs.made('b')[1]]);
  });
  it('leaves nothing to collect when it is stopped while its old merge preview goes', async () => {
    const r = rig(), { id, dirs } = await pausedDependent(r, 'readonly'), held = gate(), reached = gate();
    r.workspaces.removeReadonly.mockImplementationOnce(async (_repo, cwd) => { reached.open(); await held.wait; dirs.remove(cwd); });
    const collections = r.workspaces.collect.mock.calls.length;
    const resume = r.manager.send(id, {}, UI);
    await reached.wait;
    await r.manager.stop(id, {}, UI);
    expect(r.workspaces.collect, 'the directory that goes is not read').toHaveBeenCalledTimes(collections);
    held.open(); await resume; await settled();
    expect(r.workspaces.removeReadonly.mock.calls.map(([, cwd]) => cwd), 'the clean-up removes the new preview').toEqual(dirs.made('b'));
  });
  it('keeps the workspace of a readonly agent without dependencies', async () => {
    const r = rig(), dirs = directories(r); dirs.holdPreparation('a');
    const start = r.manager.start({ definition: { ...definition(), repository: { path: '/repo' }, agents: [{ name: 'a', prompt: FIRST, workspace: 'readonly' }] } }, UI);
    await dirs.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    await r.manager.interrupt(id, {}, UI); dirs.release(); await start;
    await r.manager.send(id, {}, UI);
    expect(startsOf(r, 'a').map(spec => spec.cwd)).toEqual(dirs.made('a'));
  });
});

describe('a message to an agent without a session', () => {
  it('starts an agent that was stopped during its preparation, and follows the prompt', async () => {
    const r = rig(), log = deliveries(r), held = gate(), reached = gate();
    vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
    const start = r.manager.start({ definition: definition() }, UI);
    await reached.wait;
    const id = r.manager.list({}, UI)[0]!.id;
    const stop = r.manager.stop(id, { agent: 'a' }, UI);
    held.open(); await Promise.all([start, stop]);
    expect(agentOf(r)).toMatchObject({ state: 'stopped' });
    expect(agentOf(r).sessionId).toBeUndefined();
    await r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    expect(log.map(line => line.split('\n')[0])).toEqual([`start ${FIRST}`, `send ${SECOND}`]);
    expect(r.manager.status(id, UI).state).toBe('running');
  });
  it('is refused when its start failed', async () => {
    const r = rig();
    vi.spyOn(r.runtime, 'launch').mockRejectedValueOnce(new RuntimeError('spawn', 'cannot start'));
    const { swarmId } = await r.manager.start({ definition: definition() }, UI);
    expect(agentOf(r)).toMatchObject({ state: 'failed', reason: 'spawn' });
    await expect(r.manager.send(swarmId, { agent: 'a', message: SECOND }, UI)).rejects.toMatchObject({ code: 'invalid_input' });
  });
  it('is refused when it was stopped before its preparation', async () => {
    const r = rig({ cap: () => 1 });
    const { swarmId } = await r.manager.start({ definition: { ...definition(), agents: ['a', 'b'].map(name => ({ name, prompt: FIRST, workspace: 'scratch' })) } }, UI);
    await r.manager.stop(swarmId, { agent: 'b' }, UI);
    await expect(r.manager.send(swarmId, { agent: 'b', message: SECOND }, UI)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

it('hands a message over once when the process ends while it takes the message', async () => {
  const r = rig(), log = deliveries(r), hold = holdStart(r, 'launch', 'after');
  const start = r.manager.start({ definition: definition('/tool Read {}\n/text the task') }, UI);
  await hold.reached;
  const id = r.manager.list({}, UI)[0]!.id;
  r.manager.answerApproval(id, 'a', agentOf(r).openApprovals[0]!.requestId, 'allow');
  const sending = r.manager.send(id, { agent: 'a', message: '/text an addition' }, UI);
  await settled(); hold.release(); await Promise.all([start, sending]); await settled();
  expect(log.map(line => line.split('\n')[0])).toEqual(['start /tool Read {}', 'send /text an addition']);
  expect(agentOf(r).state).toBe('done');
});

describe('an interrupt that fails', () => {
  const failing = (r: Rig) => vi.spyOn(r.runtime, 'interrupt').mockImplementationOnce(async () => { throw new RuntimeError('not_running', 'the process ended'); });
  it('at the quit keeps no process, and both agents wait for the next run of the app', async () => {
    const r = rig();
    const { swarmId } = await r.manager.start({ definition: { ...definition(), agents: ['a', 'b'].map(name => ({ name, prompt: FIRST, workspace: 'scratch' })) } }, UI);
    const sessions = r.manager.status(swarmId, UI).agents.map(agent => agent.sessionId!);
    failing(r);
    await expect(r.manager.shutdown()).resolves.toBeUndefined();
    expect(sessions.filter(session => r.runtime.isLive(session))).toEqual([]);
    expect(r.store.agents(swarmId).map(row => [row.state, row.interrupted_by])).toEqual([['interrupted', 'quit'], ['interrupted', 'quit']]);
  });
  it('at a rate limit rejects no promise that nobody reads, and the agent goes on', async () => {
    const r = rig(), unhandled: unknown[] = [], record = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', record);
    onTestFinished(() => { process.off('unhandledRejection', record); });
    await r.manager.start({ definition: definition() }, UI);
    failing(r);
    (r.runtime as unknown as { emit(event: unknown): void }).emit({ type: 'rate_limit', sessionId: agentOf(r).sessionId, info: { status: 'rejected' } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    expect(agentOf(r).state).toBe('running');
  });
});

describe('an interrupt that settles after the agent went on', () => {
  it.each(['fails', 'ends'] as const)('changes nothing in a later pause when it %s', async outcome => {
    const r = rig(), late = gate(), current = gate();
    const { swarmId } = await r.manager.start({ definition: definition() }, UI);
    const timers = r.clock.pendingCount;
    vi.spyOn(r.runtime, 'interrupt')
      .mockImplementationOnce(async () => { await late.wait; if (outcome === 'fails') throw new RuntimeError('timeout', 'no result'); })
      .mockImplementationOnce(async () => { await current.wait; });
    const first = r.manager.interrupt(swarmId, { agent: 'a' }, UI).catch(() => undefined);
    await r.manager.send(swarmId, { agent: 'a', message: SECOND }, UI);
    const second = r.manager.interrupt(swarmId, { agent: 'a' }, UI);
    late.open(); await first; await settled();
    expect(agentOf(r).state).toBe('interrupted');
    expect(r.clock.pendingCount, 'the later interrupt has not ended').toBe(timers);
    current.open(); await second;
    expect(r.clock.pendingCount, 'the later pause has its keep timer').toBe(timers + 1);
  });
  it.each(['fails', 'ends'] as const)('changes nothing in a later pause when it came during the start and %s', async outcome => {
    const r = rig(), hold = holdStart(r, 'launch', 'before'), late = gate(), current = gate(), timers = r.clock.pendingCount, stop = vi.spyOn(r.runtime, 'stop');
    vi.spyOn(r.runtime, 'interrupt')
      .mockImplementationOnce(async () => { await late.wait; if (outcome === 'fails') throw new RuntimeError('timeout', 'no result'); })
      .mockImplementationOnce(async () => { await current.wait; });
    const start = r.manager.start({ definition: definition() }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    await r.manager.interrupt(id, {}, UI); hold.release(); await start;
    await r.manager.send(id, { message: SECOND }, UI);
    const second = r.manager.interrupt(id, {}, UI);
    late.open(); await settled();
    expect(stop, 'the process of the later pause stays').not.toHaveBeenCalled();
    expect(r.clock.pendingCount, 'the later interrupt has not ended').toBe(timers);
    current.open(); await second;
    expect(agentOf(r).state).toBe('interrupted');
  });
  it('leaves the process alone when a late interrupt fails', async () => {
    const r = rig(), hold = holdStart(r, 'launch', 'before'), failed = gate(), stop = vi.spyOn(r.runtime, 'stop');
    vi.spyOn(r.runtime, 'interrupt').mockImplementationOnce(async () => { await failed.wait; throw new RuntimeError('timeout', 'no result'); });
    const start = r.manager.start({ definition: definition() }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    await r.manager.interrupt(id, {}, UI); hold.release(); await start;
    await r.manager.send(id, { message: SECOND }, UI);
    failed.open(); await settled();
    expect(stop).not.toHaveBeenCalled();
    expect(agentOf(r).state).toBe('running');
  });
  it('sets no keep timer', async () => {
    const r = rig(), held = gate();
    const { swarmId } = await r.manager.start({ definition: definition() }, UI);
    const timers = r.clock.pendingCount;
    vi.spyOn(r.runtime, 'interrupt').mockImplementationOnce(async () => { await held.wait; });
    const pause = r.manager.interrupt(swarmId, {}, UI);
    await r.manager.send(swarmId, { message: SECOND }, UI);
    held.open(); await pause;
    expect(r.clock.pendingCount).toBe(timers);
  });
  it('sets no keep timer when the pause came during the start', async () => {
    const r = rig(), hold = holdStart(r, 'launch', 'before'), held = gate(), timers = r.clock.pendingCount;
    vi.spyOn(r.runtime, 'interrupt').mockImplementationOnce(async () => { await held.wait; });
    const start = r.manager.start({ definition: definition() }, UI);
    await hold.reached;
    const id = r.manager.list({}, UI)[0]!.id;
    await r.manager.interrupt(id, {}, UI); hold.release(); await start;
    await r.manager.send(id, { message: SECOND }, UI);
    held.open(); await settled();
    expect(r.clock.pendingCount).toBe(timers);
  });
  it('reads the open approvals again when the interrupt fails', async () => {
    const r = rig();
    const { swarmId } = await r.manager.start({ definition: definition('/tool Read {}\n/sleep 10000') }, UI);
    const { sessionId, openApprovals, state } = agentOf(r);
    expect(state).toBe('waiting');
    vi.spyOn(r.runtime, 'interrupt').mockImplementationOnce(async () => {
      (r.runtime as unknown as { emit(event: unknown): void }).emit({ type: 'permission_cancelled', sessionId, requestId: openApprovals[0]!.requestId });
      throw new RuntimeError('timeout', 'no result');
    });
    await expect(r.manager.interrupt(swarmId, { agent: 'a' }, UI)).rejects.toMatchObject({ code: 'timeout' });
    expect(agentOf(r).state, 'no approval is open').toBe('running');
  });
});

describe('a launch that takes time', () => {
  const chain = { ...definition(), agents: [{ name: 'a', prompt: '/text a', workspace: 'scratch' }, ...['b', 'c'].map(name => ({ name, prompt: `/text ${name}`, dependsOn: ['a'], workspace: 'scratch' }))] };
  it('keeps a dependent behind a dependency that was resumed meanwhile', async () => {
    const r = rig(), launch = r.runtime.launch.bind(r.runtime), held = gate(), reached = gate();
    vi.spyOn(r.runtime, 'launch').mockImplementation(async spec => { if (spec.title === 'b') { reached.open(); await held.wait; } await launch(spec); });
    let before: string | undefined;
    vi.spyOn(r.workspaces, 'prepare').mockImplementation(async ({ name }) => { if (name === 'c') before ??= agentOf(r).state; return { cwd: '/tmp', conflicts: [] }; });
    const start = r.manager.start({ definition: chain }, UI);
    await reached.wait;
    const sending = r.manager.send(r.manager.list({}, UI)[0]!.id, { agent: 'a', message: '/text again' }, UI);
    held.open(); await Promise.all([start, sending]); await settled();
    expect(before, 'the dependent prepares nothing before the dependency has ended again').toBe('done');
    expect(r.runtime.launches.map(spec => spec.title)).toEqual(['a', 'b', 'a', 'c']);
  });
  it('counts the wait for a slot of the agents that wait only', async () => {
    const r = rig({ cap: () => 1 });
    const { swarmId } = await r.manager.start({ definition: { ...definition(), agents: ['a', 'b'].map(name => ({ name, prompt: FIRST, workspace: 'scratch' })) } }, UI);
    const { agents } = (r.manager as unknown as { swarms: Map<string, import('./entries').SwarmEntry> }).swarms.get(swarmId)!;
    expect(agents.map(agent => [agent.state, agent.slotWaitSince !== undefined])).toEqual([['running', false], ['queued', true]]);
  });
});

describe('the clean-up of an ended swarm', () => {
  const readonly = (...names: string[]) => ({ ...definition(), repository: { path: '/repo' }, agents: names.map(name => ({ name, prompt: '/text complete', workspace: 'readonly' })) });
  /** Real directories, since a start looks whether its workspace exists. */
  function directories(r: Rig) {
    const base = mkdtempSync(join(tmpdir(), 'swarm-stale-'));
    const remove = (cwd: string) => { try { rmdirSync(cwd); } catch { /* already gone */ } };
    vi.spyOn(r.workspaces, 'prepare').mockImplementation(async ({ name }) => { mkdirSync(join(base, name)); return { cwd: join(base, name), conflicts: [] }; });
    r.workspaces.removeReadonly.mockImplementation(async (_repo, cwd) => remove(cwd));
    onTestFinished(() => { for (const name of ['a', 'b']) remove(join(base, name)); remove(base); });
    return { path: (name: string) => join(base, name), remove };
  }
  it('keeps the workspace of an agent that is resumed while the clean-up waits for its launch', async () => {
    const r = rig(), held = gate(), reached = gate(), log = deliveries(r);
    vi.spyOn(r.workspaces, 'prepare').mockImplementationOnce(async () => { reached.open(); await held.wait; return { cwd: '/tmp', conflicts: [] }; });
    const start = r.manager.start({ definition: readonly('a') }, UI);
    await reached.wait;
    const id = r.manager.list({}, UI)[0]!.id;
    const stopped = r.manager.stop(id, { agent: 'a' }, UI); await settled();
    expect(r.manager.status(id, UI).state).toBe('done');
    const resume = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
    held.open(); await Promise.all([start, stopped, resume]); await settled();
    expect(r.workspaces.removeReadonly).not.toHaveBeenCalled();
    expect(log.at(-1)).toBe(`send ${SECOND}`);
    expect(r.manager.status(id, UI).state).toBe('running');
  });
  it('keeps the workspace of an agent that is resumed while the clean-up waits for a collection, and removes it once after the last one', async () => {
    const r = rig(), dirs = directories(r), first = gate(), second = gate(), log = deliveries(r);
    const collection = { commits: [], numstat: [], patch: '', patchFile: '', notCollected: [] };
    r.workspaces.collect.mockImplementationOnce(async () => { await first.wait; return collection; }).mockImplementationOnce(async () => { await second.wait; return collection; });
    const { swarmId } = await r.manager.start({ definition: readonly('a') }, UI);
    await settled();
    await r.manager.send(swarmId, { agent: 'a', message: '/text again' }, UI); await settled();
    expect(log.at(-1), 'the resumed agent does not wait for the clean-up').toBe('start /text again');
    expect(r.manager.status(swarmId, UI).state, 'the swarm has ended again').toBe('done');
    expect(r.workspaces.collect, 'one collection runs at a time').toHaveBeenCalledOnce();
    first.open(); await settled();
    expect(r.workspaces.collect).toHaveBeenCalledTimes(2);
    expect(r.workspaces.removeReadonly, 'the second collection reads the workspace').not.toHaveBeenCalled();
    second.open(); await settled();
    expect(r.workspaces.removeReadonly).toHaveBeenCalledExactlyOnceWith('/repo', dirs.path('a'), 'abc');
  });
  it('lets a resume wait for the removal of its workspace and prepares a new one', async () => {
    const r = rig(), dirs = directories(r), held = gate(), reached = gate(), log = deliveries(r);
    r.workspaces.removeReadonly.mockImplementationOnce(async (_repo, cwd) => { reached.open(); await held.wait; dirs.remove(cwd); });
    const { swarmId } = await r.manager.start({ definition: readonly('a') }, UI);
    await reached.wait;
    const resume = r.manager.send(swarmId, { agent: 'a', message: SECOND }, UI);
    await settled();
    expect(log, 'the resume waits').toHaveLength(1);
    held.open(); await resume;
    expect(log.at(-1)).toBe(`start ${SECOND}`);
    expect(r.workspaces.prepare, 'the workspace is prepared again').toHaveBeenCalledTimes(2);
  });
  it('removes no further workspace after a resume, and never one workspace twice at a time', async () => {
    const r = rig(), dirs = directories(r), held = gate(), reached = gate();
    r.workspaces.removeReadonly.mockImplementation(async (_repo, cwd) => dirs.remove(cwd));
    r.workspaces.removeReadonly.mockImplementationOnce(async (_repo, cwd) => { reached.open(); await held.wait; dirs.remove(cwd); });
    const removed = () => r.workspaces.removeReadonly.mock.calls.map(([, cwd]) => cwd);
    const { swarmId } = await r.manager.start({ definition: readonly('a', 'b') }, UI);
    await reached.wait;
    await r.manager.send(swarmId, { agent: 'b', message: '/tool Read {}\n/text again' }, UI);
    expect(agentOf(r, 'b').state).toBe('waiting');
    r.manager.answerApproval(swarmId, 'b', agentOf(r, 'b').openApprovals[0]!.requestId, 'allow'); await settled();
    expect(r.manager.status(swarmId, UI).state, 'the swarm has ended again').toBe('done');
    expect(removed(), 'the clean-up of the second end waits for the first').toEqual([dirs.path('a')]);
    const remove = r.manager.remove(swarmId, {}, UI); await settled();
    expect(r.workspaces.removeScratchAndInputs, 'the removal of the swarm waits for both').not.toHaveBeenCalled();
    held.open(); await remove;
    expect(removed().filter(cwd => cwd === dirs.path('b')), 'b goes once, after its last end').toHaveLength(1);
  });
  it('keeps the workspace of a resumed agent whose turn is next', async () => {
    const r = rig(), dirs = directories(r), held = gate(), reached = gate();
    r.workspaces.removeReadonly.mockImplementationOnce(async (_repo, cwd) => { reached.open(); await held.wait; dirs.remove(cwd); });
    const { swarmId } = await r.manager.start({ definition: readonly('a', 'b') }, UI);
    await reached.wait;
    await r.manager.send(swarmId, { agent: 'b', message: SECOND }, UI);
    held.open(); await settled();
    expect(r.workspaces.removeReadonly, 'only the first workspace went').toHaveBeenCalledExactlyOnceWith('/repo', dirs.path('a'), 'abc');
    expect(agentOf(r, 'b').state).toBe('running');
  });
});

describe('a silent start across quit', () => {
  function silentStart(r: Rig, resumed: boolean) {
    const reached = gate(), failed = gate(), stopping = gate(), stopped = gate();
    let session: string | undefined;
    const live = r.runtime.isLive.bind(r.runtime);
    vi.spyOn(r.runtime, 'isLive').mockImplementation(id => id === session || live(id));
    vi.spyOn(r.runtime, resumed ? 'resume' : 'launch').mockImplementationOnce(async spec => {
      session = spec.sessionId; reached.open(); await failed.wait;
      throw new RuntimeError('spawn', 'session was closed');
    });
    const stop = r.runtime.stop.bind(r.runtime);
    vi.spyOn(r.runtime, 'stop').mockImplementation(async id => {
      if (id !== session) return stop(id);
      stopping.open(); await stopped.wait; session = undefined;
    });
    vi.spyOn(r.runtime, 'interrupt').mockResolvedValue();
    return { reached, failed, stopping, stopped };
  }
  it.each([false, true].flatMap(resumed => ['agent', 'swarm'].map(scope => ({ resumed, scope }))))('keeps a pending $scope stop across quit, resumed: $resumed', async ({ resumed, scope }) => {
    const r = rig();
    const id = resumed ? await resumable(r) : undefined;
    const hold = silentStart(r, resumed);
    const starting = id === undefined ? r.manager.start({ definition: definition() }, UI) : r.manager.send(id, { agent: 'a', message: 'more' }, UI);
    await hold.reached.wait;
    const swarmId = r.manager.list({}, UI)[0]!.id;
    const stopping = r.manager.stop(swarmId, scope === 'agent' ? { agent: 'a' } : {}, UI);
    await hold.stopping.wait;
    const closing = r.manager.shutdown();
    hold.failed.open(); await starting;
    const ending = agentOf(r);
    hold.stopped.open(); await Promise.all([stopping, closing]);
    expect(ending, 'quit preserves the pending explicit ending').toMatchObject({ state: 'stopped', reason: 'user' });
    const next = r.build();
    try {
      expect(next.status(swarmId, UI).agents[0], 'the stored stop survives restart').toMatchObject({ state: 'stopped', reason: 'user' });
      const launches = r.runtime.launches.length;
      if (scope === 'agent') {
        await next.send(swarmId, {}, UI);
        expect(r.runtime.launches.length, 'group resume excludes the stopped agent').toBe(launches);
      } else {
        await expect(next.remove(swarmId, {}, UI), 'a stopped swarm can be removed after restart').resolves.toMatchObject({ removed: true });
      }
    } finally { await next.shutdown(); }
  });
  it('keeps a cancelled new silent start queued without a session after restart', async () => {
    const r = rig(), hold = silentStart(r, false);
    const starting = r.manager.start({ definition: definition() }, UI);
    await hold.reached.wait;
    const id = r.manager.list({}, UI)[0]!.id;
    const closing = r.manager.shutdown();
    hold.failed.open(); await starting;
    hold.stopped.open(); await closing;
    expect(agentOf(r).state, 'the new agent waits for its first start').toBe('queued');
    expect(agentOf(r).sessionId, 'the unused session is cleared').toBeUndefined();
    const next = r.build();
    try {
      expect(next.status(id, UI).agents[0]!.state, 'the stored agent is queued').toBe('queued');
      expect(next.status(id, UI).agents[0]!.sessionId, 'the stored agent has no session').toBeUndefined();
    } finally { await next.shutdown(); }
  });
  it.each(['user', 'pause'] as const)('keeps the %s interruption cause when quit cancels a resumed start', async cause => {
    const r = rig(), id = await resumable(r), reached = gate(), failed = gate();
    vi.spyOn(r.runtime, 'resume').mockImplementationOnce(async () => { reached.open(); await failed.wait; throw new RuntimeError('spawn', 'closed'); });
    const starting = r.manager.send(id, { agent: 'a', message: 'more' }, UI);
    await reached.wait;
    await r.manager.interrupt(id, cause === 'user' ? { agent: 'a' } : {}, UI);
    await r.manager.shutdown(); failed.open(); await starting;
    expect(rowOf(r).interrupted_by, 'the first interruption cause is stored').toBe(cause);
    const next = r.build();
    try {
      await next.send(id, {}, UI);
      expect(r.runtime.launches.at(-1)?.firstMessage, 'waiting text goes alone to the resumed process').toBe('more');
    } finally { await next.shutdown(); }
  });
});

it('rechecks dependencies before preparing a queued candidate after another launch waits', async () => {
  const r = rig(), held = gate(), reached = gate();
  const def = { ...definition(), agents: [
    { name: 'a', prompt: '/text done', workspace: 'scratch' },
    { name: 'b', prompt: FIRST, workspace: 'scratch', dependsOn: ['a'] },
    { name: 'c', prompt: FIRST, workspace: 'scratch', dependsOn: ['a'] },
  ] };
  const prepare = vi.spyOn(r.workspaces, 'prepare');
  const original = r.runtime.launch.bind(r.runtime);
  vi.spyOn(r.runtime, 'launch').mockImplementation(async spec => {
    if (spec.firstMessage.startsWith(FIRST)) { reached.open(); await held.wait; }
    await original(spec);
  });
  const starting = r.manager.start({ definition: def }, UI);
  await reached.wait;
  const id = r.manager.list({}, UI)[0]!.id;
  const resume = r.manager.send(id, { agent: 'a', message: SECOND }, UI);
  held.open(); await Promise.all([starting, resume]);
  expect(prepare.mock.calls.map(([request]) => request.name), 'the dependent is not prepared while its dependency resumes').not.toContain('c');
  expect(agentOf(r, 'c').queuedFor, 'the dependent waits for its dependency').toBe('dependencies');
});
