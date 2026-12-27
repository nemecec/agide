// Container only: these tests create repositories and start git and the fake gh executable.
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuardedGit, ReviewGitError, worktreeGitDir } from '../review/capture/guardedGit';
import { createRepositoryWithRemote, git } from '../tasks/fixtures/gitRepo';
import { installFakeGh, samplePullRequest } from '../tasks/fixtures/fakeGh';
import { GhPullRequestReader, type PullRequestState } from '../tasks/GhPullRequestReader';
import type { TaskStartRecord } from '../tasks/types';
import type { NodeId } from '../tree/types';
import type { SessionId } from '../session/types';
import { IGNORED_MAX, REMOVE_TIMEOUT_MS, Worktrees } from './checks';
import { PullRequests } from './pullRequests';
import type { WorktreeCheckOptions, WorktreeFacts } from './types';

const roots: string[] = [];
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'janitor-home-'));
  roots.push(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function rig(reftable = false) {
  const repo = createRepositoryWithRemote();
  roots.push(repo.root);
  if (reftable) {
    rmSync(join(repo.repo, '.git', 'logs'), { recursive: true, force: true });
    git(repo.repo, 'refs', 'migrate', '--ref-format=reftable');
  }
  const path = join(repo.root, 'worktree');
  git(repo.repo, 'worktree', 'add', '-b', 'task', path, repo.mainCommit);
  const task: TaskStartRecord = {
    folderId: 'task' as NodeId, sessionId: 'task-session' as SessionId, sourceKind: 'pull-request', sourceRef: 'acme/app#1',
    repoPath: repo.repo, worktreePath: path, branch: 'task', base: repo.mainCommit,
    permissionMode: 'default', createdAt: new Date().toISOString(),
  };
  const pull: PullRequestState = { state: 'MERGED', headRefOid: repo.mainCommit, mergedAt: '2026-01-01T00:00:00Z' };
  const reads = { read: vi.fn(async (): Promise<PullRequestState | 'later' | undefined> => pull) };
  const worktrees = new Worktrees({ now: () => new Date() });
  return { ...repo, path, task, pull, reads, worktrees, options: { reads } satisfies WorktreeCheckOptions };
}
type Rig = ReturnType<typeof rig>;

const checkedHeads = new WeakMap<WorktreeFacts, string>();

async function facts(r: Rig, task = r.task, options = r.options): Promise<WorktreeFacts> {
  const result = await r.worktrees.check(task, options);
  expect(result.ok, 'the fixture passes the initial worktree checks').toBe(true);
  if (!result.ok) throw new Error(`Fixture kept: ${result.check}`);
  checkedHeads.set(result.worktree, result.head);
  return result.worktree;
}
function commit(r: Rig, name = 'new-work'): string {
  writeFileSync(join(r.path, name), name);
  git(r.path, 'add', name);
  git(r.path, 'commit', '-m', name);
  return git(r.path, 'rev-parse', 'HEAD');
}
function ignore(r: Rig, patterns = 'ignored/\n*.ignored\n'): void {
  writeFileSync(join(r.repo, '.git', 'info', 'exclude'), patterns);
}
async function ignored(r: Rig): Promise<void> {
  ignore(r);
  mkdirSync(join(r.path, 'ignored'));
  writeFileSync(join(r.path, 'ignored', 'data'), 'saved');
  await delay(10);
}
async function gitDir(r: Rig): Promise<string> {
  return worktreeGitDir(r.path, await GuardedGit.commonDirOf(r.repo));
}
function intercept(action: (args: readonly string[], git: GuardedGit) => Promise<void> | void): void {
  const original = GuardedGit.prototype.text;
  vi.spyOn(GuardedGit.prototype, 'text').mockImplementation(async function (this: GuardedGit, args, options) {
    await action(args, this);
    return original.call(this, args, options);
  });
}

it('checks, removes and deletes a merged branch through guarded calls', async () => {
  const r = rig();
  const calls = vi.spyOn(GuardedGit.prototype, 'text');
  const expected = await facts(r);
  expect(expected, 'the card identifies the worktree and merged branch').toMatchObject({ path: r.path, branch: 'task', deletesBranch: true, ignored: [], mergedAt: r.pull.mergedAt });
  const identity = JSON.parse(expected.identity) as string[][];
  expect(identity.map((part) => part[0]), 'identity includes canonical worktree and git-directory paths').toEqual([realpathSync(r.path), await gitDir(r)]);
  expect(identity[0]?.[2], 'inode values retain bigint precision').toBe(String(lstatSync(r.path, { bigint: true }).ino));
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  expect(existsSync(r.path), 'the approved worktree is removed').toBe(false);
  expect(await r.worktrees.deleteBranch(r.task, 'task', r.mainCommit), 'a merged unchanged branch is deleted').toBe(true);
  expect(git(r.repo, 'branch', '--list', 'task'), 'the deleted branch has no ref').toBe('');
  expect(calls.mock.calls.filter(([args]) => args[0] === 'status'), 'listings before and after each walk use the guarded runner').toHaveLength(4);
  expect(calls.mock.calls.some(([args]) => args.includes('fetch') || args.includes('stash')), 'cleanup makes no fetch or stash call').toBe(false);
  expect(calls.mock.calls.find(([args]) => args.includes('remove'))?.[0], 'removal requests untracked files and no force option').toEqual(['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', '--', r.path]);
});

it.each(['changed', 'untracked', 'untracked-config', 'skip-worktree', 'assume-unchanged', 'symlink'])('keeps %s work under the clean check', async (kind) => {
  const r = rig();
  let task = r.task;
  if (kind === 'changed') writeFileSync(join(r.path, 'README.md'), 'changed');
  if (kind.startsWith('untracked')) {
    writeFileSync(join(r.path, 'untracked'), 'saved');
    if (kind === 'untracked-config') git(r.repo, 'config', 'status.showUntrackedFiles', 'no');
  }
  if (kind === 'skip-worktree' || kind === 'assume-unchanged') {
    git(r.path, 'update-index', `--${kind}`, 'README.md');
    writeFileSync(join(r.path, 'README.md'), 'hidden changes');
  }
  if (kind === 'symlink') {
    const link = join(r.root, 'worktree-link');
    symlinkSync(r.path, link);
    task = { ...task, worktreePath: link };
  }
  expect(await r.worktrees.check(task, r.options), 'changed or hidden work keeps the worktree').toEqual({ ok: false, check: 'clean' });
  expect(existsSync(r.path), 'the worktree is preserved').toBe(true);
});

it('keeps a submodule before inspecting its worktree', async () => {
  const r = rig();
  git(r.path, 'update-index', '--add', '--cacheinfo', `160000,${r.mainCommit},inner`);
  git(r.path, 'commit', '-m', 'gitlink');
  const base = git(r.path, 'rev-parse', 'HEAD');
  expect(await r.worktrees.check({ ...r.task, base }, r.options), 'gitlinks keep the worktree without entering submodules').toEqual({ ok: false, check: 'clean' });
});

it('keeps a listing beyond the ignored-entry limit', async () => {
  const r = rig();
  ignore(r, '*.ignored\n');
  for (let i = 0; i <= IGNORED_MAX; i++) writeFileSync(join(r.path, `${i}.ignored`), '');
  expect(await r.worktrees.check(r.task, r.options), 'a card cannot omit ignored names beyond its capacity').toEqual({ ok: false, check: 'clean' });
});

it('includes every ignored name and removes an unchanged ignored folder', async () => {
  const r = rig();
  await ignored(r);
  for (let i = 0; i < 25; i++) writeFileSync(join(r.path, `${i}.ignored`), 'saved');
  await delay(10);
  const expected = await facts(r);
  expect(expected.ignored, 'the payload includes names beyond the display excerpt').toEqual([...Array.from({ length: 25 }, (_, i) => `${i}.ignored`), 'ignored/'].sort());
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  expect(existsSync(r.path), 'approved unchanged ignored contents go with the worktree').toBe(false);
});

it.each(['locked', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG', 'detached', 'MERGE_AUTOSTASH'])('keeps %s with an otherwise empty status', async (kind) => {
  const r = rig();
  const directory = await gitDir(r);
  if (kind === 'detached') git(r.path, 'checkout', '--detach');
  else if (kind === 'MERGE_AUTOSTASH') git(r.path, 'update-ref', kind, r.mainCommit);
  else if (['rebase-merge', 'rebase-apply', 'sequencer'].includes(kind)) {
    mkdirSync(join(directory, kind));
    writeFileSync(join(directory, kind, 'autostash'), r.mainCommit);
  } else writeFileSync(join(directory, kind), r.mainCommit);
  expect(await r.worktrees.check(r.task, r.options), 'unfinished operations and detached heads keep their commits').toEqual({ ok: false, check: 'branch' });
});

for (const kind of ['MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) it(`keeps a reftable ${kind} without an operation file`, async (context) => {
  let r: Rig;
  try {
    r = rig(true);
  } catch (error) {
    if (!/unknown.*(?:option|format|subcommand)|not supported|does not support|usage: git refs/i.test(String(error))) throw error;
    context.skip('The container Git does not support migrating this fixture to reftable');
    return;
  }
  git(r.path, 'update-ref', kind, r.mainCommit);
  expect(existsSync(join(await gitDir(r), kind)), 'reftable stores the operation as a ref').toBe(false);
  expect(await r.worktrees.check(r.task, r.options), 'the ref check preserves reftable operation state').toEqual({ ok: false, check: 'branch' });
});

it.each(['refs/worktree/keep', 'refs/bisect/keep', 'refs/rewritten/keep'])('keeps a commit held only by %s', async (ref) => {
  const r = rig();
  const head = commit(r);
  git(r.path, 'update-ref', ref, head);
  git(r.path, 'reset', '--keep', r.mainCommit);
  expect(await r.worktrees.check(r.task, r.options), 'worktree-only refs keep the directory that holds them').toEqual({ ok: false, check: 'branch' });
  expect(git(r.path, 'rev-parse', ref), 'the local ref retains its commit').toBe(head);
});

it.each(['repository', 'linked-worktree', 'bare'])('keeps an ignored %s', async (kind) => {
  const r = rig();
  ignore(r);
  const path = join(r.path, 'ignored');
  if (kind === 'linked-worktree') git(r.repo, 'worktree', 'add', '-b', 'inner', path, r.mainCommit);
  else {
    mkdirSync(path);
    if (kind === 'bare') git(path, 'init', '--bare');
    else {
      git(path, 'init');
      writeFileSync(join(path, 'saved'), 'saved');
      git(path, 'add', '.');
      git(path, 'commit', '-m', 'inner');
    }
  }
  expect(await r.worktrees.check(r.task, r.options), 'ignored repositories cannot go with a worktree').toEqual({ ok: false, check: 'clean' });
  expect(existsSync(path), 'the inner repository is preserved').toBe(true);
});

it('keeps an unpushed head but accepts a remote-tracking branch for a prompt task', async () => {
  const r = rig();
  const head = commit(r);
  expect(await r.worktrees.check(r.task, r.options), 'a pull request does not hold a different head').toEqual({ ok: false, check: 'pushed' });
  const task = { ...r.task, sourceKind: 'prompt' as const };
  expect(await r.worktrees.check(task, r.options), 'a prompt task needs a base or a containing remote ref').toEqual({ ok: false, check: 'pushed' });
  git(r.repo, 'update-ref', 'refs/remotes/origin/task', head);
  const expected = await facts(r, task);
  expect(expected.deletesBranch, 'a prompt task keeps its branch').toBe(false);
});

it('accepts a review base when the pull request has advanced', async () => {
  const r = rig();
  r.reads.read.mockResolvedValue({ ...r.pull, headRefOid: r.pullCommit });
  expect((await facts(r)).deletesBranch, 'the original review base is held by the task record').toBe(true);
});

it.each(['OPEN', 'CLOSED', 'missing-date', 'recent', 'failed'])('keeps an unmerged worktree for %s', async (state) => {
  const r = rig();
  const pull = state === 'failed' ? undefined : state === 'missing-date' ? { state: 'MERGED', headRefOid: r.mainCommit } : { ...r.pull, state: state === 'recent' ? 'MERGED' : state, mergedAt: state === 'recent' ? '2026-02-01T00:00:00Z' : r.pull.mergedAt! };
  r.reads.read.mockResolvedValue(pull);
  expect(await r.worktrees.check(r.task, { ...r.options, mergedBefore: '2026-01-02T00:00:00Z' }), 'merge eligibility is required for a merged-worktree rule').toEqual({ ok: false, check: 'merged' });
  const expected = await facts(r);
  expect(expected.deletesBranch, 'a finished task deletes only a proven merged branch').toBe(state === 'recent');
});

it('keeps the branch of an open pull request even when main contains it', async () => {
  const r = rig();
  r.reads.read.mockResolvedValue({ ...r.pull, state: 'OPEN' });
  const expected = await facts(r);
  expect(expected.deletesBranch, 'an OPEN response cannot authorize branch deletion through mergedAt').toBe(false);
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  expect(git(r.repo, 'rev-parse', 'refs/heads/task'), 'the unmerged branch remains after worktree removal').toBe(r.mainCommit);
});

it('keeps both branches when the worktree switches away from the task branch', async () => {
  const r = rig();
  git(r.path, 'checkout', '-b', 'other');
  const expected = await facts(r);
  expect(expected.deletesBranch, 'a different branch is not approved for deletion').toBe(false);
  expect(await r.worktrees.check(r.task, { ...r.options, mergedBefore: '2026-02-01T00:00:00Z' }), 'merged-worktree requires the recorded branch').toEqual({ ok: false, check: 'merged' });
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  expect(git(r.repo, 'branch', '--list', 'task', 'other').split('\n').map((line) => line.trim()).sort(), 'both branch refs survive').toEqual(['other', 'task']);
});

it.each([undefined, '2026-02-01T00:00:00Z'])('defers a pull request with no turn for cutoff %s', async (mergedBefore) => {
  const r = rig();
  r.reads.read.mockResolvedValue('later');
  expect(await r.worktrees.check(r.task, { ...r.options, ...(mergedBefore === undefined ? {} : { mergedBefore }) }), 'both task subjects wait for a pull request turn').toEqual({ ok: false, check: 'merged' });
});

it('keeps a merged-worktree when gh is signed out', async () => {
  const r = rig();
  const gh = installFakeGh({ error: 'Please run gh auth login' });
  roots.push(gh.dir);
  const reader = new GhPullRequestReader({ env: () => ({ ...process.env, ...gh.env, PATH: gh.path }), executable: join(gh.dir, 'bin', 'gh') });
  const reads = new PullRequests({ reader, now: () => new Date() }).fresh();
  expect(await r.worktrees.check(r.task, { reads, mergedBefore: '2026-02-01T00:00:00Z' }), 'a failed GitHub read provides no merge evidence').toEqual({ ok: false, check: 'merged' });
});

it('reads merged state with fake gh before cleanup', async () => {
  const r = rig();
  const gh = installFakeGh({ pr: samplePullRequest({ ...r.pull }) });
  roots.push(gh.dir);
  const reader = new GhPullRequestReader({ env: () => ({ ...process.env, ...gh.env, PATH: gh.path }), executable: join(gh.dir, 'bin', 'gh') });
  const result = await r.worktrees.check(r.task, { reads: new PullRequests({ reader, now: () => new Date() }).fresh(), mergedBefore: '2026-02-01T00:00:00Z' });
  expect(result.ok, 'a merged GitHub answer supports the worktree check').toBe(true);
});

it.each(['new-name', 'nested-new', 'nested-change', 'nested-remove', 'beyond-excerpt'])('preserves %s ignored work arriving after the check', async (kind) => {
  const r = rig();
  await ignored(r);
  for (let i = 0; i < 25; i++) writeFileSync(join(r.path, `${i}.ignored`), 'original');
  await delay(10);
  const expected = await facts(r);
  await delay(10);
  if (kind === 'new-name') writeFileSync(join(r.path, 'late.ignored'), 'late');
  if (kind === 'nested-new') writeFileSync(join(r.path, 'ignored', 'new'), 'late');
  if (kind === 'nested-change') writeFileSync(join(r.path, 'ignored', 'data'), 'late');
  if (kind === 'nested-remove') rmSync(join(r.path, 'ignored', 'data'));
  if (kind === 'beyond-excerpt') writeFileSync(join(r.path, expected.ignored[24]!), 'late');
  await expect(r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!), 'a changed ignored listing or contents prevents removal').rejects.toThrow();
  expect(existsSync(r.path), 'the worktree remains after a rejected removal').toBe(true);
  if (kind === 'new-name') expect(readFileSync(join(r.path, 'late.ignored'), 'utf8'), 'the new ignored file is preserved').toBe('late');
});

