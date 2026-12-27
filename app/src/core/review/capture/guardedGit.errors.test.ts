import { afterEach, expect, it, vi } from 'vitest';
import { hostGit } from '../../isolation/hostGit';
import { execGit } from './guardedGit';

vi.mock('../../isolation/hostGit', () => ({ hostGit: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it.each(['', 'partial output'])('explains a Git timeout with stderr %j', async (stderr) => {
  vi.mocked(hostGit).mockRejectedValueOnce(Object.assign(new Error('Command failed: git worktree list'), { killed: true, signal: 'SIGTERM', stderr: Buffer.from(stderr) }));
  await expect(execGit(['worktree', 'list'], { env: {}, timeoutMs: 60_000 })).rejects.toMatchObject({ name: 'ReviewGitError', message: 'Git did not answer in time.', stderr });
});

it('keeps the first nonempty error line for a Git exit failure', async () => {
  vi.mocked(hostGit).mockRejectedValueOnce(Object.assign(new Error('Command failed'), { code: 128, stderr: Buffer.from('\n fatal: unreadable repository\nmore') }));
  await expect(execGit(['status'], { env: {}, timeoutMs: 60_000 })).rejects.toMatchObject({ message: 'fatal: unreadable repository', exitCode: 128 });
});

it('keeps the reason of a launch failure', async () => {
  vi.mocked(hostGit).mockRejectedValueOnce(new Error('Git is unavailable'));
  await expect(execGit(['status'], { env: {}, timeoutMs: 60_000 })).rejects.toThrow('Git is unavailable');
});
