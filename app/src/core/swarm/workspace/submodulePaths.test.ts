import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotTree } from '../../review/capture/checkpoint';
import { makeRepo, sh, write, type Repo } from '../../review/capture/gitFixtures';
import { Git } from './git';
import { SwarmWorkspaces, type PreparedWorkspace, type PreviewInput } from './SwarmWorkspaces';

const repos: Repo[] = [];
const repo = (files: Record<string, string> = { 'a.txt': 'base\n' }): Repo => {
  const made = makeRepo(files);
  repos.push(made);
  return made;
};
afterEach(() => {
  for (const made of repos.splice(0)) made.cleanup();
});

const SWARM = 'abcdef123456';
const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const spaces = (made: Repo): SwarmWorkspaces => new SwarmWorkspaces({ git: new Git(undefined, env), dataRoot: join(made.root, 'data'), worktreeBase: join(made.root, 'work'), appRoot: join(made.root, 'app') });
const prepare = (ws: SwarmWorkspaces, made: Repo, workspace: 'worktree' | 'readonly' = 'worktree', previews: readonly PreviewInput[] = []): Promise<PreparedWorkspace> =>
  ws.prepare({ swarmId: SWARM, name: workspace, workspace, repoPath: made.main, baseCommit: sh(made.main, ['rev-parse', 'HEAD']).trim() }, previews);
const paths = (listing: string): string[] => listing.split('\0').filter((path) => path !== '').sort();

/** What each step of the app says about a worktree: the patch, the checkpoint, the folders that neither holds, a merge preview and the removal. */
async function steps(made: Repo, act: (cwd: string) => void): Promise<{ patch: string[]; checkpoint: string[]; left: (readonly string[])[]; preview: boolean; removed: boolean }> {
  const ws = spaces(made);
  const work = await prepare(ws, made);
  act(work.cwd);
  const { tree, notCollected } = await snapshotTree({ worktreePath: work.cwd, commonDir: made.commonDir, base: work.base! });
  const collected = await ws.collect(SWARM, 'worktree', work.cwd, work.base!);
  const preview = await prepare(ws, made, 'readonly', [{ agent: 'worktree', patchFile: collected.patchFile }]);
  const { removed } = await ws.removeWorktree({ swarmId: SWARM, agent: 'worktree', repo: made.main, cwd: work.cwd, branch: work.branch, base: work.base!, deleteBranch: false });
  return {
    patch: collected.numstat.map(({ path }) => path).sort(),
    checkpoint: paths(sh(made.main, ['diff-tree', '-r', '-z', '--name-only', work.base!, tree])),
    left: [collected.notCollected, notCollected],
    preview: preview.conflicts.length === 0 && existsSync(join(preview.cwd, 'new.txt')),
    removed,
  };
}

/** A project that ignores the folder of its submodule `<folder>/lib`, and the repository that the submodule comes from. */
function project(folder: string): { readonly made: Repo; readonly child: Repo } {
  const child = repo({ 'f.txt': 'f\n' });
  const made = repo({ '.gitignore': `/${folder.replace(/[^a-z]/g, '\\$&')}/\n` });
  sh(made.main, ['update-index', '--add', '--cacheinfo', `160000,${child.base},${folder}/lib`]);
  sh(made.main, ['commit', '-qm', 'submodule']);
  return { made, child };
}

describe('a submodule below an ignored folder', () => {
  const states: Record<string, { readonly act: (at: string, child: Repo) => void; readonly gone?: true; readonly left?: true }> = {
    'not checked out': { act: () => undefined },
    'checked out': { act: (at, child) => void sh(at, ['clone', '-q', child.main, '.']) },
    'edited': { act: (at, child) => (sh(at, ['clone', '-q', child.main, '.']), write(join(at, 'f.txt'), 'edited\n')), left: true },
    'replaced by files without a repository': { act: (at) => write(join(at, 'deep', 'file'), 'x\n'), left: true },
    'removed': { act: (at) => rmSync(at, { recursive: true }), gone: true },
  };
  it.each(Object.entries(states))('%s: each step takes the other changes', async (_, { act, gone, left }) => {
    const { made, child } = project('vendor');
    const patch = ['new.txt', ...(gone ? ['vendor/lib'] : [])];
    const names = left ? ['vendor/lib'] : [];
    expect(await steps(made, (cwd) => (act(join(cwd, 'vendor/lib'), child), write(join(cwd, 'new.txt'), 'new\n')))).toEqual({ patch, checkpoint: patch, left: [names, names], preview: true, removed: !left });
  });

  // The second folder is one that the name would match as a pattern.
  it.each([['my vendor'], ['!vendor'], [':vendor'], [':(top)vendor'], ['v*r[a]?', 'vendorab'], ['*', 'x'], ['\\v', 'v'], ['ünder']])('a folder with the name %s leaves out that folder alone', async (folder, other = 'other') => {
    const { made, child } = project(folder);
    const patch = [`${other}/lib/file`, 'new.txt'].sort();
    const act = (cwd: string): void => {
      sh(join(cwd, folder, 'lib'), ['clone', '-q', child.main, '.']);
      for (const path of patch) write(join(cwd, path), 'new\n');
    };
    expect(await steps(made, act)).toEqual({ patch, checkpoint: patch, left: [[], []], preview: true, removed: true });
  });
});

describe('a readonly worktree that cannot be read', () => {
  it.each(['a broken index', 'a nested repository'])('%s keeps it until the user gives up its content', async (kind) => {
    const made = repo();
    const ws = spaces(made);
    const { cwd, base } = await prepare(ws, made, 'readonly');
    if (kind === 'a broken index') writeFileSync(join(sh(cwd, ['rev-parse', '--absolute-git-dir']).trim(), 'index'), 'broken');
    else sh(cwd, ['clone', '-q', made.main, 'nested']);
    if (kind === 'a broken index') await expect(ws.collect(SWARM, 'readonly', cwd, base!), 'the collection').rejects.toThrow(/^(error|fatal): /);
    const reason = await ws.removeReadonly(made.main, cwd, base).then(() => 'none', (error: Error) => error.message);
    expect(reason, 'the reason of Git without its command line').toMatch(kind === 'a broken index' ? /^(error|fatal): (?!.*--git-dir)/ : /^not collected: nested repository: "nested"/);
    expect(existsSync(cwd), 'the worktree stays').toBe(true);
    await ws.removeReadonly(made.main, cwd, base, true);
    expect(existsSync(cwd), 'the worktree is gone').toBe(false);
    expect(sh(made.main, ['worktree', 'list', '--porcelain']), 'the worktrees that the repository lists').not.toContain(cwd);
  });
});
