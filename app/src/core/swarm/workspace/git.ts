import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { nestedWork, readGitPointer, revealHidden, worktreeOf, type NestedWork } from '../../isolation/hostGit';
import { ExecError, execFileNoShell, type Exec } from '../../tasks/exec';

export const GIT_TIMEOUT_MS = 60_000;
/** A diff with a data file in it is long; the capture of a review reads as much. */
export const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

const execGit: Exec = (file, args, options) => execFileNoShell(file, args, { ...options, maxBuffer: GIT_MAX_OUTPUT_BYTES });

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

/** The reason of a failed `hostGit` call without its command line. */
const failed = (error: Error & { readonly stderr?: Buffer }): never => {
  throw new GitError(new ExecError(error.message, error.stderr?.toString() ?? '').firstLine);
};

export interface NumstatRow {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

export interface Collected {
  /** The bytes of the patch, one character per byte (`latin1`); write it back with the same encoding. */
  readonly patch: string;
  readonly numstat: readonly NumstatRow[];
  readonly commits: readonly { readonly sha: string; readonly subject: string }[];
}

/**
 * Settings for every git call in a directory an agent can write: no command from the repository's configuration
 * runs, and a diff does not depend on the user's own diff settings.
 */
export const GUARD_CONFIG = [
  'core.untrackedCache=false',
  'core.attributesFile=/dev/null',
  'core.autocrlf=false',
  'core.safecrlf=false',
  'color.ui=never',
  'diff.noprefix=false',
  'diff.mnemonicPrefix=false',
  'diff.external=',
  'diff.renames=false',
] as const;
/** The empty tree: attributes come from nowhere in the worktree, so no `filter` or `diff` driver of the repository runs on an agent's files. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'] as const;

export const COMMIT_IDENTITY = { GIT_AUTHOR_NAME: 'Agide', GIT_AUTHOR_EMAIL: 'agide.invalid', GIT_COMMITTER_NAME: 'Agide', GIT_COMMITTER_EMAIL: 'agide.invalid' };

/**
 * The git steps of swarm workspaces. Every call runs through `execFile` without a shell, with a timeout. Values
 * that came from a caller never reach git as options: revisions are resolved with `--end-of-options`, paths and
 * branch names follow `--`.
 */
export class Git {
  /** The git directory git itself created for each worktree, by real path of the worktree. */
  private readonly registered = new Map<string, string>();

  constructor(
    private readonly exec: Exec = execGit,
    private readonly env: () => NodeJS.ProcessEnv = () => process.env,
    private readonly timeoutMs: number = GIT_TIMEOUT_MS,
  ) {}

