import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { explain, ownConfiguration } from '../isolation/hostGit';
import { defaultSessionCwd } from '../session/env';
import { ExecError, execFileNoShell, type Exec, type ExecResult } from './exec';
import { remoteFor } from './remotes';
import { TaskStartError, type LeftOut, type WorkingDirectoryManager, type WorktreeInfo, type WorktreeSpec } from './types';

export const GIT_TIMEOUT_MS = 60_000;

/** `--quiet` leaves the reason of a failure on stderr alone; the FETCH_HEAD of the user stays as it is. */
const FETCH = ['fetch', '--quiet', '--no-write-fetch-head'] as const;

/** `~/Agide`, or `AGIDE_TASK_BASE` for tests. Worktrees and source files live below it. */
export function taskBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['AGIDE_TASK_BASE'] || join(env['HOME'] || homedir(), 'Agide');
}

export interface GitManagerOptions {
  /** The directory that holds `worktrees/`. */
  readonly baseDir: string;
  /** The application's data root: no working directory is created inside it. */
  readonly appRoot: string;
  /** The profile's launch environment (its git configuration included). */
  readonly env: () => NodeJS.ProcessEnv;
  /** Repositories the user used before; `findRepository` looks for a remote match among them. */
  readonly knownRepositories: () => readonly string[];
  readonly exec?: Exec;
}

const isWithin = (root: string, path: string): boolean => {
  const from = relative(resolve(root), resolve(path));
  return from === '' || (!from.startsWith('..') && !isAbsolute(from));
};

/**
 * Working directories of tasks (0028 section 10). Every git step runs through `execFile`, in the profile's
 * environment, with a timeout. Values that came from the user or an agent never reach git as options: the base
 * is resolved once to a commit id with `--end-of-options`, branch names are checked, paths follow `--`.
 */
export class GitWorkingDirectoryManager implements WorkingDirectoryManager {
  private readonly created = new Set<string>();

  constructor(private readonly options: GitManagerOptions) {}

  private git(repoPath: string, args: readonly string[]): Promise<ExecResult> {
    return (this.options.exec ?? execFileNoShell)('git', ['-C', repoPath, ...args], { env: this.options.env(), timeoutMs: GIT_TIMEOUT_MS });
  }

