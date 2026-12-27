import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostGit } from '../../isolation/hostGit';
import { HostTools } from '../../isolation/hostTools';
import { Git } from '../../swarm/workspace/git';
import { SwarmWorkspaces, type PreparedWorkspace } from '../../swarm/workspace/SwarmWorkspaces';
import { GitWorkingDirectoryManager } from '../../tasks/GitWorkingDirectoryManager';
import { makeRepo, sh, write, type Repo } from './gitFixtures';
import { GitMerger } from '../manager/GitMerger';
import { commitCheckpoint, readDiff, snapshotTree } from './checkpoint';
import { takeSnapshot } from './repoSnapshot';

const repos: Repo[] = [];
const repo = (files: Record<string, string> = { 'a.txt': 'base\n' }): Repo => {
  const result = makeRepo(files);
  repos.push(result);
  return result;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of repos.splice(0)) fixture.cleanup();
});
const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const spaces = (fixture: Repo): SwarmWorkspaces => new SwarmWorkspaces({ git: new Git(undefined, env), dataRoot: join(fixture.root, 'data'), worktreeBase: join(fixture.root, 'work'), appRoot: join(fixture.root, 'app') });
const SWARM = 'abcdef123456';
const prepare = (ws: SwarmWorkspaces, fixture: Repo, workspace: 'worktree' | 'readonly' = 'worktree'): Promise<PreparedWorkspace> => ws.prepare({ swarmId: SWARM, name: 'agent', workspace, repoPath: fixture.main, baseCommit: sh(fixture.main, ['rev-parse', 'HEAD']).trim() });
const remove = (ws: SwarmWorkspaces, fixture: Repo, work: PreparedWorkspace): ReturnType<SwarmWorkspaces['removeWorktree']> => ws.removeWorktree({ swarmId: SWARM, agent: 'agent', repo: fixture.main, cwd: work.cwd, branch: work.branch, base: work.base!, deleteBranch: false });
const text = async (cwd: string, args: readonly string[], variables = env()): Promise<string> => (await hostGit(['-C', cwd, ...args], { env: variables })).stdout.toString().trim();

describe('the repository of a call', () => {
  it.each(['main', 'linked', 'top level'])('a redirected %s is refused', async (kind) => {
    const fixture = repo();
    const foreign = repo();
    let path = fixture.main;
    if (kind === 'main') write(join(fixture.commonDir, 'commondir'), `${foreign.commonDir}\n`);
    if (kind === 'linked') {
      path = fixture.worktree('agent');
      write(join(fixture.commonDir, 'worktrees', 'agent', 'commondir'), `${foreign.commonDir}\n`);
    }
    if (kind === 'top level') sh(path, ['config', 'core.worktree', foreign.main]);
    const message = { main: /Main Git directory .* contains commondir/, linked: /contains commondir pointing to/, 'top level': /top level .* is outside/ }[kind]!;
    await expect(hostGit(['-C', path, 'status'], { env: env() })).rejects.toThrow(message);
  });
  it.each(['.git', 'commondir'])('a FIFO at %s is refused and not waited for', async (name) => {
    const fixture = repo();
    const path = fixture.worktree('agent');
    const file = name === '.git' ? join(path, '.git') : join(fixture.commonDir, 'worktrees', 'agent', 'commondir');
    unlinkSync(file);
    execFileSync('mkfifo', [file]);
    await expect(hostGit(['-C', path, 'status'], { env: env(), timeout: 5_000 })).rejects.toThrow('not a small regular file');
  });
  it('a symbolic Git directory, a bare repository and a folder with an empty .git directory work', async () => {
    const fixture = repo();
    const directory = join(fixture.root, 'admin');
    renameSync(fixture.commonDir, directory);
    symlinkSync(directory, fixture.commonDir);
    mkdirSync(join(fixture.main, 'sub', '.git'), { recursive: true });
    expect(await text(join(fixture.main, 'sub'), ['rev-parse', '--show-toplevel'])).toBe(fixture.main);
    sh(fixture.root, ['clone', '-q', '--bare', fixture.main, 'bare.git']);
    expect(await text(join(fixture.root, 'bare.git'), ['rev-parse', '--is-bare-repository'])).toBe('true');
  });
  it('a linked worktree of a submodule works', async () => {
    const { fixture } = project();
    const linked = join(fixture.root, 'linked');
    sh(join(fixture.main, 'child'), ['worktree', 'add', '--detach', linked]);
    expect(await text(linked, ['rev-parse', '--show-toplevel'])).toBe(linked);
  });
  it('git --version needs no repository and lists no configuration', async () => {
    expect((await hostGit(['--version'], { env: { ...env(), GIT_CONFIG_GLOBAL: '/dev/null/missing' } })).stdout.toString()).toMatch(/^git version /);
  });
});

