import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FakeProvider } from '../core/isolation/FakeProvider';
import { PtySessionService } from '../core/session/PtySessionService';
import { StreamSpawners } from '../core/session/streamSpawner';
import { StreamAgentRuntime } from '../core/swarm/runtime/StreamAgentRuntime';
import { disposeAll, MODULE_DISPOSAL } from './disposeAll';
import { scratchSwarm } from '../core/swarm/manager/swarmManagerContract';
import { createRig, type ManagerRig } from '../core/swarm/manager/testRig';
import type { PersistentSwarmManager } from '../core/swarm/manager/PersistentSwarmManager';

const children = vi.hoisted(() => ({ list: [] as { exit(code: number): void }[], silent: false }));
vi.mock('node:child_process', async (original) => ({ ...(await original<object>()), spawn: () => child() }));

function child() {
  const proc = Object.assign(new EventEmitter(), { pid: 0, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let gone = false;
  const exit = (code: number) => { if (gone) return; gone = true; proc.stdout.end(); proc.emit('exit', code, null); };
  const out = (value: object) => void proc.stdout.write(JSON.stringify(value) + '\n');
  let buffer = '';
  proc.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
      if (children.silent) continue;
      if (message.type === 'user') out({ type: 'system', subtype: 'init', permissionMode: 'default', model: 'm', tools: [], apiKeySource: 'none' });
      if (message.type === 'control_request') {
        out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
        if (message.request.subtype === 'interrupt') out({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0, num_turns: 1, permission_denials: [], errors: [] });
      }
    }
  });
  proc.stdin.on('end', () => setTimeout(() => exit(0), 1));
  children.list.push({ exit });
  setTimeout(() => proc.emit('spawn'), 0);
  return proc;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const UI = { kind: 'ui' } as const;

function world(rig: ManagerRig, rows: Map<string, object>, round: number) {
  children.list.length = 0;
  const provider = new FakeProvider({ sessionFilesDir: join(rig.root, `files${round}`), command: { file: '/bin/sh', args: [], cwd: rig.root, env: {} } });
  const prepare = provider.prepare.bind(provider);
  provider.prepare = async (spec) => { const env = await prepare(spec); env.terminate = async () => { for (const c of children.list) c.exit(143); }; return env; };
  const slot = new StreamSpawners();
  const sessions = new PtySessionService({
    eventsDir: join(rig.root, `events${round}`), provider, baseEnv: {}, streamSpawner: slot, contributors: () => [runtime.contributor],
    store: { load: () => [...rows.values()], insert: (r: { id: string }) => (rows.set(r.id, r), true), save: (r: { id: string }) => void rows.set(r.id, r), remove: (id: string) => void rows.delete(id), hasCaseAlias: () => false } as never,
  });
  const runtime: StreamAgentRuntime = new StreamAgentRuntime({ sessions });
  slot.set(runtime);
  const manager = rig.restart({ runtime, retryDelayMs: 30_000 });
  // as main/modules/swarm.ts wires it
  const off = sessions.subscribe((event) => { if (event.type === 'session.closed') void manager.sessionClosed(event.sessionId); });
  const quit = () => disposeAll(MODULE_DISPOSAL.map(spec => ({ ...spec, dispose:
    spec.name === 'sessions' ? () => sessions.shutdown() :
    spec.name === 'swarm' ? async () => { await manager.shutdown(); off(); await runtime.dispose(); } :
    () => undefined,
  })));
  return { manager, quit };
}
const view = (manager: PersistentSwarmManager, id: string) => {
  const s = manager.status(id, UI);
  return { swarm: s.state, agents: s.agents.map((a) => `${a.name} ${a.state}${a.reason ? ' reason=' + a.reason : ''}${a.interruptedBy ? ' by=' + a.interruptedBy : ''}`) };
};
const DEF = scratchSwarm([
  { name: 'a', prompt: 'work' }, { name: 'b', prompt: 'work' }, { name: 'c', prompt: 'work' }, { name: 'd', stage: 1, dependsOn: ['a'], prompt: 'work' },
]);

  it('two quits preserve running and queued agents', async () => {
    children.silent = false;
    const rig = createRig(); rig.cap = 2;
    const rows = new Map<string, object>();
    const one = world(rig, rows, 1);
    const { swarmId } = await one.manager.start({ definition: DEF }, UI);
    await vi.waitFor(() => expect(view(one.manager, swarmId).agents.slice(0, 2), 'two agents run').toEqual(['a running', 'b running']));
    await pause(30);
    await one.quit();
    const two = world(rig, rows, 2);
    await two.manager.send(swarmId, { now: false }, UI);
    await pause(200);
    await two.quit();
    const three = world(rig, rows, 3);
    const end = view(three.manager, swarmId);
    expect(end, 'quits preserve the dependency queue').toEqual({ swarm: 'paused', agents: ['a interrupted by=quit', 'b interrupted by=quit', 'c queued', 'd queued'] });
    expect(rig.inbox.list({}), 'quit posts no failure alert').toEqual([]);
    await three.quit();
    await rig.close();
    expect(end.agents.filter((a) => / failed| stopped/.test(a)), 'no agent ends through a quit').toEqual([]);
  }, 60_000);
  it('a quit preserves an agent whose launch is pending', async () => {
    children.silent = true;
    const rig = createRig(); rig.cap = 1;
    const rows = new Map<string, object>();
    const one = world(rig, rows, 1);
    const { swarmId } = await one.manager.start({ definition: DEF }, UI);
    await vi.waitFor(() => expect(children.list.length, 'the process of a starts').toBe(1));
    await one.quit();
    const two = world(rig, rows, 2);
    const end = view(two.manager, swarmId);
    children.silent = false;
    await two.quit();
    await rig.close();
    expect(end.agents.filter((a) => / failed| stopped/.test(a)), 'no agent ends through a quit').toEqual([]);
  }, 60_000);

it('counts exits in later swarms as quit interruptions while shutdown waits', async () => {
  const rig = createRig();
  const definition = scratchSwarm([{ name: 'a', prompt: '/sleep 60000' }]);
  const first = await rig.manager.start({ definition }, UI);
  const second = await rig.manager.start({ definition }, UI);
  await vi.waitFor(() => expect([first, second].map(({ swarmId }) => rig.manager.status(swarmId, UI).agents[0]?.state), 'both swarms run').toEqual(['running', 'running']));
  let release!: () => void;
  const interrupt = rig.runtime.interrupt.bind(rig.runtime);
  const blocker = new Promise<void>(resolve => { release = resolve; });
  const firstSession = rig.manager.status(first.swarmId, UI).agents[0]!.sessionId!;
  const secondSession = rig.manager.status(second.swarmId, UI).agents[0]!.sessionId!;
  rig.runtime.interrupt = async id => { if (id === firstSession) await blocker; await interrupt(id); };
  const stopping = rig.manager.shutdown();
  await rig.runtime.stop(secondSession);
  expect(rig.manager.status(second.swarmId, UI).agents[0], 'an exit after closing preserves the agent for resume').toMatchObject({ state: 'interrupted', interruptedBy: 'quit' });
  expect(rig.inbox.list({}), 'a quit interruption posts no failure').toEqual([]);
  release();
  await stopping;
  await rig.close();
});