it.each(['new', 'changed'])('preserves ignored data %s at the final-walk barrier', async (kind) => {
  const r = rig();
  await ignored(r);
  const expected = await facts(r);
  await delay(10);
  let reached = false;
  intercept((args) => {
    if (args[0] !== 'status' || reached) return;
    reached = true;
    writeFileSync(join(r.path, 'ignored', kind === 'new' ? 'late' : 'data'), 'late work');
  });
  await expect(r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!), 'the final walk observes work after the earlier check').rejects.toThrow('changed after the card');
  expect(reached, 'the barrier executes during removal').toBe(true);
  expect(readFileSync(join(r.path, 'ignored', kind === 'new' ? 'late' : 'data'), 'utf8'), 'late ignored data is preserved').toBe('late work');
});

it.each(['ref', 'unfinished', 'MERGE_AUTOSTASH'])('preserves a late %s before the final branch checks', async (kind) => {
  const r = rig();
  const expected = await facts(r);
  const directory = await gitDir(r);
  const original = r.worktrees.exists.bind(r.worktrees);
  let reached = false;
  vi.spyOn(r.worktrees, 'exists').mockImplementation(async (path) => {
    if (!reached) {
      reached = true;
      if (kind === 'ref') git(r.path, 'update-ref', 'refs/worktree/late', r.mainCommit);
      else if (kind === 'MERGE_AUTOSTASH') git(r.path, 'update-ref', kind, r.mainCommit);
      else writeFileSync(join(directory, 'MERGE_HEAD'), r.mainCommit);
    }
    return original(path);
  });
  await expect(r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!), 'the final branch checks reject late operation state').rejects.toThrow(kind === 'ref' ? 'Worktree refs exist' : 'Unfinished Git operation');
  expect(readFileSync(join(r.path, 'README.md'), 'utf8'), 'worktree files are preserved').toBe('readme\n');
  expect(kind === 'MERGE_AUTOSTASH' ? git(r.path, 'rev-parse', kind) : kind === 'ref' ? git(r.path, 'rev-parse', 'refs/worktree/late') : readFileSync(join(directory, 'MERGE_HEAD'), 'utf8'), 'late operation state retains its commit').toBe(r.mainCommit);
});