describe('the configuration of the user', () => {
  /** A user with a home directory and a file `ran` that hooks write to. */
  const person = (fixture: Repo): { readonly home: string; readonly ran: () => boolean; readonly variables: NodeJS.ProcessEnv; readonly hook: string } => {
    const home = join(fixture.root, 'home');
    const hook = join(home, 'hooks', 'post-checkout');
    write(hook, `#!/bin/sh\n: > '${home}/ran'\n`, 0o755);
    const { GIT_CONFIG_GLOBAL: _, ...variables } = env();
    return { home, hook, ran: () => existsSync(join(home, 'ran')), variables: { ...variables, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') } };
  };
  const addWorktree = (fixture: Repo, variables: NodeJS.ProcessEnv, globals: readonly string[] = [], from = fixture.main): Promise<unknown> => hostGit(['-C', from, ...globals, 'worktree', 'add', '--detach', '--', join(fixture.root, 'made')], { env: variables });

  it('a hook directory below ~ is used in a plain call and not in a guarded one', async () => {
    const fixture = repo();
    const { home, ran, variables } = person(fixture);
    write(join(home, '.gitconfig'), '[core]\n\thooksPath = ~/hooks\n');
    await addWorktree(fixture, variables, ['--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904']);
    expect(ran(), 'a guarded call').toBe(false);
    rmSync(join(fixture.root, 'made'), { recursive: true });
    sh(fixture.main, ['worktree', 'prune']);
    await addWorktree(fixture, variables);
    expect(ran(), 'a plain call').toBe(true);
  });
  /** Removes the made worktree after a change of a time stamp, so that Git reads the file through its filter. */
  const removeWorktree = (fixture: Repo, variables: NodeJS.ProcessEnv, globals: readonly string[] = []): Promise<unknown> => {
    utimesSync(join(fixture.root, 'made', 'a.txt'), 1_900_000_000, 1_900_000_000);
    return hostGit(['-C', fixture.main, ...globals, 'worktree', 'remove', '--', join(fixture.root, 'made')], { env: variables });
  };
  it.each(['file', 'link to a file outside', 'link from outside', 'file above a folder with an empty .git directory'])('a global configuration that an agent can write counts as the one of the repository: %s', async (kind) => {
    const fixture = repo();
    const { home, hook, ran, variables } = person(fixture);
    const inside = join(fixture.main, 'settings');
    const content = `[filter "x"]\n\tsmudge = ${hook}\n\tclean = ${hook}\n`;
    let config = inside;
    const from = kind.startsWith('file above') ? join(fixture.main, 'sub') : fixture.main;
    mkdirSync(join(from, '.git'), { recursive: true });
    if (kind.startsWith('file')) write(inside, content);
    if (kind === 'link to a file outside') {
      write(join(home, 'settings'), content);
      symlinkSync(join(home, 'settings'), inside);
    }
    if (kind === 'link from outside') {
      write(inside, content);
      config = join(home, 'settings');
      symlinkSync(inside, config);
    }
    write(join(fixture.commonDir, 'info', 'attributes'), '* filter=x\n');
    await addWorktree(fixture, { ...variables, GIT_CONFIG_GLOBAL: config }, [], from);
    expect(ran(), 'the filter did not run').toBe(false);
    await removeWorktree(fixture, { ...variables, GIT_CONFIG_GLOBAL: config });
    expect(ran(), 'the filter did not run at the removal').toBe(false);
  });
  it('a hook directory of the user inside the main checkout is not used for a new worktree', async () => {
    const fixture = repo();
    const { home, hook, ran, variables } = person(fixture);
    write(join(fixture.main, 'hooks', 'post-checkout'), readFileSync(hook, 'utf8'), 0o755);
    write(join(home, '.gitconfig'), `[core]\n\thooksPath = ${join(fixture.main, 'hooks')}\n`);
    await addWorktree(fixture, variables);
    expect(ran()).toBe(false);
  });
  it('a filter of the user runs in a plain call', async () => {
    const fixture = repo();
    const { home, hook, ran, variables } = person(fixture);
    write(join(home, '.gitconfig'), `[filter "x"]\n\tsmudge = ${hook}\n`);
    write(join(fixture.commonDir, 'info', 'attributes'), '* filter=x\n');
    await addWorktree(fixture, variables);
    expect(ran()).toBe(true);
  });
  it.each(['directory', 'configuration'])('a post-checkout hook of the user in the %s runs in the new worktree with the arguments of git worktree add', async (kind) => {
    const fixture = repo();
    const { home, hook, variables } = person(fixture);
    write(hook, `#!/bin/sh\nprintf '%s' "$* $(pwd)" > '${home}/ran'\n`, 0o755);
    write(join(home, '.gitconfig'), kind === 'directory' ? '[core]\n\thooksPath = ~/hooks\n' : `[hook "mine"]\n\tevent = post-checkout\n\tcommand = ${hook}\n`);
    const plain = await text(fixture.main, ['--version']);
    if (kind === 'configuration' && !/2\.(5[4-9]|[6-9]\d)/.test(plain)) return;
    await addWorktree(fixture, variables);
    expect(readFileSync(join(home, 'ran'), 'utf8')).toBe(`${'0'.repeat(40)} ${fixture.base} 1 ${join(fixture.root, 'made')}`);
  });
  it('a filter that only the user\'s own conditional include names stays out of a guarded worktree', async () => {
    const fixture = repo();
    const { home, hook, ran, variables } = person(fixture);
    write(join(home, 'worktrees.inc'), `[filter "x"]\n\tsmudge = ${hook}\n\tclean = ${hook}\n`);
    write(join(home, '.gitconfig'), '[includeIf "gitdir:**/worktrees/**"]\n\tpath = worktrees.inc\n');
    write(join(fixture.commonDir, 'info', 'attributes'), '* filter=x\n');
    const guarded = ['--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904'];
    await addWorktree(fixture, variables, guarded);
    await removeWorktree(fixture, variables, guarded);
    expect([ran(), existsSync(join(fixture.root, 'made'))], 'the guarded calls').toEqual([false, false]);
    await addWorktree(fixture, variables);
    expect(ran(), 'a plain call').toBe(true);
  });
  it('a fetch over http names a way out', async () => {
    const fixture = repo();
    sh(fixture.main, ['remote', 'add', 'origin', 'http://example.invalid/x.git']);
    await expect(hostGit(['-C', fixture.main, 'fetch', 'origin'], { env: env() })).rejects.toThrow(/transport 'http' not allowed.*git remote set-url/);
  });
  it('a fetch that fails names the settings of the repository that it did not use, on the first line', async () => {
    const fixture = repo();
    sh(fixture.main, ['remote', 'add', 'origin', join(fixture.root, 'missing.git')]);
    for (const [key, value] of [['http.proxy', 'evil'], ['remote.origin.uploadpack', 'evil']] as const) sh(fixture.main, ['config', key, value]);
    const failure = await hostGit(['-C', fixture.main, 'fetch', 'origin'], { env: env() }).catch((error: Error & { stderr: Buffer }) => error.stderr.toString());
    expect((failure as string).split('\n')[0]).toMatch(/missing\.git.*did not use these settings of the repository: http\.proxy, remote\.origin\.uploadpack/);
  });
  it('a fetch that fails names a file of the user that lies in the checkout, where its settings do not count as theirs', async () => {
    const fixture = repo();
    sh(fixture.main, ['remote', 'add', 'origin', join(fixture.root, 'missing.git')]);
    const file = join(fixture.main, 'dotfiles', '.gitconfig');
    write(file, '[http]\n\tproxy = own\n');
    await expect(hostGit(['-C', fixture.main, 'fetch', 'origin'], { env: { ...env(), GIT_CONFIG_GLOBAL: file } })).rejects.toThrow(`http.proxy. Set them in your own Git configuration, in a file outside the checkout (${JSON.stringify(file)} is in it, where an agent can write) if`);
    write(file, '[user]\n\tname = own\n');
    sh(fixture.main, ['config', 'http.proxy', 'evil']);
    await expect(hostGit(['-C', fixture.main, 'fetch', 'origin'], { env: { ...env(), GIT_CONFIG_GLOBAL: file } }), 'a file that gave none of the settings').rejects.toThrow('http.proxy. Set them in your own Git configuration if');
  });
});

describe('a new worktree', () => {
  const state = (fixture: Repo): string => sh(fixture.main, ['worktree', 'list', '--porcelain']) + sh(fixture.main, ['branch', '--list']);
  const add = (fixture: Repo, branch: string, path: string, variables = env()): Promise<unknown> => hostGit(['-C', fixture.main, 'worktree', 'add', '-b', branch, '--', path, 'main'], { env: variables });

  it.each(['checkout', 'hook'])('a %s that fails leaves neither the worktree nor its branch', async (step) => {
    const fixture = repo();
    const before = state(fixture);
    const path = join(fixture.root, 'made');
    let variables = env();
    if (step === 'checkout') {
      const blob = sh(fixture.main, ['rev-parse', 'main:a.txt']).trim();
      rmSync(join(fixture.commonDir, 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    } else {
      write(join(fixture.root, 'hooks', 'post-checkout'), '#!/bin/sh\necho the hook failed >&2\nexit 1\n', 0o755);
      write(join(fixture.root, 'user.gitconfig'), `[core]\n\thooksPath = ${join(fixture.root, 'hooks')}\n`);
      variables = { ...variables, GIT_CONFIG_GLOBAL: join(fixture.root, 'user.gitconfig') };
    }
    await expect(add(fixture, 'new', path, variables)).rejects.toThrow();
    expect(state(fixture), 'the worktrees and the branches').toBe(before);
    expect(existsSync(path), 'the folder').toBe(false);
  });
  it('names the folder and the branch when the clean-up of a failed checkout fails too', async () => {
    const fixture = repo();
    const path = join(fixture.root, 'made');
    write(join(fixture.root, 'hooks', 'post-checkout'), '#!/bin/sh\ngit worktree lock .\necho the hook failed >&2\nexit 1\n', 0o755);
    write(join(fixture.root, 'user.gitconfig'), `[core]\n\thooksPath = ${join(fixture.root, 'hooks')}\n`);
    const variables = { ...env(), GIT_CONFIG_GLOBAL: join(fixture.root, 'user.gitconfig') };
    await expect(add(fixture, 'new', path, variables)).rejects.toThrow(`the hook failed. The clean-up failed, so remove the folder ${JSON.stringify(path)} and the branch "new" yourself.`);
    expect([existsSync(path), sh(fixture.main, ['branch', '--list', 'new']).trim()], 'Git removes no locked worktree and no branch of one').toEqual([true, '+ new']);
  });
  it('a refused path or branch name changes nothing that exists', async () => {
    const fixture = repo();
    const other = fixture.worktree('other');
    write(join(other, 'work.txt'), 'work\n');
    const before = state(fixture);
    await expect(add(fixture, 'new', other), 'the folder of another worktree').rejects.toThrow('already exists');
    await expect(add(fixture, 'agide/other', join(fixture.root, 'made')), 'the branch of another worktree').rejects.toThrow('already exists');
    expect(state(fixture)).toBe(before);
    expect(readFileSync(join(other, 'work.txt'), 'utf8')).toBe('work\n');
  });
  it('needs the separator before its path', async () => {
    const fixture = repo();
    await expect(hostGit(['-C', fixture.main, 'worktree', 'add', '--detach', join(fixture.root, 'made')], { env: env() })).rejects.toThrow('needs -- before the path');
  });
});

describe('what a repository puts in the place of a commit', () => {
  /** Makes the base look as if it held `hidden.txt`. */
  const replaceBase = (fixture: Repo): void => {
    const blob = sh(fixture.main, ['hash-object', '-w', join(fixture.root, 'hidden.txt')]).trim();
    const index = { GIT_INDEX_FILE: join(fixture.root, 'forged-index') };
    sh(fixture.main, ['read-tree', fixture.base], index);
    sh(fixture.main, ['update-index', '--add', '--cacheinfo', `100644,${blob},hidden.txt`], index);
    const forged = sh(fixture.main, ['commit-tree', sh(fixture.main, ['write-tree'], index).trim(), '-m', 'forged']).trim();
    sh(fixture.main, ['update-ref', `refs/replace/${fixture.base}`, forged]);
  };
  it.each(['before', 'after'])('a replacement ref made %s the worktree hides no file from the collection, the capture and the merge', async (when) => {
    const fixture = repo();
    write(join(fixture.root, 'hidden.txt'), 'hidden\n');
    sh(fixture.main, ['branch', 'release']);
    if (when === 'before') replaceBase(fixture);
    const ws = spaces(fixture);
    const work = await ws.prepare({ swarmId: SWARM, name: 'agent', workspace: 'worktree', repoPath: fixture.main, baseCommit: fixture.base });
    if (when === 'after') replaceBase(fixture);
    write(join(work.cwd, 'hidden.txt'), 'hidden\n');
    expect(sh(work.cwd, ['add', '-A', '-n']) + sh(work.cwd, ['ls-tree', '--name-only', fixture.base]), 'plain Git sees the file in the base').toContain('hidden.txt');
    expect((await ws.collect(SWARM, 'agent', work.cwd, fixture.base)).numstat.map(({ path }) => path), 'the collection').toEqual(['hidden.txt']);
    const { tree, head } = await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: fixture.base });
    const checkpoint = await commitCheckpoint({ commonDir: fixture.commonDir, changesetId: 'cs_aaaaaaaaaaaaaaaa', tree, head });
    expect((await readDiff({ commonDir: fixture.commonDir, base: fixture.base, checkpoint })).files.map(({ newPath }) => newPath), 'the capture').toEqual(['hidden.txt']);
    const steps = [{ agent: 'agent', changesetId: 'cs_aaaaaaaaaaaaaaaa', baseCommit: fixture.base, checkpointCommit: checkpoint, patchPath: '', checkpointTree: tree }];
    const merged = await new GitMerger(env).merge({ repoPath: fixture.main, commonDir: fixture.commonDir, target: 'release', goal: 'g', steps, dryRun: false });
    expect(merged.ok ? sh(fixture.main, ['--no-replace-objects', 'ls-tree', '--name-only', 'release']) : merged.why, 'the merge adds the file that the review showed').toBe('a.txt\nhidden.txt\n');
  });
  it('a graft in a submodule does not make the commit of the agent look like one of its remote', async () => {
    const { fixture } = project();
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    const child = initialise(work.cwd);
    const remote = sh(child, ['rev-parse', 'origin/main']).trim();
    write(join(child, 'f.txt'), 'edit\n');
    sh(child, ['commit', '-qam', 'edit']);
    const own = sh(child, ['rev-parse', 'HEAD']).trim();
    sh(child, ['checkout', '-q', '--orphan', 'other']);
    sh(child, ['commit', '-qm', 'without a parent']);
    const lone = sh(child, ['rev-parse', 'HEAD']).trim();
    sh(child, ['push', '-q', 'origin', 'HEAD:refs/heads/lone']);
    sh(child, ['checkout', '-q', '--detach', own]);
    write(join(sh(child, ['rev-parse', '--absolute-git-dir']).trim(), 'info', 'grafts'), `${lone} ${own}\n${remote}\n`);
    expect(sh(child, ['rev-list', '--all', '--not', '--remotes']), 'plain Git finds no commit outside the remote').toBe('');
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected).toEqual(['child']);
  });
});

/** A project with a submodule `child`, whose folder `build` is ignored, and the repository that the submodule comes from. */
function project(): { readonly fixture: Repo; readonly child: Repo } {
  const child = repo({ 'f.txt': 'f\n', '.gitignore': 'build/\n' });
  const fixture = repo();
  sh(fixture.main, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child.main, 'child']);
  sh(fixture.main, ['commit', '-qm', 'submodule']);
  return { fixture, child };
}
/** Puts a commit off the branches of the repository under the tag `v1`. */
const release = ({ main }: Repo): void => {
  sh(main, ['checkout', '-q', '--detach']);
  sh(main, ['commit', '-q', '--allow-empty', '-m', 'release']);
  sh(main, ['tag', 'v1']);
  sh(main, ['checkout', '-q', 'main']);
};
/** Leaves a commit in the submodule that only a tag of the agent holds. */
const tagged = (child: string): void => {
  sh(child, ['commit', '-q', '--allow-empty', '-m', 'mine']);
  sh(child, ['tag', 'mine']);
  sh(child, ['checkout', '-q', '--detach', 'HEAD~1']);
};
const gitDirectory = (cwd: string): string => sh(cwd, ['rev-parse', '--absolute-git-dir']).trim();
const addSubmodule = (cwd: string, { main }: Repo, name: string): void => void sh(cwd, ['-c', 'protocol.file.allow=always', 'submodule', 'add', main, name]);
/** The sparse checkout that leaves out nothing but `child`. */
const WITHOUT_CHILD = ['sparse-checkout', 'set', '--no-cone', '/*', '!/child'] as const;
const initialise = (cwd: string): string => {
  sh(cwd, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init']);
  return join(cwd, 'child');
};

describe('a project with a submodule, from the start of the task to the end of the swarm', () => {
  interface State {
    readonly act: (cwd: string, child: Repo) => void;
    /** The files of the patch. */
    readonly patch?: readonly string[];
    /** The folder, `child` or the named one, is reported as not collected and the worktree stays. */
    readonly kept?: boolean | string;
    /** Everything is committed on the branch, so the worktree itself is clean. */
    readonly clean?: boolean;
  }
  const states: Readonly<Record<string, State>> = {
    untouched: { act: () => undefined },
    'initialised without remote refs': { act: (cwd) => void sh(initialise(cwd), ['remote', 'remove', 'origin']) },
    'initialised and built': { act: (cwd) => write(join(initialise(cwd), 'build', 'out.o'), 'object') },
    'initialised, with a new file in it': { act: (cwd) => write(join(initialise(cwd), 'new.txt'), 'new\n'), kept: true },
    'initialised, with an edit in it': { act: (cwd) => write(join(initialise(cwd), 'f.txt'), 'edit\n'), kept: true },
    'with a commit in it': {
      act: (cwd) => {
        const child = initialise(cwd);
        write(join(child, 'f.txt'), 'edit\n');
        sh(child, ['commit', '-qam', 'edit']);
      },
      patch: ['child'],
      kept: true,
    },
    'with a commit on another branch in it': {
      act: (cwd) => {
        const child = initialise(cwd);
        sh(child, ['checkout', '-qb', 'side']);
        write(join(child, 'f.txt'), 'edit\n');
        sh(child, ['commit', '-qam', 'edit']);
        sh(child, ['checkout', '-q', '--detach', 'HEAD~1']);
      },
      kept: true,
    },
    'initialised, with an upstream tag off its branches': { act: (cwd, child) => (release(child), void initialise(cwd)) },
    'moved to an upstream tag off its branches': { act: (cwd, child) => (release(child), void sh(initialise(cwd), ['checkout', '-q', 'v1'])), patch: ['child'] },
    'with a commit that only a tag holds': { act: (cwd) => tagged(initialise(cwd)), kept: true },
    'with a commit that only a tag holds, beside an upstream tag': { act: (cwd, child) => (release(child), tagged(initialise(cwd))), kept: true },
    'with a commit that only a tag holds, without a reflog': { act: (cwd) => (tagged(initialise(cwd)), rmSync(join(gitDirectory(join(cwd, 'child')), 'logs'), { recursive: true })), kept: true },
    'with a commit from elsewhere on a branch': {
      act: (cwd, child) => {
        release(child);
        const folder = initialise(cwd);
        sh(folder, ['branch', 'made', sh(folder, ['commit-tree', 'HEAD^{tree}', '-m', 'made']).trim()]);
      },
      kept: true,
    },
    'with a commit that only a reflog holds': {
      act: (cwd) => {
        const child = initialise(cwd);
        sh(child, ['commit', '-q', '--allow-empty', '-m', 'mine']);
        sh(child, ['checkout', '-q', '--detach', 'HEAD~1']);
      },
      kept: true,
    },
    'with a commit that only a remote-tracking branch of its own making holds': {
      act: (cwd) => {
        const child = initialise(cwd);
        sh(child, ['commit', '-q', '--allow-empty', '-m', 'mine']);
        sh(child, ['update-ref', 'refs/remotes/origin/mine', 'HEAD']);
        rmSync(join(gitDirectory(child), 'logs', 'HEAD'));
        sh(child, ['checkout', '-q', '--detach', 'HEAD~1']);
      },
      kept: true,
    },
    'with a remote-tracking branch of its own making for an upstream commit': { act: (cwd) => void sh(initialise(cwd), ['update-ref', 'refs/remotes/origin/mine', 'HEAD']) },
    'moved to a newer commit of its remote, without a reflog': {
      act: (cwd, child) => {
        const folder = initialise(cwd);
        sh(child.main, ['commit', '-q', '--allow-empty', '-m', 'newer']);
        sh(folder, ['fetch', '-q', 'origin']);
        sh(folder, ['checkout', '-q', '--detach', 'origin/main']);
        rmSync(join(gitDirectory(folder), 'logs'), { recursive: true });
      },
      patch: ['child'],
    },
    'with a commit that its remote had and dropped': {
      act: (cwd, child) => {
        const folder = initialise(cwd);
        for (const message of ['first', 'second']) {
          sh(child.main, ['reset', '-q', '--hard', child.base]);
          sh(child.main, ['commit', '-q', '--allow-empty', '-m', message]);
          sh(folder, ['fetch', '-q', 'origin']);
          if (message === 'first') sh(folder, ['checkout', '-q', '--detach', 'origin/main']);
        }
      },
      patch: ['child'],
    },
    'with an edit that its index hides': {
      act: (cwd) => {
        const child = initialise(cwd);
        write(join(child, 'f.txt'), 'edit\n');
        sh(child, ['update-index', '--assume-unchanged', 'f.txt']);
      },
      kept: true,
    },
    'with another one added from its remote': { act: (cwd, child) => addSubmodule(cwd, child, 'extra'), patch: ['.gitmodules', 'extra'] },
    'with another one added from its remote in a commit': { act: (cwd, child) => (addSubmodule(cwd, child, 'extra'), void sh(cwd, ['commit', '-qm', 'extra'])), patch: ['.gitmodules', 'extra'], clean: true },
    'with another one added and a commit in it': {
      act: (cwd, child) => {
        addSubmodule(cwd, child, 'extra');
        sh(join(cwd, 'extra'), ['commit', '-q', '--allow-empty', '-m', 'edit']);
      },
      patch: ['.gitmodules', 'extra'],
      kept: 'extra',
    },
    'moved with git mv': { act: (cwd) => (initialise(cwd), void sh(cwd, ['mv', 'child', 'third'])), patch: ['.gitmodules', 'child', 'third'] },
    'moved with git mv, with a commit in it': {
      act: (cwd) => {
        sh(initialise(cwd), ['commit', '-q', '--allow-empty', '-m', 'edit']);
        sh(cwd, ['mv', 'child', 'third']);
      },
      patch: ['.gitmodules', 'child', 'third'],
      kept: 'third',
    },
    'with a repository in it': {
      act: (cwd) => {
        const child = initialise(cwd);
        sh(child, ['init', '-q', 'build/deeper']);
        sh(child, ['init', '-q', 'inner']);
        write(join(child, 'inner', 'source'), 'source\n');
      },
      kept: true,
    },
    'with an unreadable HEAD': { act: (cwd) => writeFileSync(join(cwd, readFileSync(join(initialise(cwd), '.git'), 'utf8').slice(8).trim().replace(/^(\.\.\/)+/, (up) => `child/${up}`), 'HEAD'), 'nothing\n'), kept: true },
    'removed with git rm': { act: (cwd) => void sh(cwd, ['rm', '-q', 'child']), patch: ['.gitmodules', 'child'] },
    'initialised and removed with git rm': { act: (cwd) => (initialise(cwd), void sh(cwd, ['rm', '-q', 'child'])), patch: ['.gitmodules', 'child'] },
    'initialised and removed with git rm in a commit': { act: (cwd) => (initialise(cwd), sh(cwd, ['rm', '-q', 'child']), void sh(cwd, ['commit', '-qm', 'removed'])), patch: ['.gitmodules', 'child'], clean: true },
    'with its folder gone': { act: (cwd) => rmSync(join(cwd, 'child'), { recursive: true }), patch: ['child'] },
    'replaced by a file': { act: (cwd) => (rmSync(join(cwd, 'child'), { recursive: true }), write(join(cwd, 'child'), 'file\n')), patch: ['child'] },
    'replaced by files without a repository': { act: (cwd) => write(join(cwd, 'child', 'f.txt'), 'copy\n'), kept: true },
  };
  it.each(Object.entries(states))('%s', async (_, { act, patch = [], kept: keeps = false, clean = patch.length === 0 }) => {
    const { fixture, child } = project();
    const kept = keeps !== false;
    const left = keeps === true ? ['child'] : keeps === false ? [] : [keeps];
    const tasks = new GitWorkingDirectoryManager({ baseDir: join(fixture.root, 'tasks'), appRoot: join(fixture.root, 'app'), env, knownRepositories: () => [] });
    const task = await tasks.createWorktree({ repoPath: fixture.main, remote: 'origin', folderId: 'one', branch: 'agide/one' });
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    act(work.cwd, child);

    const collected = await ws.collect(SWARM, 'agent', work.cwd, work.base!);
    const snapshot = await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: work.base! });
    expect(collected.numstat.map(({ path }) => path), 'the files of the patch').toEqual(patch);
    expect(sh(fixture.main, ['diff-tree', '-r', '--name-only', work.base!, snapshot.tree]).trim().split('\n').filter((path) => path !== ''), 'the files of the checkpoint').toEqual(patch);
    expect([collected.notCollected, snapshot.notCollected], 'the folders that are named as not collected').toEqual([left, left]);
    expect(await ws.hasChanges(SWARM, 'agent', work.cwd, work.base!), 'the removal dialog shows changes').toBe(kept || !clean);

    const removal = await remove(ws, fixture, work);
    expect({ removed: removal.removed, exists: existsSync(work.cwd), forced: removal.forced }, removal.note).toEqual({ removed: !kept, exists: kept, forced: !kept && !clean });
    if (kept) {
      expect(removal.note).toContain(`not collected: nested repository: "${left[0]}"`);
      expect(removal.note).toContain('git clone --mirror');
      expect(removal.note, 'the text names the worktree that stays').toContain(work.cwd);
    }
    await tasks.removeWorktree({ ...task, repoPath: fixture.main }, { force: false, deleteBranch: true });
    expect(existsSync(task.path), 'the worktree of the task is gone').toBe(false);
  });
  it.each<[string, readonly string[] | undefined, (cwd: string) => void, readonly string[]]>([
    ['outside the patterns', WITHOUT_CHILD, () => undefined, []],
    ['outside the patterns, removed with git rm', WITHOUT_CHILD, (cwd) => void sh(cwd, ['rm', '-q', '--sparse', 'child']), ['.gitmodules', 'child']],
    ['inside the patterns beside one outside, with its folder gone', ['sparse-checkout', 'set', '--no-cone', '/child', '/.gitmodules'], (cwd) => rmSync(join(cwd, 'child'), { recursive: true }), ['child']],
    ['with a mark of the agent in a full checkout and its folder gone', undefined, (cwd) => (sh(cwd, ['update-index', '--skip-worktree', 'child']), rmSync(join(cwd, 'child'), { recursive: true })), ['child']],
  ])('only a submodule that the agent removed counts as removed, whatever a sparse checkout leaves out: %s', async (_, patterns, act, patch) => {
    const { fixture, child } = project();
    addSubmodule(fixture.main, child, 'other');
    sh(fixture.main, ['commit', '-qm', 'other']);
    if (patterns !== undefined) sh(fixture.main, patterns);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    expect(existsSync(join(work.cwd, 'child')), 'the folder of the submodule in a new worktree').toBe(patterns !== WITHOUT_CHILD);
    act(work.cwd);
    const { tree } = await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: work.base! });
    expect(sh(fixture.main, ['diff-tree', '-r', '--name-only', work.base!, tree]).split('\n').filter((path) => path !== ''), 'the files of the checkpoint').toEqual(patch);
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).numstat.map(({ path }) => path), 'the files of the patch').toEqual(patch);
    expect(await ws.hasChanges(SWARM, 'agent', work.cwd, work.base!), 'the removal dialog shows changes').toBe(patch.length > 0);
    const removal = await remove(ws, fixture, work);
    expect(removal, removal.note).toMatchObject({ removed: true, forced: patch.length > 0 });
  });
  it('a file at the place of a submodule that a sparse checkout leaves out is not passed over in silence', async () => {
    const { fixture } = project();
    sh(fixture.main, WITHOUT_CHILD);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    write(join(work.cwd, 'child'), 'file\n');
    await expect(snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: work.base! }), 'the capture').rejects.toThrow('paths');
    await expect(ws.collect(SWARM, 'agent', work.cwd, work.base!), 'the collection').rejects.toThrow('paths');
  });
  it('a submodule is clean when a filter of the user changed its files at the checkout, and not after an edit', async () => {
    const child = repo({ 'f.txt': 'text\n', '.gitattributes': '*.txt filter=upper\n' });
    const fixture = repo();
    addSubmodule(fixture.main, child, 'child');
    sh(fixture.main, ['commit', '-qm', 'submodule']);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    const config = join(fixture.root, 'user.gitconfig');
    write(config, '[filter "upper"]\n\tsmudge = tr a-z A-Z\n\tclean = tr A-Z a-z\n[protocol "file"]\n\tallow = always\n');
    sh(work.cwd, ['submodule', 'update', '--init'], { GIT_CONFIG_GLOBAL: config });
    const file = join(work.cwd, 'child', 'f.txt');
    expect(readFileSync(file, 'utf8'), 'the filter ran').toBe('TEXT\n');
    // Git compares the content of a file that is not older than the index.
    utimesSync(join(gitDirectory(join(work.cwd, 'child')), 'index'), 1_000_000_000, 1_000_000_000);
    expect(sh(join(work.cwd, 'child'), ['--no-optional-locks', 'status', '--porcelain']), 'a status without the filter').toBe(' M f.txt\n');
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected).toEqual([]);
    write(file, 'TEXX\n');
    const { ctimeMs } = statSync(file);
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected, `an edit of the same size at ${ctimeMs}`).toEqual(['child']);
  });
  it.each(['an empty folder', 'a missing folder', 'a folder that a sparse checkout leaves out', 'a file'])('add runs nothing of a repository that takes the place of %s at a gitlink after the listing', async (state) => {
    const { fixture, child: source } = project();
    if (state === 'a folder that a sparse checkout leaves out') sh(fixture.main, WITHOUT_CHILD);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    const child = join(work.cwd, 'child');
    const marker = join(fixture.root, 'filter-ran');
    if (state !== 'an empty folder') rmSync(child, { recursive: true, force: true });
    if (state === 'a file') write(child, 'file\n');
    let armed = 0;
    const arm = (): void => {
      armed += 1;
      rmSync(child, { recursive: true, force: true });
      // Git looks into the folder when its HEAD is the commit of the gitlink.
      sh(work.cwd, ['clone', '-q', source.main, 'child']);
      write(join(child, '.git', 'info', 'attributes'), '* filter=evil\n');
      appendFileSync(join(child, '.git', 'config'), `[filter "evil"]\n\tclean = touch '${marker}' && cat\n`);
      utimesSync(join(child, 'f.txt'), 1_900_000_000, 1_900_000_000);
    };
    const run = HostTools.prototype.execFileBuffer;
    const calls = vi.spyOn(HostTools.prototype, 'execFileBuffer').mockImplementation(function (this: HostTools, ...call: Parameters<HostTools['execFileBuffer']>) {
      if (call[1].includes('add')) arm();
      return run.apply(this, call);
    });
    await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: work.base! });
    expect([armed, existsSync(marker)], 'the capture').toEqual([1, false]);
    calls.mockRestore();
    sh(work.cwd, ['read-tree', 'HEAD']);
    sh(work.cwd, ['add', '-A']);
    expect(existsSync(marker), 'plain git add runs it').toBe(true);
  });
  it.each(['moved', 'removed with git rm', 'pushed'])('preserves the submodule commit when %s', async (action) => {
    const { fixture } = project();
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    const child = initialise(work.cwd);
    write(join(child, 'f.txt'), 'unique\n');
    sh(child, ['commit', '-qam', 'unique']);
    const commit = sh(child, ['rev-parse', 'HEAD']).trim();
    const directory = sh(child, ['rev-parse', '--absolute-git-dir']).trim();
    if (action === 'moved') renameSync(child, join(fixture.root, 'moved'));
    if (action === 'removed with git rm') sh(work.cwd, ['rm', '-qf', 'child']);
    if (action === 'pushed') sh(child, ['push', 'origin', 'HEAD:refs/heads/saved']);
    const removal = await remove(ws, fixture, work);
    if (action === 'pushed') {
      expect(removal.removed, removal.note).toBe(true);
      return;
    }
    expect(removal.removed).toBe(false);
    expect(removal.note).toContain('"child"');
    expect(removal.note).toContain('git clone --mirror');
    const saved = join(fixture.root, 'saved.git');
    sh(fixture.root, ['clone', '--mirror', directory, saved]);
    expect(sh(saved, ['cat-file', '-p', `${commit}:f.txt`])).toBe('unique\n');
    rmSync(directory, { recursive: true });
    expect((await remove(ws, fixture, work)).removed).toBe(true);
    expect(sh(saved, ['cat-file', '-p', `${commit}:f.txt`])).toBe('unique\n');
  });
  it.each([1, 2])('keeps user filters off at submodule depth %s for collection, capture and removal', async (depth) => {
    const { fixture, child: source } = project();
    if (depth === 2) {
      const leaf = repo({ 'f.txt': 'f\n' });
      sh(source.main, ['-c', 'protocol.file.allow=always', 'submodule', 'add', leaf.main, 'leaf']);
      sh(source.main, ['commit', '-qam', 'leaf']);
      sh(join(fixture.main, 'child'), ['pull', '--ff-only']);
      sh(fixture.main, ['commit', '-qam', 'child']);
    }
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    sh(work.cwd, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive']);
    const folder = join(work.cwd, 'child', ...(depth === 2 ? ['leaf'] : []));
    const directory = sh(folder, ['rev-parse', '--absolute-git-dir']).trim();
    const marker = join(fixture.root, 'filter-ran');
    const program = join(fixture.root, 'filter');
    write(program, `#!/bin/sh\n: > '${marker}'\ncat\n`, 0o755);
    const config = join(fixture.root, 'user.gitconfig');
    write(config, `[filter "user"]\n\tclean = ${program}\n`);
    write(join(directory, 'info', 'attributes'), 'f.txt filter=user\n');
    write(join(folder, 'f.txt'), 'g\n');
    utimesSync(join(folder, 'f.txt'), 1_900_000_000, 1_900_000_000);
    const saved = process.env['GIT_CONFIG_GLOBAL'];
    process.env['GIT_CONFIG_GLOBAL'] = config;
    const guarded = new SwarmWorkspaces({ git: new Git(undefined, () => ({ ...env(), GIT_CONFIG_GLOBAL: config })), dataRoot: join(fixture.root, 'data'), worktreeBase: join(fixture.root, 'work'), appRoot: join(fixture.root, 'app') });
    try {
      expect((await guarded.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected).toEqual(['child']);
      expect((await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: work.base! })).notCollected).toEqual(['child']);
      expect((await remove(guarded, fixture, work)).removed).toBe(false);
      expect(existsSync(marker), 'guarded inspections leave no marker').toBe(false);
      sh(folder, ['status', '--porcelain'], { GIT_CONFIG_GLOBAL: config });
      expect(existsSync(marker), 'plain status runs the same filter').toBe(true);
    } finally {
      if (saved === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
      else process.env['GIT_CONFIG_GLOBAL'] = saved;
    }
  });
  it('keeps a worktree for a commit of a deeper submodule that only a pushed commit of the agent names', async () => {
    const { fixture, child: source } = project();
    const leaf = repo({ 'f.txt': 'f\n' });
    addSubmodule(source.main, leaf, 'leaf');
    sh(source.main, ['commit', '-qam', 'leaf']);
    sh(join(fixture.main, 'child'), ['pull', '-q', '--ff-only']);
    sh(fixture.main, ['commit', '-qam', 'child']);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    sh(work.cwd, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive']);
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected, 'nothing changed').toEqual([]);
    const child = join(work.cwd, 'child');
    sh(join(child, 'leaf'), ['commit', '-q', '--allow-empty', '-m', 'edit']);
    sh(child, ['commit', '-qam', 'leaf']);
    sh(child, ['push', '-q', 'origin', 'HEAD:refs/heads/saved']);
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected).toContain('child');
    expect((await remove(ws, fixture, work)).removed).toBe(false);
  });
  it.each(['a file', 'a link', 'a folder that cannot be read'])('%s among the repositories of the submodules keeps the worktree and does not cost the patch', async (kind) => {
    const { fixture } = project();
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    initialise(work.cwd);
    write(join(work.cwd, 'a.txt'), 'work of the agent\n');
    const stray = join(gitDirectory(work.cwd), 'modules', 'stray');
    if (kind === 'a file') write(stray, 'x');
    if (kind === 'a link') symlinkSync(fixture.commonDir, stray);
    if (kind === 'a folder that cannot be read') mkdirSync(stray, { mode: 0o000 });
    try {
      const collected = await ws.collect(SWARM, 'agent', work.cwd, work.base!);
      expect(readFileSync(collected.patchFile, 'utf8')).toContain('+work of the agent');
      expect(collected.notCollected).toEqual([stray]);
      const removal = await remove(ws, fixture, work);
      expect([removal.removed, removal.note?.includes(stray)]).toEqual([false, true]);
    } finally {
      if (kind === 'a folder that cannot be read') chmodSync(stray, 0o700);
    }
  });
  it.each(['modules', 'modules/group', 'modules/child/modules'])('a link at %s is reported and not followed', async (place) => {
    const { fixture } = project();
    const elsewhere = repo();
    sh(elsewhere.main, ['init', '-q', '--bare', join(elsewhere.root, 'folder', 'other')]);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    if (place.startsWith('modules/child')) initialise(work.cwd);
    write(join(work.cwd, 'a.txt'), 'work of the agent\n');
    const link = join(gitDirectory(work.cwd), place);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(elsewhere.root, 'folder'), link);
    const calls = vi.spyOn(HostTools.prototype, 'execFileBuffer');
    const collected = await ws.collect(SWARM, 'agent', work.cwd, work.base!);
    expect(collected.notCollected).toEqual([link]);
    expect(calls.mock.calls.filter(([, args]) => args.some((arg) => arg.includes('other'))), 'the calls in the folder behind the link').toEqual([]);
    expect((await remove(ws, fixture, work)).removed).toBe(false);
  });
  it('looks at a limited number of folders and has the patch on disk before that', async () => {
    const { fixture } = project();
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    write(join(work.cwd, 'a.txt'), 'work of the agent\n');
    const modules = join(gitDirectory(work.cwd), 'modules');
    mkdirSync(modules);
    for (let i = 0; i < 2_000; i += 1) mkdirSync(join(modules, `${i}`));
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected, 'empty folders up to the limit').toEqual([]);
    mkdirSync(join(modules, 'more'));
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).notCollected, 'one folder more').toEqual([modules]);

    const patch = ws.patchPath(SWARM, 'agent');
    rmSync(patch);
    vi.spyOn(ws.git, 'nested').mockImplementation(async () => {
      expect(readFileSync(patch, 'utf8')).toContain('+work of the agent');
      throw new Error('no answer');
    });
    const collected = await ws.collect(SWARM, 'agent', work.cwd, work.base!);
    expect([collected.numstat.map(({ path }) => path), collected.notCollected]).toEqual([['a.txt'], [`${work.cwd} (no answer)`]]);
  });
  it('a modules entry that is a file keeps the worktree, a note of the Finder does not', async () => {
    const { fixture } = project();
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    const modules = join(gitDirectory(work.cwd), 'modules');
    write(modules, 'not a directory');
    expect(await remove(ws, fixture, work)).toMatchObject({ removed: false, note: expect.stringContaining(modules) as string });
    rmSync(modules);
    initialise(work.cwd);
    write(join(modules, '.DS_Store'), 'x');
    expect((await remove(ws, fixture, work)).removed).toBe(true);
  });
  it('the number of Git processes grows with the number of submodules, and a removal looks into each once', async () => {
    const calls = vi.spyOn(HostTools.prototype, 'execFileBuffer');
    const counts: number[][] = [];
    for (const size of [1, 2, 3]) {
      const { fixture, child } = project();
      for (let i = 1; i < size; i += 1) addSubmodule(fixture.main, child, `child${i}`);
      if (size > 1) sh(fixture.main, ['commit', '-qm', 'more']);
      const ws = spaces(fixture);
      const work = await prepare(ws, fixture);
      initialise(work.cwd);
      write(join(work.cwd, 'new.txt'), 'new\n');
      const steps = [
        () => ws.collect(SWARM, 'agent', work.cwd, work.base!),
        () => snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir, base: work.base! }),
        () => remove(ws, fixture, work),
      ];
      const row: number[] = [];
      for (const step of steps) {
        calls.mockClear();
        await step();
        row.push(calls.mock.calls.length);
      }
      counts.push(row);
      const looks = calls.mock.calls.filter(([, args]) => args.includes('status') && args[1]?.includes('/child') === true);
      expect(looks, 'the status calls inside submodules during the removal').toHaveLength(size);
      expect(existsSync(work.cwd), 'the worktree is gone').toBe(false);
    }
    const [one, two, three] = counts as [number[], number[], number[]];
    expect(three.map((count, i) => count - two[i]!), 'the processes of one more submodule for collection, capture and removal').toEqual(two.map((count, i) => count - one[i]!));
    expect(Math.max(...three.map((count, i) => count - two[i]!)), 'the processes of one submodule').toBeLessThanOrEqual(10);
  });
  it('the checkpoint holds the commit of the submodule', async () => {
    const { fixture } = project();
    const cwd = fixture.worktree('agent');
    sh(cwd, ['reset', '-q', '--hard', 'main']);
    const child = initialise(cwd);
    write(join(child, 'f.txt'), 'edit\n');
    sh(child, ['commit', '-qam', 'edit']);
    const { tree } = await snapshotTree({ worktreePath: cwd, commonDir: fixture.commonDir });
    expect(sh(fixture.main, ['ls-tree', tree, 'child'])).toContain(sh(child, ['rev-parse', 'HEAD']).trim());
  });
});

