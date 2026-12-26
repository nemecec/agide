import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutputRing } from './outputRing';
import { KILL_GRACE_MS, runProcess, type ProcessResult, type RunningProcess } from './runProcess';

/** The child is a stand-in and `process.kill` is replaced in every test: nothing here starts a process or sends a signal. */
const started = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: () => started.child }));

/** Above the process id range of any host. */
const PID = 2_147_000_000;
const DEADLINE_MS = 60_000;
const COMMAND = { file: '/bin/stand-in', args: [], cwd: '/', env: {} };

let signals: [number, unknown][];
beforeEach(() => {
  vi.useFakeTimers();
  signals = [];
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    signals.push([target, signal]);
    return true;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const start = ({ pid }: { readonly pid: number | undefined } = { pid: PID }): { child: EventEmitter; running: RunningProcess; result: () => ProcessResult | undefined } => {
  const child = Object.assign(new EventEmitter(), { pid, stdout: new EventEmitter(), stderr: new EventEmitter() });
  started.child = child;
  const running = runProcess(COMMAND, new OutputRing(), DEADLINE_MS);
  let result: ProcessResult | undefined;
  void running.result.then((value) => {
    result = value;
  });
  return { child, running, result: () => result };
};

describe('the process group of a check', () => {
  it('gets SIGTERM at the deadline and SIGKILL after the grace period when the program goes on', async () => {
    const { child, result } = start();
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(signals, 'before the deadline').toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals, 'at the deadline').toEqual([[-PID, 'SIGTERM']]);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(signals.at(-1), 'after the grace period').toEqual([-PID, 'SIGKILL']);
    child.emit('close', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(0);
    expect(result(), 'the result').toEqual({ kind: 'timed_out', signal: 'SIGKILL' });
  });

  it('gets SIGTERM at a cancel and SIGKILL after the grace period', async () => {
    const { child, running, result } = start();
    running.cancel();
    expect(signals, 'at the cancel').toEqual([[-PID, 'SIGTERM']]);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(signals.at(-1), 'after the grace period').toEqual([-PID, 'SIGKILL']);
    child.emit('close', null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(0);
    expect(result(), 'the result').toEqual({ kind: 'cancelled' });
  });

  it('is ended when its leader exits, and a descendant that keeps the output open does not hold the result', async () => {
    const { child, result } = start();
    child.emit('exit', 0, null);
    expect(signals, 'what the leader left behind').toEqual([[-PID, 'SIGKILL']]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result(), 'the result without the end of the output').toEqual({ kind: 'exited', exitCode: 0, signal: null });
    const sent = signals.length;
    await vi.advanceTimersByTimeAsync(DEADLINE_MS + KILL_GRACE_MS);
    expect(signals.length, 'no signal once the check has its result: the id can belong to another process').toBe(sent);
  });

  it('is signalled by nobody for a program that did not start', async () => {
    const { child, running, result } = start({ pid: undefined });
    child.emit('error', Object.assign(new Error('spawn /bin/stand-in ENOENT'), { code: 'ENOENT' }));
    running.cancel();
    await vi.advanceTimersByTimeAsync(DEADLINE_MS + KILL_GRACE_MS);
    expect(result(), 'the reason').toMatchObject({ kind: 'spawn_failed', error: 'the program or its working directory does not exist' });
    expect(signals, 'no process').toEqual([]);
  });
});