  defaultDir(folderId: string): string {
    const dir = defaultSessionCwd(folderId);
    this.guardRoot(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.created.add(resolve(dir));
    return dir;
  }

  createdByApp(dir: string): boolean {
    return this.created.has(resolve(dir));
  }

  async findRepository(owner: string, repo: string): Promise<{ repoPath: string; remote: string } | undefined> {
    for (const repoPath of this.options.knownRepositories()) {
      const remote = await this.remoteOf(repoPath, owner, repo);
      if (remote !== undefined) return { repoPath, remote };
    }
    return undefined;
  }

  /** The remote of the repository that points at `owner/repo`, if it has one. */
  async remoteOf(repoPath: string, owner: string, repo: string): Promise<string | undefined> {
    try {
      return remoteFor((await this.git(repoPath, ['config', '--get-regexp', '^remote\\..*\\.url$'])).stdout, owner, repo);
    } catch {
      return undefined;
    }
  }

  /** The top level of the repository `path` belongs to. */
  async repositoryRoot(path: string): Promise<string> {
    try {
      return (await this.git(path, ['rev-parse', '--show-toplevel'])).stdout.replace(/\n$/, '');
    } catch (error) {
      throw new TaskStartError('no_repository', `${path} is not a git repository (${gitMessage(error)})`);
    }
  }

  /** The text of a file at a revision (branch, remote branch or commit), or `undefined` when there is none. */
  async readFileAtRevision(repoPath: string, revision: string, file: string): Promise<string | undefined> {
    try {
      const commit = await this.resolve(repoPath, revision);
      return (await this.git(repoPath, ['show', `${commit}:${file}`])).stdout;
    } catch {
      return undefined;
    }
  }

  async createWorktree(spec: WorktreeSpec): Promise<WorktreeInfo> {
    const { repoPath, remote, folderId } = spec;
    const warnings: string[] = [];
    const path = join(this.options.baseDir, 'worktrees', `${basename(repoPath)}-${folderId}`);
    this.guardRoot(path);

    // Any other fetch in the repository can overwrite FETCH_HEAD at any time, so a start fetches into a ref of its
    // own. `--no-tags` and the empty refmap keep the fetch from writing tags and remote branches.
    const startRef = `refs/agide/start/${folderId}`;
    let commit: string;
    let branch: string;
    try {
      if (spec.pullRequest !== undefined) {
        await this.step(repoPath, [...FETCH, '--no-tags', '--refmap=', '--', remote, `+refs/pull/${spec.pullRequest}/head:${startRef}`], 'fetching the pull request');
        commit = await this.resolve(repoPath, startRef);
      } else {
        try {
          await this.git(repoPath, [...FETCH, '--', remote]);
        } catch (error) {
          // A repository without the remote has nothing newer than its local base.
          const remotes = await this.git(repoPath, ['remote']).then(({ stdout }) => stdout.split('\n'), () => [remote]);
          if (remotes.includes(remote)) warnings.push(`git fetch ${remote} failed (${gitMessage(error)}); the worktree starts from the local base`);
        }
        commit = await this.resolveBase(repoPath, spec.base, remote);
      }
      branch = await this.createBranch(repoPath, spec.branch, folderId, commit);
    } finally {
      if (spec.pullRequest !== undefined) await this.git(repoPath, ['update-ref', '-d', '--', startRef]).catch(() => undefined);
    }

    let checkout: ExecResult;
    try {
      mkdirSync(join(this.options.baseDir, 'worktrees'), { recursive: true, mode: 0o700 });
      checkout = await this.step(repoPath, ['worktree', 'add', '--quiet', '--', path, branch], 'creating the worktree');
    } catch (error) {
      await this.git(repoPath, ['branch', '-D', '--', branch]).catch(() => explain(error, `The clean-up failed, so remove the branch ${JSON.stringify(branch)} yourself.`));
      throw error;
    }
    const filters = (checkout.git?.ignored ?? []).filter((key) => /^filter\..*\.(smudge|process)$/s.test(key));
    const names = (list: readonly string[]): string => list.map((name) => JSON.stringify(name)).join(', ');
    const leftOut: LeftOut[] = [];
    if (filters.length > 0) leftOut.push({ names: filters, warning: `the checkout did not use ${names(filters)} of the repository; files of that filter have the content that git stores. Set the filter in ${ownConfiguration(checkout.git?.misplaced)} if you want it` });
    const { leftOutHooks = [], runsHooks = false } = checkout.git ?? {};
    const values = `${'0'.repeat(commit.length)} ${commit} 1`;
    const portable = (name: string): string => {
      const root = [path, realpathSync(path)].find((place) => isWithin(place, name));
      return root === undefined ? name : relative(root, name);
    };
    if (leftOutHooks.length > 0) leftOut.push({ names: leftOutHooks.map(portable), warning: runsHooks
      ? `the checkout did not run ${names(leftOutHooks)}, a post-checkout hook of the repository, which an agent can write. If you trust it, run git hook run post-checkout -- ${values} in ${JSON.stringify(path)}`
      : `the checkout did not run ${names(leftOutHooks)}, a post-checkout hook. The app runs such a hook only when your own Git configuration names it and Git is 2.36 or later. If you trust it, run it in ${JSON.stringify(path)} with the arguments ${values}` });
    this.created.add(resolve(path));
    return { path, branch, base: commit, ...(warnings.length > 0 ? { warnings } : {}), ...(leftOut.length > 0 ? { leftOut } : {}) };
  }

  async removeWorktree(info: WorktreeInfo & { readonly repoPath: string }, options: { force: boolean; deleteBranch: boolean }): Promise<void> {
    await this.step(info.repoPath, ['worktree', 'remove', ...(options.force ? ['--force'] : []), '--', info.path], 'removing the worktree');
    this.created.delete(resolve(info.path));
    if (options.deleteBranch) await this.step(info.repoPath, ['branch', options.force ? '-D' : '-d', '--', info.branch], 'deleting the branch');
  }

  private guardRoot(path: string): void {
    if (isWithin(this.options.appRoot, path)) throw new TaskStartError('not_allowed', 'a working directory cannot be inside the data directory of the app');
  }

  private async step(repoPath: string, args: readonly string[], what: string): Promise<ExecResult> {
    try {
      return await this.git(repoPath, args);
    } catch (error) {
      throw new TaskStartError('git_failed', `${what} failed: ${gitMessage(error)}`);
    }
  }

  private async resolve(repoPath: string, rev: string): Promise<string> {
    try {
      return (await this.git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`])).stdout.trim();
    } catch (error) {
      throw new TaskStartError('git_failed', `${rev} is not a commit of the repository: ${gitMessage(error)}`);
    }
  }

  private async resolveBase(repoPath: string, base: string | undefined, remote: string): Promise<string> {
    if (base !== undefined) {
      if (base.startsWith('-')) throw new TaskStartError('invalid_source', 'a base that starts with - is refused');
      return this.resolve(repoPath, base);
    }
    try {
      return await this.resolve(repoPath, `${remote}/HEAD`);
    } catch {
      return this.resolve(repoPath, 'HEAD');
    }
  }

  /**
   * Creates the wanted branch at the commit, or one with the folder id when that fails, and returns its name. git
   * never creates a branch over an existing one, so two starts at one time each get their own.
   */
  private async createBranch(repoPath: string, wanted: string, folderId: string, commit: string): Promise<string> {
    try {
      await this.git(repoPath, ['check-ref-format', '--branch', wanted]);
    } catch {
      throw new TaskStartError('git_failed', `${wanted} is not a valid branch name`);
    }
    try {
      await this.git(repoPath, ['branch', '--', wanted, commit]);
      return wanted;
    } catch {
      const own = `${wanted}-${folderId.slice(0, 6)}`;
      await this.step(repoPath, ['branch', '--', own, commit], 'creating the branch');
      return own;
    }
  }
}

function gitMessage(error: unknown): string {
  return error instanceof ExecError ? error.firstLine : error instanceof Error ? error.message : String(error);
}
