import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { launchRig } from '../../session/launchTestKit';
import { StreamSpawners } from '../../session/streamSpawner';
import { StreamAgentRuntime } from '../runtime/StreamAgentRuntime';
import { scratchSwarm } from './swarmManagerContract';
import { createRig } from './testRig';

const processLayer = vi.hoisted(() => ({ spawn: undefined as (() => unknown) | undefined, signals: [] as string[] }));
vi.mock('node:child_process', () => ({
  spawn: () => processLayer.spawn!(),
  execFile: () => { throw new Error('Unexpected process'); },
  execFileSync: () => { throw new Error('Unexpected process'); },
}));
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('Unexpected terminal'); } }));
vi.mock('../../isolation/safeSignal', () => ({
  signalProcessGroup: (_pid: number, signal: string) => { processLayer.signals.push(signal); },
  signalProcess: () => { throw new Error('Unexpected signal'); },
}));

it.each([false, true])('quits through the manager, runtime and session service with a silent process: %s', async silent => {
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new PassThrough(), stderr: new PassThrough(), stdin: undefined as unknown as Writable });
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      const message = JSON.parse(String(chunk));
      if (!silent && message.type === 'control_request') {
        child.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } }) + '\n');
        if (message.request.subtype === 'interrupt') child.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Interrupted'] }) + '\n');
      }
      done();
    },
    final(done) { child.stdout.destroy(); child.stderr.destroy(); child.emit('exit', 0, null); done(); },
  });
  let spawned = false;
  processLayer.signals = [];
  processLayer.spawn = () => {
    spawned = true;
    queueMicrotask(() => child.emit('spawn'));
    if (!silent) setTimeout(() => child.stdout.write('{"type":"system","subtype":"init","permissionMode":"auto"}\n'), 0);
    return child;
  };
  const slot = new StreamSpawners();
  let runtime: StreamAgentRuntime;
  const sessionRig = launchRig([], { service: { streamSpawner: slot, contributors: () => [runtime.contributor] } });
  runtime = new StreamAgentRuntime({ sessions: sessionRig.service, startTimeoutMs: 2000, controlTimeoutMs: 1, stopInterruptWaitMs: 1, stopGraceMs: 10, killTimeoutMs: 10 });
  slot.set(runtime);
  const rig = createRig({ overrides: { runtime, retryDelayMs: false } });
  try {
    const starting = rig.manager.start({ definition: scratchSwarm([{ name: 'agent', prompt: 'Work' }]) }, { kind: 'ui' });
    await vi.waitFor(() => expect(spawned).toBe(true));
    if (!silent) {
      const started = await starting;
      const agent = rig.manager.status(started.swarmId, { kind: 'ui' }).agents[0];
      expect(agent?.state).toBe('running');
    }
    await rig.manager.shutdown();
    expect(child.stdin.writableFinished).toBe(true);
    await sessionRig.service.shutdown();
    const started = await starting;
    const status = rig.manager.status(started.swarmId, { kind: 'ui' });
    expect(status.state).toBe('paused');
    expect(status.agents[0]?.state).toBe(silent ? 'queued' : 'interrupted');
    expect(status.agents[0]?.sessionId === undefined || !runtime.isLive(status.agents[0].sessionId)).toBe(true);
    expect(child.stdin.writableFinished).toBe(true);
    expect(rig.restart({ runtime }).status(started.swarmId, { kind: 'ui' }).agents[0]?.state).toBe(silent ? 'queued' : 'interrupted');
  } finally {
    await runtime.dispose();
    await sessionRig.service.shutdown();
    await rig.close();
  }
});
