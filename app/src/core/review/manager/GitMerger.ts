import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { GitSettingsError, hostGit } from '../../isolation/hostGit';
import { cleanLine, cutAtCharacter } from '../../inbox/text';
import { COMMIT_IDENTITY, EMPTY_TREE, GUARD_CONFIG } from '../../swarm/workspace/git';
import type { MergeOutcome, Merger } from '../types';

const TIMEOUT_MS = 60_000;
const ZERO_TIP = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Why the app did not start git. */
  readonly refused?: string;
}

/**
 * Runs git without a shell and keeps the exit code, since `merge-tree` answers a conflict with exit 1. What `confirm`
 * throws is thrown.
 */
function runGit(args: readonly string[], env: NodeJS.ProcessEnv, confirm?: () => void): Promise<GitResult> {
  let refused: { readonly error: unknown } | undefined;
  const check = (): void => {
    try {
      confirm?.();
    } catch (error) {
      refused = { error };
      throw error;
    }
  };
  return hostGit(args, { env, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, confirm: check }).then(({ stdout, stderr }) => ({ code: 0, stdout: stdout.toString(), stderr: stderr.toString() }), (error: Error & { code?: number; stdout?: Buffer; stderr?: Buffer }) => {
    if (refused !== undefined) throw refused.error;
    if (error instanceof GitSettingsError) {
      const why = `the filter and merge drivers of the repository could not be listed: ${cleanLine(firstLine(error.message))}`;
      return { code: 128, stdout: '', stderr: why, refused: why };
    }
    return { code: typeof error.code === 'number' ? error.code : 128, stdout: error.stdout?.toString() ?? '', stderr: error.stderr?.toString() || error.message, ...(error.stderr === undefined ? { refused: error.message } : {}) };
  });
}

const firstLine = (text: string): string => text.split('\n').find((line) => line.trim() !== '')?.trim() ?? 'git failed';

/**
 * The git steps of 0040 section 15.3. Nothing runs in a worktree an agent can write: the steps read and write
 * objects through the common directory (`--git-dir`, no work tree), attributes come from the empty tree, hooks are off,
 * and command settings pass through hostGit. The target moves by a
 * compare-and-swap of its ref, or by a fast-forward in the main checkout when it has the target checked out and is clean.
 */
export class GitMerger implements Merger {
  /** `beforeMove` runs after the merge commits exist and before the target moves; tests use it to move the target first. */
  constructor(
    private readonly env: () => NodeJS.ProcessEnv = () => process.env,
    private readonly beforeMove: () => Promise<void> | void = () => undefined,
  ) {}

