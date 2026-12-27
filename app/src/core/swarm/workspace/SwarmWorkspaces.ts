import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { cutAtCharacter } from '../../inbox/text';
import { notCollectedText, type NestedWork } from '../../isolation/hostGit';
import type { Workspace } from '../definition';
import { Git, type Collected, type NumstatRow } from './git';

export const PATCH_PREVIEW_MAX_BYTES = 100_000;

export interface WorkspaceOptions {
  readonly git: Git;
  /** The profile's `swarms` directory: the stored patches. */
  readonly dataRoot: string;
  /**
   * Where the directories an agent reads or writes go: inputs and scratch directories. Outside the app root, since
   * every launch denies the CLI's Read and Edit tools there. Defaults to `dataRoot`.
   */
  readonly agentRoot?: string;
  /** The directory that holds the agents' git worktrees (`~/Agide/worktrees`). */
  readonly worktreeBase: string;
  /** The application data root: no working directory is created inside it. */
  readonly appRoot: string;
}

/** What `prepare` needs to know about one agent. */
export interface WorkspaceRequest {
  readonly swarmId: string;
  readonly name: string;
  readonly workspace: Workspace;
  readonly repoPath?: string | undefined;
  readonly baseCommit?: string | undefined;
  /** The stored changes of the agent itself, for a readonly workspace that is made again. */
  readonly ownPatch?: string | undefined;
}

export interface PreviewConflict {
  readonly agent: string;
  readonly files: readonly string[];
}

export interface PreparedWorkspace {
  readonly kind: Workspace;
  readonly cwd: string;
  readonly branch?: string;
  /** The commit the collection diffs against: the base, or the merge preview's commit. */
  readonly base?: string;
  readonly inputsDir: string;
  readonly conflicts: readonly PreviewConflict[];
  readonly archivedPatch?: string;
}

/** The worktree `prepare` is about to make. */
export interface PlannedWorktree {
  readonly path: string;
  readonly branch?: string;
}

/** A finished agent's patch, input to a merge preview. */
export interface PreviewInput {
  readonly agent: string;
  readonly patchFile: string;
}

export interface StoredPatch extends Collected {
  readonly patchFile: string;
}

export interface StoredCollection extends StoredPatch {
  /** Folders that hold something the patch does not: nested repositories and submodules with work of their own. */
  readonly notCollected: readonly string[];
}

export interface WorktreeRemoval {
  readonly agent: string;
  readonly path: string;
  readonly branch: string | undefined;
  readonly removed: boolean;
  readonly forced: boolean;
  readonly patchFile?: string;
  readonly branchDeleted: boolean;
  readonly note?: string;
}

const isWithin = (root: string, path: string): boolean => {
  const from = relative(resolve(root), resolve(path));
  return from === '' || (!from.startsWith('..') && !isAbsolute(from));
};

/**
 * Workspaces of swarm agents (0037 section 4): a git worktree per editing agent, a detached worktree for a
 * readonly agent, a scratch directory, the inputs directory, result collection with stored patches, merge
 * previews and the removal rules. The app creates worktrees itself, so they are outside any sandbox.
 */
export class SwarmWorkspaces {
  constructor(private readonly options: WorkspaceOptions) {}

  get git(): Git {
    return this.options.git;
  }

  swarmDir(swarmId: string): string {
    return join(this.options.dataRoot, swarmId);
  }

  /** The swarm's directory for inputs and scratch directories. */
  agentDir(swarmId: string): string {
    return join(this.options.agentRoot ?? this.options.dataRoot, swarmId);
  }

  patchPath(swarmId: string, name: string, suffix = ''): string {
    return join(this.swarmDir(swarmId), `${name}${suffix}.patch`);
  }

  /** The repository a path belongs to and the commit `base` (default `HEAD`) names in it. */
  async resolveRepository(path: string, base: string | undefined): Promise<{ readonly root: string; readonly commit: string }> {
    const root = await this.options.git.topLevel(path);
    return { root, commit: await this.options.git.resolveCommit(root, base ?? 'HEAD') };
  }

