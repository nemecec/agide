import { GuardedGit, ReviewGitError, type GitExec } from '../capture/guardedGit';

/** What a repository path and a base text name. */
export type ResolvedCommit =
  | { readonly kind: 'commit'; readonly commitId: string }
  /** The path is no git repository: it holds no base job. */
  | { readonly kind: 'no_repository' }
  /** A repository, and the text names no commit in it. */
  | { readonly kind: 'no_commit' };

export interface CommitResolver {
  resolve(repository: string, ref: string): Promise<ResolvedCommit>;
}

/**
 * Resolves a branch, tag, short id or full id to a commit with the guarded configuration of the review (hooks, fsmonitor,
 * pager and filters off): the path can be one the user typed or a worktree an agent wrote, and `HEAD` is the head of the
 * worktree the path names. `ref` must not start with a dash; `--end-of-options` ends the options of git before it either
 * way. No shell is involved, and a text with a NUL names nothing.
 */
export function guardedCommitResolver(exec?: GitExec): CommitResolver {
  return {
    async resolve(repository, ref) {
      if (repository.includes('\0')) return { kind: 'no_repository' };
      let git: GuardedGit;
      try {
        git = await GuardedGit.open(await GuardedGit.gitDirOf(repository, exec), exec === undefined ? {} : { exec });
      } catch (error) {
        if (error instanceof ReviewGitError || (error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'no_repository' };
        throw error;
      }
      if (ref.includes('\0')) return { kind: 'no_commit' };
      try {
        return { kind: 'commit', commitId: (await git.text(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim() };
      } catch (error) {
        if (error instanceof ReviewGitError) return { kind: 'no_commit' };
        throw error;
      }
    },
  };
}