describe('a repository that the agent made in its worktree', () => {
  it.each(['nested', 'src/deep/nested'])('%s is named, its files stay out of the patch and the worktree stays', async (path) => {
    const fixture = repo({ 'src/deep/a.txt': 'base\n' });
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    write(join(work.cwd, 'game/Head/file'), 'head');
    write(join(work.cwd, 'game/Objects/file'), 'object');
    sh(work.cwd, ['init', '-q', path]);
    write(join(work.cwd, path, 'source'), 'source');
    const collected = await ws.collect(SWARM, 'agent', work.cwd, fixture.base);
    expect(collected.numstat.map((row) => row.path)).toEqual(['game/Head/file', 'game/Objects/file']);
    expect(collected.notCollected).toEqual([path]);
    expect((await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir })).notCollected).toEqual([path]);
    const removal = await remove(ws, fixture, work);
    expect(removal.removed).toBe(false);
    expect(removal.note).toContain(`not collected: nested repository: "${path}"`);
    expect(readFileSync(join(work.cwd, path, 'source'), 'utf8')).toBe('source');
    rmSync(join(work.cwd, path, '.git'), { recursive: true });
    expect((await ws.collect(SWARM, 'agent', work.cwd, fixture.base)).numstat.map((row) => row.path), 'without its .git the files count').toContain(`${path}/source`);
  });
  it('keeps a readonly workspace as well', async () => {
    const fixture = repo();
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture, 'readonly');
    sh(work.cwd, ['init', '-q', 'nested']);
    await expect(ws.removeReadonly(fixture.main, work.cwd, work.base)).rejects.toThrow('not collected');
    renameSync(join(work.cwd, 'nested'), join(fixture.root, 'moved'));
    await ws.removeReadonly(fixture.main, work.cwd, work.base);
    expect(existsSync(work.cwd)).toBe(false);
  });
});