it.each(['worktree', 'git-directory'])('rejects a replacement %s at the same path', async (kind) => {
  const r = rig();
  const expected = await facts(r);
  const directory = kind === 'worktree' ? r.path : await gitDir(r);
  const saved = directory + '-saved';
  renameSync(directory, saved);
  cpSync(saved, directory, { recursive: true });
  const replacement = await facts(r);
  expect(replacement.identity, 'both directory identities distinguish a same-path replacement').not.toBe(expected.identity);
  await expect(r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!), 'identity mismatch prevents removal of replacement work').rejects.toThrow('identity changed');
  expect(readFileSync(join(r.path, 'README.md'), 'utf8'), 'replacement working files are preserved').toBe('readme\n');
  expect(existsSync(join(await gitDir(r), 'HEAD')), 'replacement registration files are preserved').toBe(true);
});

it('revalidates registration after the final ref check', async () => {
  const r = rig();
  const expected = await facts(r);
  const directory = await gitDir(r);
  intercept((args) => {
    if (args[0] === 'for-each-ref') writeFileSync(join(directory, 'gitdir'), join(r.repo, '.git'));
  });
  await expect(r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!), 'a changed registration cannot authorize removal').rejects.toThrow('the .git file of the worktree points to a directory registered for another worktree');
  expect(existsSync(r.path), 'the worktree survives a mismatched back pointer').toBe(true);
});

