import { EventEmitter, getEventListeners } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({ kill: vi.fn(), started: true, child: undefined as any, done: undefined as undefined | ((error: Error | null, stdout: string) => void) }));
vi.mock('../isolation/hostTools', () => ({ hostTools: () => ({ require: () => '/fake/claude', execFile: (_binary: string, _args: string[], _options: unknown, callback: typeof fake.done) => { fake.done = callback; fake.child = Object.assign(new EventEmitter(), { pid: 123, stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }), stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }), kill: fake.kill }); return fake.started ? fake.child : undefined; } }) }));
vi.mock('../session/env', () => ({ resolveClaudeBinary: () => '/fake/claude' }));
import { ClaudeSessionSummarizer } from './ClaudeSessionSummarizer';
import { hostToolsProcess } from './summaryProcess';
afterEach(() => { vi.useRealTimers(); fake.kill.mockClear(); fake.started = true; });
it.each(['timeout', 'abort'] as const)('waits for child completion after %s escalation', async reason => {
  vi.useFakeTimers();
  const abort = new AbortController();
  let settled = false;
  const run = hostToolsProcess()({ args: [], env: {}, cwd: '/fake', inputFile: '/fake/input', timeoutMs: 100, signal: abort.signal }).catch(error => error).finally(() => { settled = true; });
  if (reason === 'abort') abort.abort(); else await vi.advanceTimersByTimeAsync(100);
  expect(fake.kill.mock.calls, 'only the child handle receives TERM').toEqual([['SIGTERM']]);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fake.kill.mock.calls, 'TERM has its full grace interval').toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fake.kill.mock.calls, 'the same child handle receives KILL').toEqual([['SIGTERM'], ['SIGKILL']]);
  expect(settled, 'the queue waits for process completion').toBe(false);
  fake.child.emit('exit', 0, null);
  fake.done?.(null, 'late success');
  expect(await run, 'late success retains the stop reason').toMatchObject(reason === 'abort' ? { code: 'ABORT_ERR' } : { killed: true });
  expect(vi.getTimerCount(), 'completion clears timers').toBe(0);
});

it.each(['timeout', 'abort', 'output', 'stream', 'exit'] as const)('detaches wrapper pipes after %s and frees the next run', async reason => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const call = { args: [], env: {}, cwd: '/fake', inputFile: '/fake/input', timeoutMs: 100, outputLimit: 2, signal: controller.signal };
  const running = hostToolsProcess()(call).catch(error => error);
  if (reason === 'abort') controller.abort();
  else if (reason === 'output') fake.child.stdout.emit('data', 'long');
  else if (reason === 'stream') fake.child.stderr.emit('error', new Error('broken pipe'));
  else if (reason === 'exit') fake.child.emit('exit', 3, null);
  else await vi.advanceTimersByTimeAsync(100);
  expect(fake.child.stdout.destroy, 'stdout cannot be held open by descendants').toHaveBeenCalled();
  expect(fake.child.stderr.destroy, 'stderr cannot be held open by descendants').toHaveBeenCalled();
  if (reason !== 'exit') {
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.kill, 'every live failed child gets escalation').toHaveBeenCalledWith('SIGKILL');
    fake.child.emit('exit', null, 'SIGKILL');
  }
  fake.done?.(new Error('ended'), '');
  expect(await running, 'the failed run rejects').toBeInstanceOf(Error);
  const next = hostToolsProcess()({ ...call, signal: undefined });
  fake.child.emit('exit', 0, null);
  fake.done?.(null, 'next');
  expect(await next, 'the following run completes').toBe('next');
  expect(vi.getTimerCount(), 'completion releases all timers').toBe(0);
});

it('clears timers after a failed start without sending a stop signal', async () => {
  vi.useFakeTimers();
  const running = hostToolsProcess()({ args: [], env: {}, cwd: '/fake', inputFile: '/fake/input', timeoutMs: 100 }).catch(error => error);
  fake.child.pid = undefined;
  const error = Object.assign(new Error('failed start'), { code: 'ENOENT' });
  fake.done?.(error, '');
  fake.child.emit('error', error);
  expect(await running, 'the start failure reaches the caller').toBe(error);
  expect(fake.kill, 'no child to terminate after a failed start').not.toHaveBeenCalled();
  expect(vi.getTimerCount(), 'the later error event creates no termination timer').toBe(0);
});