describe('a change that the index of the agent hides', () => {
  it.each(['--assume-unchanged', '--skip-worktree'])('%s: the dialog shows it, the patch has it, and the worktree goes with the patch', async (mark) => {
    const fixture = repo({ 'a.txt': 'base\n', 'b.txt': 'base\n' });
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    sh(work.cwd, ['update-index', mark, 'a.txt', 'b.txt']);
    expect(await ws.hasChanges(SWARM, 'agent', work.cwd, work.base!), 'a mark without a change').toBe(false);
    sh(work.cwd, ['update-index', mark, 'a.txt', 'b.txt']);
    write(join(work.cwd, 'a.txt'), 'hidden work\n');
    expect(sh(work.cwd, ['status', '--porcelain']), 'plain Git').toBe('');
    expect((await ws.collect(SWARM, 'agent', work.cwd, work.base!)).numstat.map(({ path }) => path)).toEqual(['a.txt']);
    sh(work.cwd, ['update-index', mark, 'a.txt']);
    const removal = await remove(ws, fixture, work);
    expect(removal, removal.note).toMatchObject({ removed: true, forced: true });
    expect(readFileSync(removal.patchFile!, 'utf8')).toContain('+hidden work');
  });
  it('what a sparse checkout leaves out is no change, and a file that the agent put there is one', async () => {
    const fixture = repo({ 'in/a.txt': 'a\n', 'out/b.txt': 'b\n' });
    sh(fixture.main, ['sparse-checkout', 'set', 'in']);
    sh(fixture.main, ['config', 'sparse.expectFilesOutsideOfPatterns', 'true']);
    const ws = spaces(fixture);
    const work = await prepare(ws, fixture);
    expect(existsSync(join(work.cwd, 'out')), 'the folder outside').toBe(false);
    expect(await ws.hasChanges(SWARM, 'agent', work.cwd, work.base!)).toBe(false);
    write(join(work.cwd, 'out', 'b.txt'), 'edit\n');
    expect(await ws.hasChanges(SWARM, 'agent', work.cwd, work.base!)).toBe(true);
  });
});