it('retains a squash-merged branch without an upstream', async () => {
  const r = rig();
  const head = commit(r);
  git(r.repo, 'merge', '--squash', 'task');
  git(r.repo, 'commit', '-m', 'squashed');
  r.reads.read.mockResolvedValue({ ...r.pull, headRefOid: head });
  const expected = await facts(r);
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  await expect(r.worktrees.deleteBranch(r.task, 'task', head), 'safe deletion refuses a branch absent from the main history').rejects.toBeInstanceOf(ReviewGitError);
  expect(git(r.repo, 'rev-parse', 'refs/heads/task'), 'squashed commits retain their branch').toBe(head);
});

it('keeps a branch checked out in another worktree', async () => {
  const r = rig();
  const expected = await facts(r);
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  const other = join(r.root, 'other');
  git(r.repo, 'worktree', 'add', other, 'task');
  await expect(r.worktrees.deleteBranch(r.task, 'task', r.mainCommit), 'git refuses deletion of a checked-out branch').rejects.toBeInstanceOf(ReviewGitError);
  expect(existsSync(other), 'the other checkout remains intact').toBe(true);
});

it('keeps a changed branch tip even when git would safely delete it', async () => {
  const r = rig();
  const expected = await facts(r);
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  writeFileSync(join(r.repo, 'main-work'), 'main');
  git(r.repo, 'add', '.');
  git(r.repo, 'commit', '-m', 'main work');
  const replacement = git(r.repo, 'rev-parse', 'HEAD');
  git(r.repo, 'update-ref', 'refs/heads/task', replacement);
  expect(await r.worktrees.deleteBranch(r.task, 'task', r.mainCommit), 'the branch must equal the approval-time head').toBe(false);
  expect(git(r.repo, 'rev-parse', 'refs/heads/task'), 'the replacement branch stays').toBe(replacement);
});

