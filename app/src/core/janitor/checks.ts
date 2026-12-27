import { lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { JanitorCheck } from '../proposals/types';
import { GuardedGit, ReviewGitError, worktreeGitDir } from '../review/capture/guardedGit';
import type { TaskStartRecord } from '../tasks/types';
import { walkWorktree } from './worktreeWalk';
import type { WorktreeCheckOptions, WorktreeFacts, WorktreeLook, WorktreeResult } from './types';

const UNFINISHED = ['locked', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG'] as const;
const UNFINISHED_REFS = ['MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as const;
const OWN_REFS = ['refs/worktree', 'refs/bisect', 'refs/rewritten'] as const;
export const IGNORED_MAX = 10_000;
export const REMOVE_TIMEOUT_MS = 10 * 60_000;

const parts = (text: string): string[] => text.split('\0').filter((entry) => entry !== '');
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);
const onRemote = async (git: GuardedGit, head: string): Promise<boolean> => (await git.text(['branch', '-r', '--contains', head, '--format=%(refname)'])).trim() !== '';

async function names(git: GuardedGit, ref: string): Promise<boolean> {
  try {
    await git.text(['rev-parse', '-q', '--verify', ref]);
    return true;
  } catch (error) {
    if (error instanceof ReviewGitError && error.exitCode === 1) return false;
    throw error;
  }
}

/** The message of an operation that did not start because the app closes or the rule lost its authority. */
export const STOPPED = 'Janitor stopped';

function requireOpen(isOpen: () => boolean): void {
  if (!isOpen()) throw new Error(STOPPED);
}

/** Checks closure on fulfillment and rejection before a further operation can begin. */
async function waiting<T>(operation: Promise<T>, isOpen: () => boolean): Promise<T> {
  try {
    return await operation;
  } finally {
    requireOpen(isOpen);
  }
}

export class Worktrees implements WorktreeLook {
  constructor(private readonly deps: { readonly now: () => Date }) {}

  async exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async check(task: TaskStartRecord, options: WorktreeCheckOptions): Promise<WorktreeResult> {
    let at: JanitorCheck = 'clean';
    const kept = (): WorktreeResult => ({ ok: false, check: at });
    try {
      const path = task.worktreePath!;
      if ((await lstat(path)).isSymbolicLink()) return kept();
      const { git, gitDir } = await this.open(task);
      const identity = await this.identity(path, gitDir);
      if (parts(await git.text(['ls-files', '--stage', '-z'])).some((entry) => entry.startsWith('160000 '))) return kept();
      if (parts(await git.text(['ls-files', '-v', '-z'])).some((entry) => /^[Sa-z]/.test(entry))) return kept();
      const listedAt = this.deps.now().toISOString();
      const ignored = await this.listIgnored(git);
      if (ignored === undefined) return kept();

      at = 'branch';
      const ref = (await git.text(['symbolic-ref', '-q', 'HEAD'])).trim();
      if (!ref.startsWith('refs/heads/')) return kept();

      at = 'pushed';
      const head = (await git.text(['rev-parse', '--verify', 'HEAD'])).trim();
      const fromPull = task.sourceKind === 'pull-request';
      const pull = fromPull ? await options.reads.read(task.sourceRef) : undefined;
      if (pull === 'later') return { ok: false, check: 'merged' };
      const held = head === task.base || (fromPull ? head === pull?.headRefOid : await onRemote(git, head));
      if (!held) return kept();

      at = 'merged';
      const branch = ref.slice('refs/heads/'.length);
      const mergedAt = pull?.state === 'MERGED' && branch === task.branch && (head === pull.headRefOid || head === task.base) ? pull.mergedAt : undefined;
      if (options.mergedBefore !== undefined && !(mergedAt !== undefined && Date.parse(mergedAt) <= Date.parse(options.mergedBefore))) return kept();

      at = 'clean';
      await walkWorktree(path, ignored, options.unchangedSince === undefined ? {} : { unchangedSince: options.unchangedSince });
      const afterWalk = await this.listIgnored(git);
      if (afterWalk === undefined || !same(afterWalk, ignored)) return kept();
      at = 'branch';
      for (const name of UNFINISHED) if (await this.exists(join(gitDir, name))) return kept();
      for (const name of UNFINISHED_REFS) if (await names(git, name)) return kept();
      if ((await git.text(['for-each-ref', ...OWN_REFS])).trim() !== '') return kept();
      return { ok: true, head, worktree: { path, identity, branch, deletesBranch: mergedAt !== undefined, ...(mergedAt === undefined ? {} : { mergedAt }), ignored, listedAt } };
    } catch {
      return kept();
    }
  }

  /** The final checks of data that git does not protect, immediately before removal. */
  async remove(task: TaskStartRecord, expected: WorktreeFacts, isOpen: () => boolean, expectedHead: string): Promise<void> {
    requireOpen(isOpen);
    const { git, gitDir } = await waiting(this.open(task, REMOVE_TIMEOUT_MS, isOpen), isOpen);
    const ignored = await waiting(this.listIgnored(git), isOpen);
    if (ignored === undefined || !same(ignored, expected.ignored)) throw new Error('The ignored files changed');
    await waiting(walkWorktree(expected.path, expected.ignored, { unchangedSince: expected.listedAt }), isOpen);
    const afterWalk = await waiting(this.listIgnored(git), isOpen);
    if (afterWalk === undefined || !same(afterWalk, expected.ignored)) throw new Error('The ignored files changed');
    for (const name of UNFINISHED) {
      const exists = await waiting(this.exists(join(gitDir, name)), isOpen);
      if (exists) throw new Error('Unfinished Git operation');
    }
    for (const name of UNFINISHED_REFS) {
      const exists = await waiting(names(git, name), isOpen);
      if (exists) throw new Error('Unfinished Git operation');
    }
    if ((await waiting(git.text(['for-each-ref', ...OWN_REFS]), isOpen)).trim() !== '') throw new Error('Worktree refs exist');
    const ref = (await waiting(git.text(['symbolic-ref', '-q', 'HEAD']), isOpen)).trim();
    if (ref !== `refs/heads/${expected.branch}`) throw new Error('Worktree branch changed');
    const head = (await waiting(git.text(['rev-parse', '--verify', 'HEAD']), isOpen)).trim();
    if (head !== expectedHead) throw new Error('Worktree head changed');
    const flags = parts(await waiting(git.text(['ls-files', '-v', '-z']), isOpen));
    if (flags.some((entry) => /^[Sa-z]/.test(entry))) throw new Error('Hidden index flags exist');
    const staged = parts(await waiting(git.text(['ls-files', '--stage', '-z']), isOpen));
    if (staged.some((entry) => entry.startsWith('160000 '))) throw new Error('Gitlinks exist');
    if (await this.identity(expected.path, gitDir, isOpen) !== expected.identity) throw new Error('Worktree identity changed');
    requireOpen(isOpen);
    // Git's own answer goes to the caller also after a stop: it can end with a part of the folder gone.
    await git.text(['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', '--', task.worktreePath!], { confirm: () => requireOpen(isOpen) });
  }

  /** A changed branch stays; git also refuses unheld commits and a branch used by another worktree. */
  async deleteBranch(task: TaskStartRecord, branch: string, expectedHead: string, isOpen: () => boolean = () => true): Promise<boolean> {
    requireOpen(isOpen);
    const common = await waiting(GuardedGit.commonDirOf(task.repoPath!), isOpen);
    const git = await waiting(GuardedGit.open(common), isOpen);
    const current = (await waiting(git.text(['rev-parse', '--verify', `refs/heads/${branch}`]), isOpen)).trim();
    if (current !== expectedHead) return false;
    await git.text(['branch', '-d', '--', branch], { confirm: () => requireOpen(isOpen) });
    return true;
  }

  private async listIgnored(git: GuardedGit): Promise<string[] | undefined> {
    const entries = parts(await git.text(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=all']));
    if (entries.some((entry) => !entry.startsWith('!! '))) return undefined;
    const ignored = entries.map((entry) => entry.slice(3)).sort();
    return ignored.length > IGNORED_MAX ? undefined : ignored;
  }

  private async open(task: TaskStartRecord, timeoutMs?: number, isOpen: () => boolean = () => true): Promise<{ readonly git: GuardedGit; readonly gitDir: string }> {
    const common = await waiting(GuardedGit.commonDirOf(task.repoPath!), isOpen);
    const gitDir = await waiting(worktreeGitDir(task.worktreePath!, common), isOpen);
    const git = await waiting(GuardedGit.open(gitDir, { workTree: task.worktreePath!, ...(timeoutMs === undefined ? {} : { timeoutMs }) }), isOpen);
    return { git, gitDir };
  }

  private async identity(path: string, gitDir: string, isOpen: () => boolean = () => true): Promise<string> {
    const registered = await waiting(worktreeGitDir(path, dirname(dirname(gitDir))), isOpen);
    if (registered !== gitDir) throw new Error('Worktree registration changed');
    const directories = [];
    for (const directory of [path, gitDir]) {
      const stat = await waiting(lstat(directory, { bigint: true }), isOpen);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Worktree identity is not a directory');
      const canonical = await waiting(realpath(directory), isOpen);
      directories.push([canonical, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
    }
    return JSON.stringify(directories);
  }
}