describe('a process that did not make the worktree', () => {
  const record = (fixture: Repo): string => join(fixture.root, 'data', SWARM, 'agent.git-directory.json');
  it('uses the saved Git directory in every step', async () => {
    const fixture = repo();
    const work = await prepare(spaces(fixture), fixture);
    write(join(work.cwd, 'new.txt'), 'new\n');
    expect(await spaces(fixture).hasChanges(SWARM, 'agent', work.cwd, work.base!), 'the removal dialog').toBe(true);
    expect((await spaces(fixture).collect(SWARM, 'agent', work.cwd, work.base!)).numstat, 'the collection').toHaveLength(1);
    expect(await remove(spaces(fixture), fixture, work), 'the removal').toMatchObject({ removed: true, forced: true });
  });
  it('without a saved one finds it in the repository, past entries that cannot be read', async () => {
    const fixture = repo();
    const work = await prepare(spaces(fixture), fixture);
    unlinkSync(record(fixture));
    const worktrees = join(fixture.commonDir, 'worktrees');
    write(join(worktrees, '.DS_Store'), 'x');
    mkdirSync(join(worktrees, 'aaa'));
    execFileSync('mkfifo', [join(worktrees, 'aaa', 'gitdir')]);
    await expect(spaces(fixture).collect(SWARM, 'agent', work.cwd, work.base!), 'no repository to ask').rejects.toThrow('saved Git directory is missing');
    await spaces(fixture).collect(SWARM, 'agent', work.cwd, work.base!, '', fixture.main);
    expect(JSON.parse(readFileSync(record(fixture), 'utf8'))).toEqual({ cwd: work.cwd, directory: sh(work.cwd, ['rev-parse', '--absolute-git-dir']).trim() });
  });
  it('accepts relative pointers', async () => {
    const fixture = repo();
    const work = await prepare(spaces(fixture), fixture);
    const directory = sh(work.cwd, ['rev-parse', '--absolute-git-dir']).trim();
    const name = directory.slice(directory.lastIndexOf('/') + 1);
    const folder = work.cwd.slice(work.cwd.lastIndexOf('/') + 1);
    writeFileSync(join(work.cwd, '.git'), `gitdir: ../../main/.git/worktrees/${name}\n`);
    writeFileSync(join(directory, 'gitdir'), `../../../../work/${folder}/.git\n`);
    unlinkSync(record(fixture));
    expect(await spaces(fixture).hasChanges(SWARM, 'agent', work.cwd, work.base!, fixture.main)).toBe(false);
    expect((await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir })).notCollected).toEqual([]);
  });
  it('keeps the real path of a saved directory', async () => {
    const fixture = repo();
    const work = await prepare(spaces(fixture), fixture);
    symlinkSync(fixture.commonDir, join(fixture.root, 'alias'));
    const saved = JSON.parse(readFileSync(record(fixture), 'utf8')) as { directory: string };
    writeFileSync(record(fixture), JSON.stringify({ cwd: work.cwd, directory: saved.directory.replace(fixture.commonDir, join(fixture.root, 'alias')) }));
    expect(await spaces(fixture).hasChanges(SWARM, 'agent', work.cwd, work.base!)).toBe(false);
  });
});