it('forwards the removal timeout to the guarded worktree', async () => {
  const r = rig();
  const expected = await facts(r);
  const open = vi.spyOn(GuardedGit, 'open');
  await r.worktrees.remove(r.task, expected, () => true, checkedHeads.get(expected)!);
  expect(open, 'removal binds the worktree and the full removal timeout').toHaveBeenCalledWith(expect.any(String), { workTree: r.path, timeoutMs: REMOVE_TIMEOUT_MS });
});

it.each(['fulfilled', 'rejected'])('stops after a %s wait when closed', async (outcome) => {
  const r = rig();
  const expected = await facts(r);
  let open = true;
  const original = GuardedGit.prototype.text;
  const calls = vi.spyOn(GuardedGit.prototype, 'text').mockImplementation(async function (this: GuardedGit, args, options) {
    if (args[0] === 'status') {
      const answer = await original.call(this, args, options);
      open = false;
      if (outcome === 'rejected') throw new Error('failed after closure');
      return answer;
    }
    return original.call(this, args, options);
  });
  await expect(r.worktrees.remove(r.task, expected, () => open, checkedHeads.get(expected)!), 'closure supersedes the completed or failed wait').rejects.toThrow('Janitor stopped');
  expect(calls.mock.calls.map(([args]) => args[0]), 'no operation follows a closed status read').toEqual(['status']);
  expect(existsSync(r.path), 'closure preserves the worktree').toBe(true);
});