describe('every end of a run', () => {
  const failed = (extra: object): Error => Object.assign(new Error('ended'), extra);
  const exit = (code: number | null, signal: string | null = null) => fake.child.emit('exit', code, signal);
  interface End { readonly name: string; readonly aborted?: boolean; readonly started?: boolean; readonly act: (controller: AbortController) => Promise<void> | void; readonly answer: unknown; readonly kills: readonly string[] }

  const causes: readonly { readonly name: string; readonly aborted?: boolean; readonly act: End['act']; readonly answer: object }[] = [
    { name: 'the time limit', act: async () => { await vi.advanceTimersByTimeAsync(100); }, answer: { killed: true } },
    { name: 'an abort', act: (controller) => controller.abort(), answer: { code: 'ABORT_ERR' } },
    { name: 'an abort before the start', aborted: true, act: () => undefined, answer: { code: 'ABORT_ERR' } },
    { name: 'too much output', act: () => { fake.child.stdout.emit('data', 'long'); }, answer: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' } },
    { name: 'a broken pipe', act: () => { fake.child.stderr.emit('error', failed({ code: 'EPIPE' })); }, answer: { code: 'EPIPE' } },
    { name: 'an error of the child', act: () => { fake.child.emit('error', failed({ code: 'EPERM' })); }, answer: { code: 'EPERM' } },
  ];
  const stops: readonly { readonly name: string; readonly act: () => Promise<void> | void; readonly kills: readonly string[] }[] = [
    { name: 'the process ends on TERM', act: () => { exit(null, 'SIGTERM'); }, kills: ['SIGTERM'] },
    { name: 'the process ends on KILL', act: async () => { await vi.advanceTimersByTimeAsync(2000); exit(null, 'SIGKILL'); }, kills: ['SIGTERM', 'SIGKILL'] },
    { name: 'the process outlives KILL', act: async () => { await vi.advanceTimersByTimeAsync(4000); }, kills: ['SIGTERM', 'SIGKILL'] },
  ];
  const ends: readonly End[] = [
    { name: 'exit, then the output', act: () => { exit(0); fake.done?.(null, 'out'); }, answer: 'out', kills: [] },
    { name: 'the output, then exit', act: () => { fake.done?.(null, 'out'); exit(0); }, answer: 'out', kills: [] },
    { name: 'an exit status', act: () => { exit(3); fake.done?.(failed({ code: 3 }), ''); }, answer: { code: 3 }, kills: [] },
    { name: 'a signal of somebody else', act: () => { exit(null, 'SIGKILL'); fake.done?.(failed({ signal: 'SIGKILL' }), ''); }, answer: { signal: 'SIGKILL' }, kills: [] },
    { name: 'a failed start', act: () => { fake.child.pid = undefined; fake.done?.(failed({ code: 'ENOENT' }), ''); }, answer: { code: 'ENOENT' }, kills: [] },
    { name: 'a program that is not found', started: false, act: () => { fake.done?.(failed({ code: 'not_found' }), ''); }, answer: { code: 'not_found' }, kills: [] },
    { name: 'an exit with output that a descendant holds open', act: async () => { exit(0); await vi.advanceTimersByTimeAsync(100); }, answer: { killed: true }, kills: [] },
    ...causes.flatMap((cause) => stops.map((stop) => ({ name: `${cause.name}: ${stop.name}`, ...(cause.aborted === undefined ? {} : { aborted: cause.aborted }), act: async (controller: AbortController) => { await cause.act(controller); await stop.act(); }, answer: cause.answer, kills: stop.kills }))),
  ];

  it.each(ends)('settles once and leaves no timer: $name', async (end) => {
    vi.useFakeTimers();
    fake.started = end.started ?? true;
    const controller = new AbortController();
    if (end.aborted === true) controller.abort();
    const answers: unknown[] = [];
    const add = (answer: unknown) => { answers.push(answer); };
    hostToolsProcess()({ args: [], env: {}, cwd: '/fake', inputFile: '/fake/input', timeoutMs: 100, outputLimit: 2, signal: controller.signal }).then(add, add);
    await vi.advanceTimersByTimeAsync(0);
    expect(answers, 'the run goes on until its end').toEqual([]);
    await end.act(controller);
    await vi.advanceTimersByTimeAsync(0);
    const check = (when: string): void => {
      expect(answers, `one answer ${when}`).toEqual([typeof end.answer === 'string' ? end.answer : expect.objectContaining(end.answer as object)]);
      expect(fake.kill.mock.calls.flat(), `the signals ${when}`).toEqual(end.kills);
      expect(vi.getTimerCount(), `no timer ${when}`).toBe(0);
      expect(getEventListeners(controller.signal, 'abort'), `no abort listener ${when}`).toEqual([]);
    };
    check('at the end');
    if (fake.started) fake.child.emit('error', failed({ code: 'LATE' }));
    fake.child.stdout.emit('data', 'late output');
    exit(null, 'SIGKILL');
    fake.done?.(failed({ code: 'LATE' }), 'late');
    controller.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    check('after late events');
  });

  it('gives a killed process its whole time to end', async () => {
    vi.useFakeTimers();
    let settled = false;
    const run = hostToolsProcess()({ args: [], env: {}, cwd: '/fake', inputFile: '/fake/input', timeoutMs: 100 }).catch((error: unknown) => error).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100 + 2000 + 1999);
    expect(settled, 'the run waits for the killed process').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run, 'the run ends with the reason of its stop').toMatchObject({ killed: true });
  });
});

it('starts the next summary of the profile after a process that outlives KILL', async () => {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), 'agide-summary-queue-'));
  try {
    const transcriptPath = join(root, 'session.jsonl');
    writeFileSync(transcriptPath, JSON.stringify({ type: 'user', message: { content: 'Fix the build' } }));
    const summarizer = new ClaudeSessionSummarizer({ env: () => ({ HOME: root }), timeoutMs: 100, tempRoot: root });
    const first = summarizer.summarize({ sessionId: 'one', transcriptPath }).catch((error: unknown) => error);
    const second = summarizer.summarize({ sessionId: 'two', transcriptPath });
    await vi.advanceTimersByTimeAsync(100 + 2000);
    const hung = fake.child;
    await vi.advanceTimersByTimeAsync(2000);
    expect(await first, 'the first request fails').toMatchObject({ code: 'failed' });
    expect(fake.child, 'the process of the second request started').not.toBe(hung);
    fake.child.emit('exit', 0, null);
    fake.done?.(null, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The build is fixed.' }));
    expect(await second, 'the second request gets its summary').toMatchObject({ summary: 'The build is fixed.' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
