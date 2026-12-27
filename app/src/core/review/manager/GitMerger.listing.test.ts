import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { GitSettingsError, hostGit } from '../../isolation/hostGit';
import { GitMerger } from './GitMerger';

vi.mock('../../isolation/hostGit', async (original) => ({ ...await original<typeof import('../../isolation/hostGit')>(), hostGit: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it('reports a settings listing failure before running another merge step', async () => {
  vi.mocked(hostGit).mockRejectedValue(new GitSettingsError('fatal: unreadable configuration\n'));
  const result = await new GitMerger(() => ({})).merge({ repoPath: '/repository', commonDir: '/repository/.git', target: 'main', goal: 'goal', steps: [], dryRun: false });
  expect(result).toEqual({ ok: false, from: '', why: 'the filter and merge drivers of the repository could not be listed: fatal: unreadable configuration' });
  expect(hostGit).toHaveBeenCalledTimes(1);
});

it.each([0, 1, 2, 3])('keeps the settings failure reason at merge step %s', async (step) => {
  const replies = ['', 'a'.repeat(40), ''];
  for (const stdout of replies.slice(0, step)) vi.mocked(hostGit).mockResolvedValueOnce({ stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
  vi.mocked(hostGit).mockRejectedValue(new GitSettingsError('fatal: unreadable configuration'));
  const result = await new GitMerger(() => ({})).merge({ repoPath: '/repository', commonDir: '/repository/.git', target: 'main', goal: 'goal', steps: [], dryRun: false });
  expect(result).toMatchObject({ ok: false, why: expect.stringContaining('the filter and merge drivers of the repository could not be listed: fatal: unreadable configuration') });
  expect(hostGit).toHaveBeenCalledTimes(step + 1);
});

it.each([
  ['the listing before the move fails', 0, new GitSettingsError('fatal: unreadable configuration'), { ok: false, why: 'the filter and merge drivers of the repository could not be listed: fatal: unreadable configuration' }],
  ['git refuses the move', 0, Object.assign(new Error('exit 128'), { code: 128, stderr: Buffer.from('fatal: Not possible to fast-forward') }), { ok: false, why: 'main moved meanwhile: fatal: Not possible to fast-forward' }],
  ['the commit is not on the branch', 1, Object.assign(new Error('exit 1'), { code: 1, stderr: Buffer.alloc(0) }), { ok: false, why: expect.stringContaining('git merge reported success, but main does not contain the merged commit') as unknown }],
  ['the check after the move cannot run', 1, new GitSettingsError('fatal: unreadable configuration'), { ok: true, to: 'a'.repeat(40) }],
])('answers for the checked-out branch when %s', async (_name, done, error, expected) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agide-merger-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  const replies = ['', 'a'.repeat(40), `worktree ${root}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/main\n`, '', ...Array<string>(done).fill('')];
  for (const stdout of replies) vi.mocked(hostGit).mockResolvedValueOnce({ stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
  vi.mocked(hostGit).mockRejectedValueOnce(error);
  const result = await new GitMerger(() => ({})).merge({ repoPath: root, commonDir: join(root, '.git'), target: 'main', goal: 'goal', steps: [], dryRun: false });
  expect(result, 'the answer of the merge').toMatchObject(expected);
  expect(hostGit, 'the steps that ran').toHaveBeenCalledTimes(replies.length + 1);
});
