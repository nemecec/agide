import { describe, expect, it, vi } from 'vitest';
import { Git } from '../swarm/workspace/git';
import { execFileNoShell, ExecError } from './exec';

describe('ExecError.firstLine', () => {
  it('is the first line that is not a warning or a hint', () => {
    const stderr = "\nwarning: redirecting to https://github.com/acme/new-name/\nhint: a hint\nfatal: couldn't find remote ref refs/pull/9/head\nfatal: another\n";
    expect(new ExecError('Command failed', stderr).firstLine, 'the reason after a warning').toBe("fatal: couldn't find remote ref refs/pull/9/head");
    expect(new ExecError('Command failed', 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n').firstLine, 'the line of ssh before the line of git').toBe('git@github.com: Permission denied (publickey).');
  });

  it('is the warning when there is nothing else, and the message without any output', () => {
    expect(new ExecError('Command failed', '\n warning: only this\n').firstLine, 'a lone warning').toBe('warning: only this');
    expect(new ExecError('Command failed', ' \n').firstLine, 'no output').toBe('Command failed');
  });
});

const host = vi.hoisted(() => ({ execFile: vi.fn((_file: string, _args: readonly string[], _options: unknown, callback: (error: null, stdout: string, stderr: string) => void) => callback(null, 'output', '')) }));
vi.mock('../isolation/hostTools', () => ({ hostTools: () => host }));
const guarded = vi.hoisted(() => ({ run: vi.fn(async (_args: readonly string[], _options: unknown) => ({ stdout: Buffer.from('output'), stderr: Buffer.alloc(0) })) }));
vi.mock('../isolation/hostGit', () => ({ hostGit: guarded.run }));

it('passes the requested output limit to the host executor', async () => {
  await execFileNoShell('git', ['diff'], { env: {}, timeoutMs: 100, maxBuffer: 256 * 1024 * 1024 });
  expect(guarded.run.mock.calls.at(-1)?.[1], 'large git output keeps its configured limit').toMatchObject({ maxBuffer: 256 * 1024 * 1024 });
  await execFileNoShell('git', ['status'], { env: {}, timeoutMs: 100 });
  expect(guarded.run.mock.calls.at(-1)?.[1], 'other calls retain their default limit').toMatchObject({ maxBuffer: 8 * 1024 * 1024 });
});

it('uses the large output limit for swarm git', async () => {
  await new Git().run('/unused', ['diff']);
  expect(guarded.run.mock.calls.at(-1)?.[1], 'swarm git uses the shared executor with its own limit').toMatchObject({ maxBuffer: 256 * 1024 * 1024 });
});
