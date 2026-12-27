import { existsSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostTools, setHostTools } from '../isolation/hostTools';
import { IsolationError } from '../isolation/types';
import { hostToolsProcess, KILL_GRACE_MS } from './summaryProcess';

/** The process of a summary run, against stand-in programs that record how they were started. */
let root: string;
let restore: () => void;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agide-summary-process-'));
  restore = setHostTools(new HostTools({ excluded: () => [] }));
});
afterAll(() => {
  restore();
  rmSync(root, { recursive: true, force: true });
});

function standIn(name: string, body: string): string {
  const file = join(root, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

function recorder(name: string): { readonly file: string; readonly out: (what: string) => string } {
  const dir = join(root, `${name}-out`);
  const file = standIn(
    name,
    [
      `mkdir -p '${dir}'`,
      `for a in "$@"; do printf '%s\\n' "$a"; done > '${dir}/args'`,
      `cat > '${dir}/stdin'`,
      `pwd > '${dir}/cwd'`,
      `/usr/bin/env > '${dir}/env'`,
      `printf '%s' '{"result":"ok"}'`,
    ].join('\n'),
  );
  return { file, out: (what) => readFileSync(join(dir, what), 'utf8') };
}

const call = (inputFile: string, overrides: Partial<Parameters<ReturnType<typeof hostToolsProcess>>[0]> = {}) => ({ args: [], inputFile, env: {}, cwd: root, timeoutMs: 20_000, ...overrides });

describe('hostToolsProcess', () => {
  it('starts the program with the arguments, the prompt file as standard input, the working directory and only the given environment', async () => {
    const stand = recorder('claude-ok');
    const inputFile = join(root, 'prompt.txt');
    writeFileSync(inputFile, 'PROMPT TEXT\nsecond line\n');
    const work = mkdtempSync(join(root, 'work-'));
    const stdout = await hostToolsProcess(() => stand.file)(call(inputFile, { args: ['-p', '--tools', '', '--model', 'haiku'], env: { CLAUDE_CONFIG_DIR: '/profile/claude', HOME: '/home/u' }, cwd: work }));
    expect(stdout, 'the standard output of the program').toBe('{"result":"ok"}');
    expect(stand.out('stdin'), 'the prompt reaches the program through its standard input').toBe('PROMPT TEXT\nsecond line\n');
    expect(stand.out('args'), 'the arguments are passed one by one, the empty one included').toBe('-p\n--tools\n\n--model\nhaiku\n');
    expect(stand.out('args'), 'no prompt text on the command line').not.toContain('PROMPT');
    expect(stand.out('cwd').trim().endsWith(basename(work)), 'the working directory is the one of the call').toBe(true);
    const env = Object.fromEntries(
      stand
        .out('env')
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    expect(env['CLAUDE_CONFIG_DIR'], 'the profile directory is set').toBe('/profile/claude');
    expect(env['HOME'], 'the given variable is set').toBe('/home/u');
    const extra = Object.keys(env).filter((name) => !['CLAUDE_CONFIG_DIR', 'HOME', 'PATH', 'PWD', 'SHLVL', '_', 'OLDPWD', 'LC_ALL'].includes(name));
    expect(extra, 'no other variable of the app reaches the program').toEqual([]);
  });

  it('rejects with the exit status of a program that fails', async () => {
    const failing = standIn('claude-fails', 'cat > /dev/null\nexit 3');
    const inputFile = join(root, 'p2.txt');
    writeFileSync(inputFile, 'x');
    await expect(hostToolsProcess(() => failing)(call(inputFile)), 'a failing run').rejects.toMatchObject({ code: 3 });
  });

  it('refuses with a fixed text, without a path, when the program is not found', async () => {
    const inputFile = join(root, 'p3.txt');
    writeFileSync(inputFile, 'x');
    const error = await hostToolsProcess(() => 'agide-no-such-claude-binary')(call(inputFile)).catch((reason: unknown) => reason);
    expect(error, 'the host tools refuse').toBeInstanceOf(IsolationError);
    expect((error as IsolationError).message, 'the reason names the role of the program').toContain('the Claude CLI for session summaries');
    expect((error as IsolationError).message, 'the reason holds no path').not.toContain(root);
  });

  it('names the given purpose in the refusal of a program that is not found', async () => {
    const inputFile = join(root, 'p5.txt');
    writeFileSync(inputFile, 'x');
    const error = await hostToolsProcess(() => 'agide-no-such-claude-binary', 'the Claude CLI for the quick bar')(call(inputFile)).catch((reason: unknown) => reason);
    expect((error as IsolationError).message, 'the refusal names the purpose of the caller').toContain('the Claude CLI for the quick bar');
    expect((error as IsolationError).message, 'and not the default purpose').not.toContain('session summaries');
  });

  it('kills a program whose output passes the output limit of the call, and allows 1 MiB without one', async () => {
    const chatty = standIn('claude-chatty', `cat > /dev/null\nhead -c 1000000 /dev/zero | tr '\\0' 'a'`);
    const inputFile = join(root, 'p6.txt');
    writeFileSync(inputFile, 'x');
    const error = await hostToolsProcess(() => chatty)(call(inputFile, { outputLimit: 1024 })).catch((reason: unknown) => reason);
    expect((error as { code?: unknown } | undefined)?.code, 'the output passed the limit of the call').toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    const stdout = await hostToolsProcess(() => chatty)(call(inputFile));
    expect(stdout.length, 'the default limit keeps the whole output').toBe(1_000_000);
  });

  it('stops a program that runs past the timeout of the call', async () => {
    const hanging = standIn('claude-hangs', 'cat > /dev/null\nexec /bin/sleep 30');
    const inputFile = join(root, 'p4.txt');
    writeFileSync(inputFile, 'x');
    const started = Date.now();
    const error = await hostToolsProcess(() => hanging)(call(inputFile, { timeoutMs: 500 })).catch((reason: unknown) => reason);
    expect((error as { killed?: unknown } | undefined)?.killed, 'the process was killed').toBe(true);
    expect(Date.now() - started, 'well before the program would have ended').toBeLessThan(10_000);
  });
});

// Each TERM stand-in ends after about a minute if termination fails; wait keeps TERM traps responsive.
it('escalates for a child that ignores TERM and settles after it ends', async () => {
  const hanging = standIn('ignores-term', "trap '' TERM\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done");
  const inputFile = join(root, 'ignore-input');
  writeFileSync(inputFile, 'x');
  const started = Date.now();
  await expect(hostToolsProcess(() => hanging)(call(inputFile, { timeoutMs: 500 })), 'timeout remains a timeout after forced termination').rejects.toMatchObject({ killed: true });
  expect(Date.now() - started, 'the graceful interval elapsed').toBeGreaterThanOrEqual(2400);
  expect(Date.now() - started, 'forced termination releases the caller').toBeLessThan(8000);
});

it('reports timeout even when TERM makes the child exit successfully', async () => {
  const child = standIn('term-zero', "trap 'exit 0' TERM\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done");
  const inputFile = join(root, 'zero-input');
  writeFileSync(inputFile, 'x');
  await expect(hostToolsProcess(() => child)(call(inputFile, { timeoutMs: 500 })), 'success after the deadline is a timeout').rejects.toMatchObject({ killed: true });
});

it.each(['timeout', 'abort', 'error'] as const)('settles a wrapper with inherited output on %s', async reason => {
  const wrapper = standIn(`wrapper-${reason}`, `cat > /dev/null\n/bin/sleep 8 &\n${reason === 'error' ? 'exit 3' : 'wait'}`);
  const inputFile = join(root, `wrapper-input-${reason}`);
  writeFileSync(inputFile, 'x');
  const controller = new AbortController();
  const timer = reason === 'abort' ? setTimeout(() => controller.abort(), 500) : undefined;
  const started = Date.now();
  try {
    await expect(hostToolsProcess(() => wrapper)(call(inputFile, { timeoutMs: 500, signal: controller.signal })), 'wrapper failure settles').rejects.toBeInstanceOf(Error);
    expect(Date.now() - started, 'inherited pipes do not hold the caller until the descendant exits').toBeLessThan(4000);
  } finally { clearTimeout(timer); }
});

it('escalates output overflow even when TERM is ignored', async () => {
  const child = standIn('overflow-term', "trap '' TERM\nprintf 'overflow'\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done");
  const inputFile = join(root, 'overflow-input');
  writeFileSync(inputFile, 'x');
  const started = Date.now();
  await expect(hostToolsProcess(() => child)(call(inputFile, { outputLimit: 2 })), 'overflow retains its error through escalation').rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  expect(Date.now() - started, 'overflow has the same termination bound').toBeLessThan(5000);
});

it('hands the signal of the call to the program, and settles when a program that ignores SIGTERM has ended', async () => {
  const pidFile = join(root, 'pid-of-the-call');
  const stubborn = standIn('claude-stubborn', `trap '' TERM\necho $$ > '${pidFile}.new' && mv '${pidFile}.new' '${pidFile}'\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done`);
  const inputFile = join(root, 'p7.txt');
  writeFileSync(inputFile, 'x');
  const controller = new AbortController();
  // The time limit ends the program too when the signal does not reach it.
  const work = hostToolsProcess(() => stubborn)(call(inputFile, { signal: controller.signal, timeoutMs: 6_000 })).catch((reason: unknown) => reason);
  while (!existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 10));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const aborted = Date.now();
  controller.abort();
  const error = await work;
  expect(error, 'the run ends as cancelled').toMatchObject({ code: 'ABORT_ERR' });
  expect(Date.now() - aborted, 'the wait is the grace before the kill and little more').toBeLessThan(KILL_GRACE_MS + 2_000);
  expect(() => process.kill(pid, 0), 'the program has ended when the run settles').toThrow();
}, 15_000);

it.each(['timeout', 'abort', 'output'])('ends a TERM-ignoring process before settling: %s', async kind => {
  const { runUntilEnded } = await import('./summaryProcess');
  const pidFile = join(root, `pid-${kind}`);
  const program = standIn(`ignore-${kind}`, `trap '' TERM\necho $$ > '${pidFile}'\n${kind === 'output' ? "printf '%02048d' 0\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done" : 'for remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done'}`);
  const controller = new AbortController();
  const ready = () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '';
  // On a busy machine a short limit can end the program before it ignores TERM; it then starts again with a longer one.
  let work!: Promise<unknown>;
  for (let timeout = 100; !ready(); timeout *= 4) {
    let settled = false;
    work = runUntilEnded(program, [], { env: {}, maxBuffer: 1024, ...(kind === 'timeout' ? { timeout } : {}), signal: controller.signal }).catch(error => error);
    void work.then(() => { settled = true; });
    while (!ready() && !settled) await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (kind === 'abort') controller.abort();
  const pid = Number(readFileSync(pidFile, 'utf8'));
  let rescued = false;
  const rescue = setTimeout(() => { rescued = true; try { process.kill(pid, 'SIGKILL'); } catch {} }, 4000);
  const error = await work;
  clearTimeout(rescue);
  let alive = false;
  try { process.kill(pid, 0); alive = true; process.kill(pid, 'SIGKILL'); } catch {}
  expect(alive, 'the process ends without test cleanup').toBe(false);
  expect(rescued, 'the process ends within its grace').toBe(false);
  expect(() => process.kill(pid, 0), 'the started process has ended before settlement').toThrow();
  expect(error, 'ending preserves its error form').toMatchObject(kind === 'abort' ? { code: 'ABORT_ERR' } : kind === 'output' ? { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' } : { killed: true });
}, 30_000);

it('closes inherited output streams at the grace limit', async () => {
  const { runUntilEnded, KILL_GRACE_MS } = await import('./summaryProcess');
  const program = standIn('held-output', 'sleep 3 &\nexit 0');
  const start = Date.now();
  await runUntilEnded(program, [], { env: {}, maxBuffer: 1024, timeout: 50 }).catch(() => undefined);
  expect(Date.now() - start, 'open output cannot extend the grace').toBeLessThan(KILL_GRACE_MS + 800);
  await new Promise(resolve => setTimeout(resolve, 1100));
}, 6000);

it('starts nothing for an aborted signal', async () => {
  const { runUntilEnded } = await import('./summaryProcess');
  const marker = join(root, 'pre-abort'); const executable = standIn('pre-aborted', `echo started > '${marker}'`);
  const controller = new AbortController(); controller.abort();
  await expect(runUntilEnded(executable, [], { env: {}, maxBuffer: 1024, signal: controller.signal }), 'abort keeps its code and output').rejects.toMatchObject({ code: 'ABORT_ERR', stdout: '', stderr: '' });
  expect(existsSync(marker), 'no program starts').toBe(false);
});
it('keeps a TERM envelope and the timeout error after status zero', async () => {
  const { runUntilEnded } = await import('./summaryProcess');
  const executable = standIn('term-envelope', `trap 'printf envelope; exit 0' TERM\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done`);
  const started = Date.now();
  await expect(runUntilEnded(executable, [], { env: {}, maxBuffer: 1024, timeout: 100 }), 'timeout wins a clean exit and retains stdout').rejects.toMatchObject({ killed: true, stdout: 'envelope' });
  expect(Date.now() - started, 'cooperative process ends before the kill grace').toBeLessThan(1500);
});