  /** `planned` hears of a worktree before git makes it, so a caller can remove one that a crash left behind. */
  async prepare(request: WorkspaceRequest, previews: readonly PreviewInput[] = [], planned: (worktree: PlannedWorktree) => void = () => undefined): Promise<PreparedWorkspace> {
    const dir = this.agentDir(request.swarmId);
    if (isWithin(this.options.appRoot, dir)) throw new Error('a working directory cannot be inside the data directory of the app');
    await this.ensurePrivate(dir);
    const inputsDir = join(dir, 'inputs', request.name);
    await mkdir(inputsDir, { recursive: true, mode: 0o700 });
    if (request.workspace === 'scratch') {
      const cwd = join(dir, 'scratch', request.name);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      return { kind: 'scratch', cwd, inputsDir, conflicts: [] };
    }
    const { repoPath, baseCommit } = request;
    if (repoPath === undefined || baseCommit === undefined) throw new Error(`${request.name} needs a repository for a ${request.workspace} workspace`);
    const short = request.swarmId.slice(0, 8);
    const path = await this.freePath(join(this.options.worktreeBase, `${basename(repoPath)}-${short}-${request.name}`), short);
    if (isWithin(this.options.appRoot, path)) throw new Error('a working directory cannot be inside the data directory of the app');
    await mkdir(this.options.worktreeBase, { recursive: true, mode: 0o700 });
    if (request.workspace === 'worktree') {
      const branch = await this.freeBranch(repoPath, `agide/swarm-${short}/${request.name}`, short);
      planned({ path, branch });
      await this.options.git.addWorktree(repoPath, path, baseCommit, branch);
      await this.saveDirectory(request.swarmId, request.name, path);
      return { kind: 'worktree', cwd: path, branch, base: baseCommit, inputsDir, conflicts: [] };
    }
    planned({ path });
    await this.options.git.addWorktree(repoPath, path, baseCommit);
    await this.saveDirectory(request.swarmId, request.name, path);
    const prepared: PreparedWorkspace = previews.length === 0 ? { kind: 'readonly', cwd: path, base: baseCommit, inputsDir, conflicts: [] } : await this.applyPreview(path, baseCommit, inputsDir, previews);
    // Not committed: the next collection writes the patch file again and finds these changes with the new ones.
    // git takes an empty patch for a broken one.
    if (request.ownPatch !== undefined && (await stat(request.ownPatch).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return { size: 0 }; throw error; })).size > 0 && !(await this.options.git.applyPatch(path, request.ownPatch))) {
      const archiveDir = join(this.swarmDir(request.swarmId), 'archives');
      await mkdir(archiveDir, { recursive: true });
      // An agent name has no dot, so the copy beside the patches of the dependencies never takes the place of one.
      const archivedPatch = await this.freePath(join(archiveDir, `${request.name}.earlier.patch`), 'saved');
      await copyFile(request.ownPatch, archivedPatch);
      await chmod(archivedPatch, 0o600);
      await copyFile(archivedPatch, join(inputsDir, basename(archivedPatch)));
      return { ...prepared, archivedPatch, conflicts: [...prepared.conflicts, { agent: request.name, files: await this.options.git.patchPaths(path, archivedPatch).catch(() => []) }] };
    }
    return prepared;
  }

  /** Applies the earlier agents' patches in order; a patch that does not apply is named and handed over as a file. */
  private async applyPreview(path: string, baseCommit: string, inputsDir: string, previews: readonly PreviewInput[]): Promise<PreparedWorkspace> {
    const conflicts: PreviewConflict[] = [];
    for (const preview of previews) {
      if (await this.options.git.applyPatch(path, preview.patchFile)) {
        await this.options.git.commitAll(path, `Agide merge preview: ${preview.agent}`);
        continue;
      }
      conflicts.push({ agent: preview.agent, files: await this.options.git.patchPaths(path, preview.patchFile).catch(() => []) });
      await copyFile(preview.patchFile, join(inputsDir, `${preview.agent}.patch`));
    }
    const base = await this.options.git.commitAll(path, 'Agide merge preview');
    return { kind: 'readonly', cwd: path, base: base || baseCommit, inputsDir, conflicts };
  }

  /**
   * Diffs the worktree against `base` and stores the patch (directory 0700, file 0600). The look at the nested
   * repositories depends on what the agent left there, so the patch is on disk before it.
   */
  async collect(swarmId: string, name: string, cwd: string, base: string, suffix = '', repo?: string): Promise<StoredCollection> {
    await this.restore(swarmId, name, cwd, repo);
    const stored = await this.store(swarmId, name, await this.options.git.collect(cwd, base), suffix);
    const { notCollected } = await this.options.git.nested(cwd, base).catch((error: Error) => ({ notCollected: [`${cwd} (${error.message})`] }));
    return { ...stored, notCollected };
  }

  private async store(swarmId: string, name: string, collected: Collected, suffix: string): Promise<StoredPatch> {
    const patchFile = this.patchPath(swarmId, name, suffix);
    await this.ensurePrivate(this.swarmDir(swarmId));
    await writeFile(patchFile, Buffer.from(collected.patch, 'latin1'), { mode: 0o600 });
    await chmod(patchFile, 0o600);
    return { ...collected, patchFile };
  }

  /** Changed or new files in an editing worktree, or a nested repository or submodule with work of its own. */
  async hasChanges(swarmId: string, name: string, cwd: string, base: string, repo?: string): Promise<boolean> {
    await this.restore(swarmId, name, cwd, repo);
    return (await this.options.git.hasChanges(cwd)) || (await this.options.git.nested(cwd, base)).notCollected.length > 0;
  }

  private directoryFile(swarmId: string, name: string): string {
    return join(this.swarmDir(swarmId), `${name}.git-directory.json`);
  }

  private async saveDirectory(swarmId: string, name: string, cwd: string): Promise<void> {
    await this.ensurePrivate(this.swarmDir(swarmId));
    await writeFile(this.directoryFile(swarmId, name), JSON.stringify({ cwd, directory: await this.options.git.recordedDirectory(cwd) }), { mode: 0o600 });
  }

  /**
   * Gives `Git` the directory that the repository made for the worktree, which every guarded call needs. A process
   * that did not make the worktree reads it from the swarm's data; without that file the repository names it.
   */
  private async restore(swarmId: string, name: string, cwd: string, repo: string | undefined): Promise<void> {
    const { git } = this.options;
    if ((await git.recordedDirectory(cwd)) !== undefined) return;
    const saved = await readFile(this.directoryFile(swarmId, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (saved === undefined) {
      if (repo === undefined) throw new Error('The saved Git directory is missing; supply the swarm repository to recover it.');
      await git.deriveDirectory(repo, cwd);
      return this.saveDirectory(swarmId, name, cwd);
    }
    const record = JSON.parse(saved) as { cwd?: unknown; directory?: unknown };
    if (record.cwd !== cwd || typeof record.directory !== 'string') throw new Error('The saved Git directory does not belong to this workspace; recreate the workspace.');
    await git.restoreDirectory(cwd, record.directory);
  }

  async readPatch(patchFile: string): Promise<{ readonly text: string; readonly truncated: boolean }> {
    const text = await readFile(patchFile, 'utf8');
    return text.length > PATCH_PREVIEW_MAX_BYTES ? { text: cutAtCharacter(text, PATCH_PREVIEW_MAX_BYTES), truncated: true } : { text, truncated: false };
  }

  /** The tracked files of the base commit, for the `owns` overlap check. */
  trackedFiles(repo: string, commit: string): Promise<string[]> {
    return this.options.git.trackedFiles(repo, commit);
  }

  /**
   * A readonly worktree or merge preview that ended with the swarm: removed after its patch against `base` is stored.
   * With `discard` the user gave up what is in it, so nothing is read there first.
   */
  async removeReadonly(repo: string, cwd: string, base = 'HEAD', discard = false): Promise<void> {
    const { git } = this.options;
    if (!existsSync(cwd)) return;
    if (!discard) {
      if ((await git.recordedDirectory(cwd)) === undefined) await git.deriveDirectory(repo, cwd);
      await this.refuseLoss(cwd, base);
    }
    await git.removeWorktree(repo, cwd, true);
  }

  private async refuseLoss(cwd: string, base: string): Promise<NestedWork> {
    const nested = await this.options.git.nested(cwd, base);
    if (nested.notCollected.length > 0) throw new Error(notCollectedText(nested.notCollected, cwd));
    return nested;
  }

  /** Removes a planned worktree no agent has worked in, and its branch while it names no commit beyond the base. */
  async removePlanned(repo: string, base: string, { path, branch }: PlannedWorktree): Promise<void> {
    // git keeps a worktree locked while it makes it; the second `--force` removes one that was cut off.
    const removed = await this.options.git.run(repo, ['worktree', 'remove', '--force', '--force', '--', path]).then(() => true, () => false);
    if (!removed) await rm(path, { recursive: true, force: true });
    if (branch !== undefined && (await this.options.git.isAncestor(repo, branch, base))) await this.options.git.deleteBranch(repo, branch, true);
  }

  /**
   * Removes one editing worktree. A clean worktree goes without `--force`, unless it has a submodule, which Git
   * refuses in every state. One with changes goes with `--force` only after its patch is stored; when the patch
   * cannot be stored, or a nested repository holds work that the patch does not, the worktree stays. A branch goes
   * only when it is merged into the base commit or the caller asked for it.
   */
  async removeWorktree(input: {
    swarmId: string;
    agent: string;
    repo: string;
    cwd: string;
    branch: string | undefined;
    base: string;
    deleteBranch: boolean;
  }): Promise<WorktreeRemoval> {
    const { git } = this.options;
    const { agent, cwd, branch, repo } = input;
    const result = (fields: Partial<WorktreeRemoval>): WorktreeRemoval => ({ agent, path: cwd, branch, removed: false, forced: false, branchDeleted: false, ...fields });
    if (!existsSync(cwd)) return result({ removed: true, note: 'the worktree was already gone' });
    let forced = false;
    let patchFile: string | undefined;
    try {
      await this.restore(input.swarmId, agent, cwd, repo);
      const nested = await this.refuseLoss(cwd, input.base);
      if (await git.hasChanges(cwd)) {
        patchFile = (await this.store(input.swarmId, agent, await git.collect(cwd, input.base), '-removal')).patchFile;
        await git.verifyPatch(repo, input.base, patchFile);
        forced = true;
      }
      await git.removeWorktree(repo, cwd, forced || nested.submodules);
    } catch (error) {
      return result({ note: `kept: ${(error as Error).message}`, ...(patchFile === undefined ? {} : { patchFile }) });
    }
    let branchDeleted = false;
    if (branch !== undefined) {
      const merged = await git.isAncestor(repo, branch, input.base);
      if (merged || input.deleteBranch) {
        try {
          await git.deleteBranch(repo, branch, !merged);
          branchDeleted = true;
        } catch (error) {
          return result({ removed: true, forced, branchDeleted, note: `branch kept: ${(error as Error).message}`, ...(patchFile === undefined ? {} : { patchFile }) });
        }
      }
    }
    return result({ removed: true, forced, branchDeleted, ...(patchFile === undefined ? {} : { patchFile }) });
  }

  /** Removes a swarm's scratch directories and inputs. Patches stay until the retention setting prunes them. */
  async removeScratchAndInputs(swarmId: string): Promise<void> {
    await rm(join(this.agentDir(swarmId), 'scratch'), { recursive: true, force: true });
    await rm(join(this.agentDir(swarmId), 'inputs'), { recursive: true, force: true });
  }

  private async ensurePrivate(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }

  /** The wanted path, or the same with a suffix when it exists. A path is never reused. */
  private async freePath(wanted: string, suffix: string): Promise<string> {
    let candidate = wanted;
    for (let attempt = 1; existsSync(candidate); attempt += 1) candidate = `${wanted}-${suffix}${attempt > 1 ? `-${attempt}` : ''}`;
    return candidate;
  }

  /** The wanted branch name, or the name with a suffix when the branch exists. A checked name is never overwritten. */
  private async freeBranch(repo: string, wanted: string, suffix: string): Promise<string> {
    await this.options.git.checkBranchName(repo, wanted);
    if (!(await this.options.git.branchExists(repo, wanted))) return wanted;
    const next = `${wanted}-${suffix}`;
    await this.options.git.checkBranchName(repo, next);
    return next;
  }
}

export type { NumstatRow };
