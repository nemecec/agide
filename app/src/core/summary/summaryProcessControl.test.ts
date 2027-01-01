import { EventEmitter, getEventListeners } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({ kill: vi.fn(), started: true, child: undefined as any, done: undefined as undefined | ((error: Error | null, stdout: string) => void) }));
vi.mock('../isolation/hostTools', () => ({ hostTools: () => ({ require: () => '/fake/claude', execFile: (_binary: string, _args: string[], _options: unknown, callback: typeof fake.done) => { fake.done = callback; fake.child = Object.assign(new EventEmitter(), { pid: 123, stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }), stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }), kill: fake.kill }); return fake.started ? fake.child : undefined; } }) }));
vi.mock('../session/env', () => ({ resolveClaudeBinary: () => '/fake/claude' }));
import { ClaudeSessionSummarizer } from './ClaudeSessionSummarizer';
import { hostToolsProcess, KILL_GRACE_MS, runUntilEnded } from './summaryProcess';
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

it('ends a dispose of the summarizer one second after the grace of the kill, also when the process outlives KILL', async () => {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), 'agide-summary-quit-'));
  try {
    const transcriptPath = join(root, 'session.jsonl');
    writeFileSync(transcriptPath, JSON.stringify({ type: 'user', message: { content: 'Fix the build' } }));
    const runs = mkdtempSync(join(root, 'runs-'));
    const summarizer = new ClaudeSessionSummarizer({ env: () => ({ HOME: root }), tempRoot: runs });
    const running = summarizer.summarize({ sessionId: 'one', transcriptPath }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(readdirSync(runs), 'the run has its directory').toHaveLength(1);
    let disposed = false;
    void summarizer.dispose().then(() => { disposed = true; });
    expect(readdirSync(runs), 'the prompt file is gone at once').toEqual([]);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS + 999);
    expect(fake.kill.mock.calls.flat(), 'the process got both signals').toEqual(['SIGTERM', 'SIGKILL']);
    expect(disposed, 'the dispose waits for the process').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(disposed, 'the dispose waits no longer').toBe(true);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    expect(await running, 'the run ends as cancelled').toMatchObject({ code: 'failed' });
    expect(vi.getTimerCount(), 'no timer is left').toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('reads the budget stop of a summary whose envelope arrives after the exit of the program', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agide-summary-budget-'));
  try {
    const transcriptPath = join(root, 'session.jsonl');
    writeFileSync(transcriptPath, JSON.stringify({ type: 'user', message: { content: 'Fix the build' } }));
    fake.child = undefined;
    const running = new ClaudeSessionSummarizer({ env: () => ({ HOME: root }), tempRoot: root }).summarize({ sessionId: 'one', transcriptPath }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fake.child, 'the program started').toBeDefined());
    fake.child.emit('exit', 1, null);
    expect(fake.child.stdout.destroy, 'the output stays open after the exit').not.toHaveBeenCalled();
    fake.done?.(Object.assign(new Error('exit'), { code: 1 }), JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true }));
    expect(await running, 'the reason is the budget').toMatchObject({ code: 'failed', message: 'The summary run stopped at its budget.' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('a run that keeps the late output', () => {
  const failed = (extra: object): Error => Object.assign(new Error('ended'), extra);
  const start = (maxBuffer = 100) => {
    vi.useFakeTimers();
    const answers: unknown[] = [];
    const add = (answer: unknown) => { answers.push(answer); };
    runUntilEnded('/fake/gh', [], { env: {}, timeout: 100, maxBuffer }).then(add, add);
    return answers;
  };
  const answer = (error: Error | null, stdout: string, stderr = ''): void => (fake.done as unknown as (error: Error | null, stdout: string, stderr: string) => void)(error, stdout, stderr);

  it('waits for the output of a program that failed and hands it over with the error', async () => {
    const answers = start();
    fake.child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.child.stdout.destroy, 'the output stays open after the exit').not.toHaveBeenCalled();
    expect(answers, 'the run waits for the output').toEqual([]);
    answer(failed({ code: 1 }), 'envelope', 'reason');
    await vi.advanceTimersByTimeAsync(0);
    expect(answers, 'the error carries both outputs').toEqual([expect.objectContaining({ code: 1, stdout: 'envelope', stderr: 'reason' })]);
    expect(vi.getTimerCount(), 'no timer is left').toBe(0);
  });

  it('closes the output that a child of a failed program holds, after the grace, also without a time limit', async () => {
    vi.useFakeTimers();
    const running = runUntilEnded('/fake/gh', [], { env: {}, maxBuffer: 100 }).catch((error: unknown) => error);
    fake.child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
    expect(fake.child.stdout.destroy, 'the output has its grace').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.child.stdout.destroy, 'then it is closed').toHaveBeenCalledTimes(1);
    expect(fake.child.stderr.destroy, 'and the error output too').toHaveBeenCalledTimes(1);
    answer(failed({ code: 1 }), 'part');
    expect(await running, 'the exit status stays the reason').toMatchObject({ code: 1, stdout: 'part' });
    expect(fake.kill, 'a program that has ended gets no signal').not.toHaveBeenCalled();
  });

  it('ends at two graces after its time limit when a child holds the output for good, and sends no signal to a program that has ended', async () => {
    const answers = start();
    fake.child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(100 + 2 * KILL_GRACE_MS - 1);
    expect(answers, 'the output has its time to end').toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers, 'the run ends with its time limit').toEqual([expect.objectContaining({ killed: true, stdout: '' })]);
    expect(fake.kill, 'no signal').not.toHaveBeenCalled();
  });

  it('starts nothing for a signal that is aborted before the start', async () => {
    fake.child = undefined;
    const running = runUntilEnded('/fake/gh', [], { env: {}, maxBuffer: 100, signal: AbortSignal.abort() }).catch((error: unknown) => error);
    expect(fake.child, 'no program').toBeUndefined();
    expect(await running, 'the run ends as cancelled, with no output').toMatchObject({ code: 'ABORT_ERR', stdout: '', stderr: '' });
  });

  it('closes the output at once when it passes the limit after the stop', async () => {
    const answers = start(4);
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.child.stdout.destroy, 'the stop alone leaves the output open').not.toHaveBeenCalled();
    fake.child.stdout.emit('data', 'late output');
    expect(fake.child.stdout.destroy, 'output above the limit is not read on').toHaveBeenCalled();
    fake.child.emit('exit', 0, null);
    answer(null, 'late output');
    await vi.advanceTimersByTimeAsync(0);
    expect(answers, 'the time limit stays the reason').toEqual([expect.objectContaining({ killed: true, message: 'the run took too long' })]);
  });
});