  async merge(input: Parameters<Merger['merge']>[0]): Promise<MergeOutcome> {
    const { commonDir, target, goal, steps, dryRun } = input;
    const env = this.env();
    const git = (args: readonly string[], extra: NodeJS.ProcessEnv = {}, confirm?: () => void) => runGit([`--git-dir=${commonDir}`, `--attr-source=${EMPTY_TREE}`, ...GUARD_CONFIG.flatMap((setting) => ['-c', setting]), ...args], { ...env, ...extra }, confirm);

    const ref = `refs/heads/${target}`;
    const checked = await runGit([`--git-dir=${commonDir}`, 'check-ref-format', ref], env);
    if (checked.refused !== undefined) return { ok: false, from: '', why: cleanLine(checked.refused) };
    const valid = checked.code === 0;
    if (target.startsWith('-') || !valid) return { ok: false, from: '', why: `${target} is not a valid branch name` };
    const tip = await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
    if (tip.refused !== undefined) return { ok: false, from: '', why: cleanLine(tip.refused) };
    const from = tip.stdout.trim();
    if (tip.code !== 0 || !ZERO_TIP.test(from)) return { ok: false, from: '', why: `${target} is not a local branch of the repository` };

    let current = from;
    const commits: { changesetId: string; commit: string }[] = [];
    for (const step of steps) {
      const exists = await git(['cat-file', '-e', `${step.checkpointCommit}^{commit}`]);
      if (exists.code !== 0) return { ok: false, from, why: exists.refused ?? `the checkpoint of ${step.agent} is missing from the repository` };
      const merged = await git(['merge-tree', '--write-tree', '--name-only', `--merge-base=${step.baseCommit}`, current, step.checkpointCommit]);
      if (merged.code === 1) {
        const [, ...rest] = merged.stdout.split('\n');
        const files = rest.slice(0, rest.indexOf('') < 0 ? rest.length : rest.indexOf('')).filter((line) => line !== '');
        return { ok: false, from, conflicts: [{ agents: [step.agent], files }], why: `${step.agent} conflicts with ${target}` };
      }
      if (merged.code !== 0) return { ok: false, from, why: cleanLine(firstLine(merged.stderr)) };
      const tree = merged.stdout.split('\n')[0]!.trim();
      const message = `Agide: ${step.agent} (${cutAtCharacter(cleanLine(goal.split('\n')[0] ?? ''), 100)})`;
      const commit = await git(['commit-tree', tree, '-p', current, '-m', message], COMMIT_IDENTITY);
      if (commit.code !== 0) return { ok: false, from, why: cleanLine(firstLine(commit.stderr)) };
      current = commit.stdout.trim();
      commits.push({ changesetId: step.changesetId, commit: current });
    }
    if (dryRun) return { ok: true, from, to: current, commits };

    await this.beforeMove();
    const checkout = await this.checkoutOf(commonDir, ref, env);
    if (checkout.kind === 'unknown') return { ok: false, from, why: `git could not say where ${target} is checked out: ${checkout.why}` };
    if (checkout.kind === 'untrusted') return { ok: false, from, why: `${target} is checked out in ${checkout.path}, which is not the main checkout of the repository; merge there by hand` };
    if (checkout.kind === 'none') {
      const moved = await git(['update-ref', ref, current, from], {}, input.confirm);
      return moved.code === 0 ? { ok: true, from, to: current, commits } : { ok: false, from, why: moved.refused ?? `${target} moved meanwhile; merge again` };
    }
    const where = [`--git-dir=${checkout.gitDir}`, `--work-tree=${checkout.path}`, `--attr-source=${EMPTY_TREE}`, ...GUARD_CONFIG.flatMap((setting) => ['-c', setting])];
    const status = await runGit([...where, 'status', '--porcelain', '--untracked-files=no'], env);
    if (status.code !== 0 || status.stdout.trim() !== '') return { ok: false, from, why: status.refused ?? `commit or stash your changes in ${checkout.path} first` };
    const forwarded = await runGit([...where, 'merge', '--ff-only', current], env, input.confirm);
    if (forwarded.code !== 0) return { ok: false, from, why: forwarded.refused ?? `${target} moved meanwhile: ${cleanLine(firstLine(forwarded.stderr))}` };
    const landed = await git(['merge-base', '--is-ancestor', current, ref]);
    // Exit 1 says that the commit is missing; another failure says nothing about a merge that git reported as done.
    if (landed.code === 1) return { ok: false, from, why: `git merge reported success, but ${target} does not contain the merged commit ${current}; look at git status in ${checkout.path}` };
    return { ok: true, from, to: current, commits };
  }

  /**
   * The checkout that has `ref` checked out, with its git directory: only the main checkout, whose `.git` directory is
   * the common directory, is trusted.
   */
  private async checkoutOf(commonDir: string, ref: string, env: NodeJS.ProcessEnv): Promise<{ readonly kind: 'none' } | { readonly kind: 'unknown'; readonly why: string } | { readonly kind: 'untrusted'; readonly path: string } | { readonly kind: 'trusted'; readonly path: string; readonly gitDir: string }> {
    const listed = await runGit([`--git-dir=${commonDir}`, 'worktree', 'list', '--porcelain'], env);
    // Read as an empty list, a failure would move the branch under the checkout that has it.
    if (listed.code !== 0) return { kind: 'unknown', why: cleanLine(firstLine(listed.stderr)) };
    for (const block of listed.stdout.split('\n\n')) {
      const lines = block.split('\n');
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      if (path === undefined || !lines.includes(`branch ${ref}`)) continue;
      const entry = join(path, '.git');
      const real = await realpath(commonDir);
      // Only the main checkout is merged into: a linked worktree has its own config.worktree, which an agent with a
      // worktree of the same repository can write, so its configuration is not the one blanked above.
      const main = (await lstat(entry).catch(() => undefined))?.isDirectory() === true && (await realpath(entry)) === real;
      return main ? { kind: 'trusted', path, gitDir: real } : { kind: 'untrusted', path };
    }
    return { kind: 'none' };
  }
}