it.each([['removal of the worktree', 'worktree'], ['deletion of the branch', 'branch']])('starts no %s when it is stopped while Git prepares the call', async (_what, command) => {
  const r = rig();
  const expected = await facts(r);
  const head = checkedHeads.get(expected)!;
  let open = true;
  if (command === 'branch') await r.worktrees.remove(r.task, expected, () => true, head);
  intercept((args) => { if (args.includes(command) && (args.includes('remove') || args.includes('-d'))) open = false; });
  const run = command === 'branch' ? r.worktrees.deleteBranch(r.task, 'task', head, () => open) : r.worktrees.remove(r.task, expected, () => open, head);
  await expect(run, 'the stop reaches the prepared call').rejects.toThrow('Janitor stopped');
  expect(open, 'the call was reached').toBe(false);
  expect(existsSync(r.path), 'the worktree stays unless it went before').toBe(command === 'worktree');
  expect(git(r.repo, 'branch', '--list', 'task'), 'the branch stays').not.toBe('');
});

it('gives the reason of Git when a started removal fails after a stop', async () => {
  const r = rig();
  const expected = await facts(r);
  let open = true;
  intercept((args) => { if (args.includes('remove')) { open = false; throw new Error('failed to delete'); } });
  await expect(r.worktrees.remove(r.task, expected, () => open, checkedHeads.get(expected)!), 'the failure of Git is not hidden by the stop').rejects.toThrow('failed to delete');
});

