import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { gitTestEnv, makeRepo } from '../manager/testRig';
import { Git } from './git';
import { SwarmWorkspaces, type PlannedWorktree } from './SwarmWorkspaces';

let repo: ReturnType<typeof makeRepo>;
let root: string;
let workspaces: SwarmWorkspaces;
beforeEach(() => {
  repo = makeRepo();
  root = `${repo.dir}-swarm`;
  mkdirSync(root);
  workspaces = new SwarmWorkspaces({ git: new Git(undefined, gitTestEnv), dataRoot: join(root, 'data'), worktreeBase: join(root, 'wt'), appRoot: join(root, 'app') });
});
afterEach(() => {
  rmSync(repo.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const make = async (workspace: 'worktree' | 'readonly'): Promise<{ planned: PlannedWorktree; before: boolean }> => {
  let planned: PlannedWorktree | undefined, before = true;
  await workspaces.prepare({ swarmId: 'abcdef123456', name: 'impl', workspace, repoPath: repo.dir, baseCommit: repo.commit }, [], (worktree) => {
    planned = worktree;
    before = !existsSync(worktree.path);
  });
  return { planned: planned!, before };
};
const branches = () => repo.git('branch', '--list', 'agide/*');

it('names a worktree before it makes it, and removes a named one with its branch', async () => {
  for (const workspace of ['worktree', 'readonly'] as const) {
    const { planned, before } = await make(workspace);
    expect(before, `the ${workspace} directory is named before it exists`).toBe(true);
    expect(existsSync(planned.path), 'git made it').toBe(true);
    writeFileSync(join(planned.path, 'half.txt'), 'a checkout that was cut off');
    repo.git('worktree', 'lock', '--reason', 'initializing', planned.path);
    await workspaces.removePlanned(repo.dir, repo.commit, planned);
    expect(existsSync(planned.path), 'the directory has gone').toBe(false);
    expect(branches(), 'no branch is left').toBe('');
  }
  await workspaces.removePlanned(repo.dir, repo.commit, { path: join(root, 'wt', 'never-made'), branch: 'agide/never-made' });
});

it('keeps the branch of a planned worktree when it has a commit of its own', async () => {
  const { planned } = await make('worktree');
  await new Git(undefined, gitTestEnv).run(planned.path, ['commit', '--allow-empty', '-m', 'work'], { identity: true });
  await workspaces.removePlanned(repo.dir, repo.commit, planned);
  expect(branches(), 'the branch keeps the commit').toContain('agide/swarm-abcdef12/impl');
});

it('collects a diff of many megabytes, and removes the worktree that has it', async () => {
  const { planned } = await make('worktree');
  writeFileSync(join(planned.path, 'data.txt'), `${'0123456789abcdef'.repeat(8)}\n`.repeat(75_000));
  const stored = await workspaces.collect('abcdef123456', 'impl', planned.path, repo.commit);
  expect(statSync(stored.patchFile).size, 'the patch holds the whole file').toBeGreaterThan(9 * 1024 * 1024);
  expect(stored.numstat, 'the file is in the list').toEqual([{ path: 'data.txt', added: 75_000, removed: 0 }]);
  const removal = await workspaces.removeWorktree({ swarmId: 'abcdef123456', agent: 'impl', repo: repo.dir, cwd: planned.path, branch: planned.branch, base: repo.commit, deleteBranch: false });
  expect(removal, 'the worktree goes once its changes are stored').toMatchObject({ removed: true, forced: true });
});

for (const state of ['unregistered', 'deleted', 'empty'] as const)
  it(`removes a planned directory that is ${state} and allows preparation again`, async () => {
    const { planned } = await make('worktree');
    if (state === 'unregistered' || state === 'empty') repo.git('worktree', 'remove', '--force', planned.path);
    if (state === 'deleted') rmSync(planned.path, { recursive: true, force: true });
    else {
      mkdirSync(planned.path);
      if (state === 'unregistered') writeFileSync(join(planned.path, 'left.txt'), 'incomplete checkout');
    }
    await workspaces.removePlanned(repo.dir, repo.commit, planned);
    expect(existsSync(planned.path), 'the incomplete directory is removed').toBe(false);
    expect(branches(), 'the unused planned branch is removed').toBe('');
    const next = await make('worktree');
    expect(existsSync(next.planned.path), 'the next preparation succeeds').toBe(true);
    await workspaces.removePlanned(repo.dir, repo.commit, next.planned);
  });