  /**
   * `guard` ties the call to the recorded Git directory; hostGit checks command settings on every call.
   */
  async run(cwd: string, args: readonly string[], options: { readonly identity?: boolean; readonly raw?: boolean; readonly guard?: boolean } = {}): Promise<string> {
    const prefix = options.guard === true ? await this.guardArgs(cwd) : ['-C', cwd, `--attr-source=${EMPTY_TREE}`, ...GUARD_CONFIG.flatMap((setting) => ['-c', setting])];
    const env = { ...this.env(), ...(options.identity === true ? COMMIT_IDENTITY : {}) };
    try {
      return (await this.exec('git', [...prefix, ...args], { env, timeoutMs: this.timeoutMs, ...(options.raw === true ? { encoding: 'latin1' as const } : {}) })).stdout;
    } catch (error) {
      throw new GitError(error instanceof ExecError ? error.firstLine : error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Arguments that tie git to the directory the repository registered for the worktree. The `.git` entry inside
   * the worktree is agent-writable, so it must be a file that names the directory recorded when the worktree was
   * created (or, for a worktree of an earlier run, a registered directory outside the worktree). Command settings
   * of the repository are switched off and attributes of the worktree are not read.
   */
  private async guardArgs(worktree: string): Promise<string[]> {
    const root = await realpath(worktree);
    const entry = join(root, '.git');
    if (!(await lstat(entry)).isFile()) throw new GitError('the .git entry of the worktree is not a file');
    const gitDir = await readGitPointer(entry).then((path) => realpath(path)).catch((error: Error) => {
      throw new GitError(`the .git file of the worktree names no git directory: ${error.message}`);
    });
    const recorded = this.registered.get(root);
    if (recorded === undefined) throw new GitError('The worktree has no recorded Git directory; recreate the workspace before collecting it.');
    if (recorded !== gitDir) throw new GitError('the .git file of the worktree names another git directory than the one created for it');
    const inside = relative(root, gitDir);
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) throw new GitError('the .git file of the worktree points to a directory inside the worktree');
    if (basename(dirname(gitDir)) !== 'worktrees') throw new GitError('the .git file of the worktree does not point into a worktrees directory');
    if ((await worktreeOf(gitDir)) !== root) throw new GitError('the .git file of the worktree points to a directory registered for another worktree');
    return ['-C', root, `--git-dir=${gitDir}`, `--work-tree=${root}`, `--attr-source=${EMPTY_TREE}`, ...GUARD_CONFIG.flatMap((setting) => ['-c', setting])];
  }

  async topLevel(path: string): Promise<string> {
    return (await this.run(path, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
  }

  /** Resolves a revision to a commit id. A revision that starts with `-` is refused. */
  async resolveCommit(repo: string, revision: string): Promise<string> {
    if (revision.startsWith('-')) throw new GitError('a revision that starts with - is refused');
    try {
      return (await this.run(repo, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])).trim();
    } catch (error) {
      throw new GitError(`${revision} is not a commit of the repository: ${(error as Error).message}`);
    }
  }

  async trackedFiles(repo: string, commit: string): Promise<string[]> {
    return (await this.run(repo, ['ls-tree', '-r', '--name-only', '-z', commit])).split('\0').filter((line) => line !== '');
  }

  async branchExists(repo: string, branch: string): Promise<boolean> {
    try {
      await this.run(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  async checkBranchName(repo: string, name: string): Promise<void> {
    try {
      await this.run(repo, ['check-ref-format', '--branch', name]);
    } catch (error) {
      throw (error as Error).message.includes('is not a valid branch name') ? new GitError(`${name} is not a valid branch name`) : error;
    }
  }

  /** `branch` undefined makes a detached worktree. */
  async addWorktree(repo: string, path: string, commit: string, branch?: string): Promise<void> {
    const args = branch === undefined ? ['worktree', 'add', '--detach', '--', path, commit] : ['worktree', 'add', '-b', branch, '--', path, commit];
    // An earlier agent of the swarm can have named a driver in info/attributes of the common directory.
    await this.run(repo, args);
    await this.record(path);
  }

  /** The Git directory recorded for a worktree, or undefined for one that this process has not made or restored. */
  async recordedDirectory(path: string): Promise<string | undefined> {
    return this.registered.get(await realpath(path));
  }

  async restoreDirectory(path: string, directory: string): Promise<void> {
    this.registered.set(await realpath(path), await realpath(directory).catch(() => directory));
  }

  private async record(path: string): Promise<void> {
    await this.restoreDirectory(path, await readGitPointer(join(path, '.git')));
  }

  /** Finds the Git directory of a worktree without a record in the repository itself, not in the worktree that an agent can write. */
  async deriveDirectory(repo: string, path: string): Promise<void> {
    const common = await realpath((await this.run(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).replace(/\n$/, ''));
    const root = await realpath(path);
    for (const name of await readdir(join(common, 'worktrees'))) {
      const directory = join(common, 'worktrees', name);
      if ((await worktreeOf(directory)) === root) return this.restoreDirectory(root, directory);
    }
    throw new GitError('No registered Git directory belongs to this worktree');
  }

  /** Folders of the worktree that hold something its patch against `base` does not, and whether Git keeps a submodule for it. */
  async nested(worktree: string, base: string): Promise<NestedWork> {
    const globals = await this.guardArgs(worktree);
    return nestedWork(globals, await realpath(worktree), base, { env: this.env(), timeout: this.timeoutMs }, await this.recordedDirectory(worktree)).catch(failed);
  }

  /** Without `force` Git refuses a worktree with changes and every worktree with a submodule. */
  async removeWorktree(repo: string, path: string, force: boolean): Promise<void> {
    await this.run(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', path]);
  }

  async deleteBranch(repo: string, branch: string, force: boolean): Promise<void> {
    await this.run(repo, ['branch', force ? '-D' : '-d', '--', branch]);
  }

  async isAncestor(repo: string, branch: string, commit: string): Promise<boolean> {
    try {
      await this.run(repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, commit]);
      return true;
    } catch {
      return false;
    }
  }

  /** An agent can mark files in its index so that Git does not look at them; the marks go before a question or a patch depends on them. */
  private async reveal(worktree: string): Promise<void> {
    await revealHidden(await this.guardArgs(worktree), { env: this.env(), timeout: this.timeoutMs }).catch(failed);
  }

  async hasChanges(worktree: string): Promise<boolean> {
    await this.reveal(worktree);
    return (await this.run(worktree, ['status', '--porcelain', '--untracked-files=all'], { guard: true })).trim() !== '';
  }

  /** New files show in the diff after `add -N`; the diff is against `base`, so the agent's own commits are included. */
  async collect(worktree: string, base: string): Promise<Collected> {
    await this.reveal(worktree);
    await this.run(worktree, ['add', '-N', '.'], { guard: true });
    const patch = await this.run(worktree, ['diff', '--binary', ...DIFF_FLAGS, base, '--'], { guard: true, raw: true });
    const numstat = parseNumstat(await this.run(worktree, ['diff', '--numstat', '-z', ...DIFF_FLAGS, base, '--'], { guard: true }));
    const log = await this.run(worktree, ['log', '--format=%H%x00%s', '--no-color', `${base}..HEAD`, '--'], { guard: true });
    const commits = log
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const [sha = '', subject = ''] = line.split('\0');
        return { sha, subject };
      });
    return { patch, numstat, commits };
  }

  /** Applies a patch with a three-way merge; false when it does not apply, leaving the worktree as it was. */
  async applyPatch(worktree: string, patchFile: string): Promise<boolean> {
    try {
      await this.run(worktree, ['apply', '--3way', '--index', '--', patchFile], { guard: true });
      return true;
    } catch {
      await this.run(worktree, ['reset', '--hard', 'HEAD'], { guard: true });
      return false;
    }
  }

  /** The paths a patch touches. */
  async patchPaths(worktree: string, patchFile: string): Promise<string[]> {
    return parseNumstat(await this.run(worktree, ['apply', '--numstat', '-z', '--', patchFile], { guard: true })).map((row) => row.path);
  }

  async commitAll(worktree: string, message: string): Promise<string> {
    await this.run(worktree, ['add', '-A'], { identity: true, guard: true });
    await this.run(worktree, ['commit', '--allow-empty', '--no-verify', '-m', message], { identity: true, guard: true });
    return (await this.run(worktree, ['rev-parse', 'HEAD'], { guard: true })).trim();
  }

  /** Checks that a stored patch applies to `base`, in a temporary index, so a worktree is removed only when its patch can restore it. */
  async verifyPatch(repo: string, base: string, patchFile: string): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'agide-index-'));
    const env = { ...this.env(), GIT_INDEX_FILE: join(dir, 'index') };
    try {
      await this.exec('git', ['-C', repo, `--attr-source=${EMPTY_TREE}`, ...GUARD_CONFIG.flatMap((setting) => ['-c', setting]), 'read-tree', base], { env, timeoutMs: this.timeoutMs });
      await this.exec('git', ['-C', repo, `--attr-source=${EMPTY_TREE}`, ...GUARD_CONFIG.flatMap((setting) => ['-c', setting]), 'apply', '--cached', '--check', '--', patchFile], { env, timeoutMs: this.timeoutMs });
    } catch (error) {
      throw new GitError(`the stored patch does not apply to ${base}: ${error instanceof ExecError ? error.firstLine : String(error)}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Parses `git diff --numstat -z --no-renames`: `added TAB removed TAB path NUL`. Binary files report `-`. */
export function parseNumstat(output: string): NumstatRow[] {
  return output
    .split('\0')
    .filter((entry) => entry !== '')
    .flatMap((entry) => {
      const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entry.replace(/^\n/, ''));
      if (match === null) return [];
      return [{ path: match[3]!, added: match[1] === '-' ? 0 : Number(match[1]), removed: match[2] === '-' ? 0 : Number(match[2]) }];
    });
}