it('keeps failures under the check in progress and treats only ENOENT as missing', async () => {
  const r = rig();
  expect(await r.worktrees.exists(join(r.path, 'missing')), 'ENOENT means absent').toBe(false);
  await expect(r.worktrees.exists(join(r.path, 'README.md', 'child')), 'ENOTDIR is not an absent directory').rejects.toMatchObject({ code: 'ENOTDIR' });
  intercept((args) => {
    if (args[0] === 'rev-parse' && args.includes('MERGE_AUTOSTASH')) throw new ReviewGitError('failed', '', 128);
  });
  expect(await r.worktrees.check(r.task, r.options), 'unexpected ref failures keep the branch').toEqual({ ok: false, check: 'branch' });
});


it('excludes mutable directory timestamps from identity', async () => {
  const r = rig();
  const expected = await facts(r);
  writeFileSync(join(await gitDir(r), 'metadata'), 'updated metadata');
  expect((await facts(r)).identity, 'directory ctime changes do not replace its identity').toBe(expected.identity);
});

it.each(['tracked-repository', 'git-only', 'submodule-file'])('keeps a %s both at check and after the card', async (kind) => {
  const r = rig();
  const inner = join(r.path, 'inner');
  mkdirSync(inner);
  writeFileSync(join(inner, 'tracked'), 'saved');
  git(r.path, 'add', '.');
  git(r.path, 'commit', '-m', 'tracked folder');
  const head = git(r.path, 'rev-parse', 'HEAD');
  r.task = { ...r.task, base: head };
  const expected = await facts(r);
  if (kind === 'tracked-repository') {
    git(inner, 'init');
    git(inner, 'add', '.');
    git(inner, 'commit', '-m', 'inner history');
    writeFileSync(join(inner, 'tracked'), 'stashed work');
    git(inner, 'stash', 'push');
  } else if (kind === 'git-only') {
    mkdirSync(join(r.path, 'untracked', '.git'), { recursive: true });
  } else {
    const metadata = join(r.repo, '.git', 'modules', 'inner');
    mkdirSync(metadata, { recursive: true });
    git(metadata, 'init', '--bare');
    writeFileSync(join(inner, '.git'), `gitdir: ${metadata}\n`);
  }
  expect(git(r.path, 'status', '--porcelain'), 'outer git reports no changes for the nested metadata').toBe('');
  expect(await r.worktrees.check(r.task, r.options), 'nested metadata keeps the initial match').toEqual({ ok: false, check: 'clean' });
  await expect(r.worktrees.remove(r.task, expected, () => true, head), 'the final walk preserves metadata arriving after the card').rejects.toThrow('repository');
  expect(existsSync(r.path), 'the outer worktree survives').toBe(true);
  if (kind === 'tracked-repository') {
    expect(git(inner, 'rev-parse', 'HEAD'), 'the nested commit survives').toMatch(/^[a-f0-9]+$/);
    expect(git(inner, 'stash', 'show', '-p'), 'the nested stash survives').toContain('stashed work');
  }
});

