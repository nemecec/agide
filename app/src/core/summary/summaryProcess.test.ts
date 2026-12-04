import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostTools, setHostTools } from '../isolation/hostTools';
import { IsolationError } from '../isolation/types';
import { hostToolsProcess } from './summaryProcess';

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