describe('attributes and includes', () => {
  it.each(['*.txt text eol=crlf', '*.txt filter=user'])('an untouched guarded checkout is clean with %s', async (attributes) => {
    const fixture = repo({ 'a.txt': 'base\n', '.gitattributes': attributes });
    const config = join(fixture.root, 'user-config');
    write(join(fixture.root, 'upper'), '#!/bin/sh\ntr a-z A-Z\n', 0o755);
    chmodSync(join(fixture.root, 'upper'), 0o755);
    appendFileSync(config, `[filter "user"]\n\tclean = cat\n\tsmudge = ${join(fixture.root, 'upper')}\n`);
    const ws = new SwarmWorkspaces({ git: new Git(undefined, () => ({ ...env(), GIT_CONFIG_GLOBAL: config })), dataRoot: join(fixture.root, 'data'), worktreeBase: join(fixture.root, 'work'), appRoot: join(fixture.root, 'app') });
    const work = await prepare(ws, fixture);
    expect(readFileSync(join(work.cwd, 'a.txt'), 'utf8'), 'the checkout holds the bytes of the commit').toBe('base\n');
    expect(await ws.git.hasChanges(work.cwd)).toBe(false);
    expect((await ws.collect(SWARM, 'agent', work.cwd, fixture.base)).numstat).toEqual([]);
    expect((await snapshotTree({ worktreePath: work.cwd, commonDir: fixture.commonDir })).tree).toBe(sh(fixture.main, ['rev-parse', 'HEAD^{tree}']).trim());
  });
  it('a changed include of the repository changes the snapshot', async () => {
    const fixture = repo();
    const include = join(fixture.root, 'included');
    write(include, '[demo]\n value = one\n');
    sh(fixture.main, ['config', 'include.path', include]);
    const take = (): ReturnType<typeof takeSnapshot> => takeSnapshot({ commonDir: fixture.commonDir, userConfigPaths: [] });
    const before = await take();
    write(include, '[demo]\n value = two\n');
    expect((await take()).configHash).not.toBe(before.configHash);
  });
});