it.each(['detach', 'detach-clean', 'branch', 'commit', 'skip-worktree', 'assume-unchanged', 'gitlink'])('rejects a late %s before removal', async (kind) => {
  const r = rig();
  const expected = await facts(r);
  if (kind.startsWith('detach')) {
    git(r.path, 'checkout', '--detach');
    if (kind === 'detach') commit(r);
  }
  if (kind === 'branch') git(r.path, 'checkout', '-b', 'other');
  if (kind === 'commit') commit(r);
  if (kind === 'skip-worktree' || kind === 'assume-unchanged') {
    git(r.path, 'update-index', `--${kind}`, 'README.md');
    writeFileSync(join(r.path, 'README.md'), 'hidden late work');
  }
  if (kind === 'gitlink') {
    // Inject after status so git's dirty-index check cannot mask the final gitlink guard.
    intercept((args) => {
      if (args[0] === 'for-each-ref') git(r.path, 'update-index', '--add', '--cacheinfo', `160000,${r.mainCommit},inner`);
    });
  }
  const calls = vi.spyOn(GuardedGit.prototype, 'text');
  await expect(r.worktrees.remove(r.task, expected, () => true, r.mainCommit), 'late head and index changes stop removal').rejects.toThrow();
  expect(calls.mock.calls.some(([args]) => args.includes('remove')), 'the removal command is never started').toBe(false);
  expect(existsSync(r.path), 'the changed worktree survives').toBe(true);
});

it('keeps a directory that cannot be emptied in both checks', async () => {
  const r = rig();
  await ignored(r);
  const expected = await facts(r);
  const dir = join(r.path, 'ignored');
  chmodSync(dir, 0o555);
  try {
    expect(await r.worktrees.check(r.task, r.options), 'unwritable ignored folders keep the match').toEqual({ ok: false, check: 'clean' });
    await expect(r.worktrees.remove(r.task, { ...expected, listedAt: new Date(Date.now() + 1000).toISOString() }, () => true, r.mainCommit), 'unwritable folders stop removal before git').rejects.toThrow('not writable or searchable');
    expect(existsSync(r.path), 'the worktree survives').toBe(true);
  } finally {
    chmodSync(dir, 0o755);
  }
});

it.each(['check', 'remove'] as const)('keeps an ignored file added in a tracked folder during %s', async operation => {
  const r = rig();
  mkdirSync(join(r.path, 'src'));
  writeFileSync(join(r.path, 'src', 'tracked'), 'tracked');
  git(r.path, 'add', 'src/tracked');
  git(r.path, 'commit', '-m', 'tracked folder');
  const head = git(r.path, 'rev-parse', 'HEAD');
  r.task = { ...r.task, base: head };
  ignore(r, '*.log\n');
  const expected = await facts(r);
  const original = GuardedGit.prototype.text;
  let reached = false;
  const calls = vi.spyOn(GuardedGit.prototype, 'text').mockImplementation(async function (this: GuardedGit, args, options) {
    const result = await original.call(this, args, options);
    if (args[0] === 'status' && !reached) {
      reached = true;
      writeFileSync(join(r.path, 'src', 'new.log'), 'late ignored data');
    }
    return result;
  });
  if (operation === 'check') {
    expect(await r.worktrees.check(r.task, r.options), 'the second listing rejects a new ignored entry').toEqual({ ok: false, check: 'clean' });
  } else {
    await expect(r.worktrees.remove(r.task, expected, () => true, head), 'the second listing protects data absent from the card').rejects.toThrow('ignored files changed');
  }
  expect(reached, 'the file arrives after the first listing').toBe(true);
  expect(calls.mock.calls.some(([args]) => args.includes('remove')), 'git removal never starts').toBe(false);
  expect(readFileSync(join(r.path, 'src', 'new.log'), 'utf8'), 'late ignored content remains').toBe('late ignored data');
});
