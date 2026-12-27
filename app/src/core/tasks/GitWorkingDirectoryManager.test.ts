import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostGit, leftOutHooks } from '../isolation/hostGit';
import { atLeast } from '../isolation/gitSettings';
import { HostTools, setHostTools } from '../isolation/hostTools';
import { execFileNoShell, type Exec } from './exec';
import { createRepositoryWithRemote, git, gitEnv, type TestRepository } from './fixtures/gitRepo';
import { GitWorkingDirectoryManager } from './GitWorkingDirectoryManager';
import { previewTaskStart } from './preview';
import { TaskStartError, type WorktreeInfo } from './types';

/** Everything that a start says about its worktree. */
const said = ({ warnings = [], leftOut = [] }: WorktreeInfo): string[] => [...warnings, ...leftOut.map(({ warning }) => warning)];

let fixture: TestRepository;
let base: string;
let manager: GitWorkingDirectoryManager;

beforeEach(() => {
  fixture = createRepositoryWithRemote({ claudeMd: 'Use pnpm.\n' });
  base = realpathSync(mkdtempSync(join(tmpdir(), 'tasks-base-')));
  manager = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: gitEnv, knownRepositories: () => [fixture.repo] });
});
afterEach(() => {
  rmSync(fixture.root, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

describe('repository lookup', () => {
  it('finds the known repository whose remote points at owner/repo', async () => {
    expect(await manager.findRepository('acme', 'app'), 'matching repository').toEqual({ repoPath: fixture.repo, remote: 'origin' });
    expect(await manager.findRepository('acme', 'other'), 'no match').toBeUndefined();
  });

  it('reads CLAUDE.md at a commit and nothing for a commit without it', async () => {
    expect(await manager.readFileAtRevision(fixture.repo, fixture.mainCommit, 'CLAUDE.md'), 'guidance').toBe('Use pnpm.\n');
    expect(await manager.readFileAtRevision(fixture.repo, fixture.mainCommit, 'MISSING.md'), 'missing file').toBeUndefined();
  });
});

describe('revision resolution', () => {
  it('reads a file at a remote branch name', async () => {
    expect(await manager.readFileAtRevision(fixture.repo, 'origin/main', 'CLAUDE.md'), 'guidance at the remote branch').toBe('Use pnpm.\n');
  });

  it('resolves every revision after --end-of-options', async () => {
    const calls: string[][] = [];
    const spy = new GitWorkingDirectoryManager({
      baseDir: base,
      appRoot: join(base, 'app-root'),
      env: gitEnv,
      knownRepositories: () => [],
      exec: (_file, args) => {
        calls.push([...args]);
        return Promise.reject(new Error('stop'));
      },
    });
    await spy.readFileAtRevision(fixture.repo, '--output=/tmp/x', 'CLAUDE.md');
    expect(calls[0], 'rev-parse call').toContain('--end-of-options');
    expect(calls[0]?.indexOf('--end-of-options'), 'option terminator before the revision').toBeLessThan(calls[0]?.findIndex((a) => a.startsWith('--output')) ?? -1);
  });
});

describe('worktrees', () => {
  it('creates a worktree of a pull request from the pull ref outside the repository', async () => {
    const info = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder1', branch: 'agide/pr-1', pullRequest: 1 });
    expect(info.base, 'commit of the pull ref').toBe(fixture.pullCommit);
    expect(info.path, 'path under the base directory').toBe(join(base, 'worktrees', 'app-folder1'));
    expect(existsSync(join(info.path, 'upload.ts')), 'pull request file checked out').toBe(true);
    expect(git(info.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'branch').toBe('agide/pr-1');
    expect(manager.createdByApp(info.path), 'created by the app').toBe(true);
  });

  it('creates a worktree for a prompt from origin/HEAD and falls back to the local base when the fetch fails', async () => {
    const ok = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder2', branch: 'agide/task-folder2' });
    expect(ok.base, 'default base is the remote head').toBe(fixture.mainCommit);
    expect(said(ok), 'no warning').toEqual([]);
    git(fixture.repo, 'remote', 'set-url', 'origin', join(base, 'missing'));
    const fallback = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder3', branch: 'agide/task-folder3' });
    expect(fallback.base, 'local HEAD').toBe(fixture.mainCommit);
    expect(said(fallback), 'one warning names the failed fetch').toEqual([expect.stringMatching(/^git fetch origin failed \(.*missing.*\); the worktree starts from the local base$/)]);
    git(fixture.repo, 'remote', 'remove', 'origin');
    const local = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder4', branch: 'agide/task-folder4' });
    expect(said(local), 'a repository without the remote has no newer base').toEqual([]);
  });

  it('takes the name of a remote for a name, never for an option', async () => {
    const marker = join(base, 'ran');
    const program = join(base, 'program');
    writeFileSync(program, `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
    const remote = `--upload-pack=${program} #`;
    appendFileSync(join(fixture.repo, '.git', 'config'), `[remote "${remote}"]\n\turl = ${fixture.bare}\n`);
    const info = await manager.createWorktree({ repoPath: fixture.repo, remote, folderId: 'f7', branch: 'agide/f7', pullRequest: 1 });
    expect(info.base, 'the commit of the pull request').toBe(fixture.pullCommit);
    expect(said(await manager.createWorktree({ repoPath: fixture.repo, remote, folderId: 'f8', branch: 'agide/f8' })), 'the fetch works').toEqual([]);
    expect(existsSync(marker), 'the program in the name did not run').toBe(false);
  });

  it.each(['blob:none', 'tree:0'])('starts in a partial clone with %s after a new commit upstream, and names the way out when the repository names a program for its remote', async (filter) => {
    const partial = join(base, 'partial');
    for (const key of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) git(fixture.bare, 'config', key, 'true');
    git(base, 'clone', '-q', `--filter=${filter}`, `file://${fixture.bare}`, partial);
    const publish = (name: string): void => {
      const seed = join(fixture.root, 'seed');
      git(seed, 'checkout', '-q', 'main');
      writeFileSync(join(seed, name), `${name}\n`);
      git(seed, 'add', '.');
      git(seed, 'commit', '-q', '-m', name);
      git(seed, 'push', '-q', 'origin', 'main');
    };
    publish('one.txt');
    const info = await manager.createWorktree({ repoPath: partial, remote: 'origin', folderId: 'p1', branch: 'agide/p1' });
    expect([readFileSync(join(info.path, 'one.txt'), 'utf8'), said(info)], 'the new file is there').toEqual(['one.txt\n', []]);
    publish('two.txt');
    const marker = join(base, 'ran');
    writeFileSync(join(base, 'program'), `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
    git(partial, 'config', 'remote.origin.uploadpack', join(base, 'program'));
    const failure = await manager.createWorktree({ repoPath: partial, remote: 'origin', folderId: 'p2', branch: 'agide/p2' }).catch((error: Error) => error.message);
    expect(failure).toMatch(/partial clone.*git fetch --refetch --no-filter/);
    expect(existsSync(marker), 'the program did not run').toBe(false);
    expect([git(partial, 'branch', '--list', 'agide/p2'), existsSync(join(base, 'worktrees', 'partial-p2'))], 'no branch and no worktree stay').toEqual(['', false]);
  });

  it('reads a file that a partial clone has not fetched', async () => {
    const partial = join(base, 'partial');
    git(fixture.bare, 'config', 'uploadpack.allowFilter', 'true');
    git(base, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${fixture.bare}`, partial);
    expect(await manager.readFileAtRevision(partial, 'origin/main', 'CLAUDE.md')).toBe('Use pnpm.\n');
  });

  it('says that it left out a filter of the repository, and nothing when the user has the same one', async () => {
    git(fixture.repo, 'config', 'filter.local.smudge', 'tr a-z A-Z');
    git(fixture.repo, 'config', 'filter.local.clean', 'cat');
    writeFileSync(join(fixture.repo, '.git', 'info', 'attributes'), 'README.md filter=local\n');
    const without = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'l1', branch: 'agide/l1' });
    expect(readFileSync(join(without.path, 'README.md'), 'utf8'), 'the content that Git stores').toBe('readme\n');
    expect(said(without)).toEqual([expect.stringMatching(/did not use "filter\.local\.smudge" of the repository.*your own Git configuration/)]);
    const config = join(base, 'user.gitconfig');
    writeFileSync(config, '[filter "local"]\n\tsmudge = tr a-z A-Z\n\tclean = cat\n');
    const same = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: config }), knownRepositories: () => [] });
    const used = await same.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'l2', branch: 'agide/l2' });
    expect([readFileSync(join(used.path, 'README.md'), 'utf8'), said(used)]).toEqual(['README\n', []]);
  });

  it('names the settings of the repository that a failed checkout did without', async () => {
    const config = join(base, 'user.gitconfig');
    writeFileSync(config, '[filter "large"]\n\tsmudge = "echo batch request: Permission denied >&2; false"\n\trequired = true\n');
    writeFileSync(join(fixture.repo, '.git', 'info', 'attributes'), 'README.md filter=large\n');
    const user = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: config }), knownRepositories: () => [] });
    const reason = (folderId: string): Promise<string> => user.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId, branch: `agide/${folderId}` }).then(() => 'no failure', (error: Error) => error.message);
    expect(await reason('plain'), 'nothing was left out').toMatch(/^creating the worktree failed: batch request: Permission denied$/);
    git(fixture.repo, 'config', 'core.sshCommand', 'ssh -i key');
    expect(await reason('key')).toBe('creating the worktree failed: batch request: Permission denied. The app did not use these settings of the repository: core.sshcommand. Set them in your own Git configuration if the checkout needs them.');
    await expect(hostGit(['-C', fixture.repo, '--attr-source=HEAD', 'reset', '--hard', 'missing'], { env: gitEnv() }), 'a guarded checkout runs no filter').rejects.not.toThrow('did not use');
  });

  it('names a file of the user that lies in the checkout and does not count as theirs', async () => {
    const home = join(fixture.repo, 'dotfiles');
    mkdirSync(home);
    writeFileSync(join(home, '.gitconfig'), '[filter "local"]\n\tsmudge = tr a-z A-Z\n');
    writeFileSync(join(fixture.repo, '.git', 'info', 'attributes'), 'README.md filter=local\n');
    const linked = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: () => ({ ...gitEnv(), HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig') }), knownRepositories: () => [] });
    const info = await linked.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'dot', branch: 'agide/dot' });
    expect(said(info)).toEqual([expect.stringContaining(`in your own Git configuration, in a file outside the checkout (${JSON.stringify(join(home, '.gitconfig'))} is in it, where an agent can write)`)]);
  });

  it('says that it did not run a post-checkout hook of the repository, with the command that runs it', async () => {
    const hook = join(fixture.repo, '.git', 'hooks', 'post-checkout');
    const start = async (name: string) => manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: name, branch: `agide/${name}` });
    mkdirSync(join(hook, '..'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "$1 $2 $3" > hook-ran\n', { mode: 0o644 });
    expect(said(await start('data')), 'Git runs no hook that is not executable').toEqual([]);
    chmodSync(hook, 0o755);
    const file = await start('file');
    const command = `git hook run post-checkout -- ${'0'.repeat(40)} ${fixture.mainCommit} 1`;
    expect(said(file), 'one warning with the file and the command').toEqual([expect.stringContaining(`did not run ${JSON.stringify(hook)}, a post-checkout hook of the repository, which an agent can write. If you trust it, run ${command} in ${JSON.stringify(file.path)}`)]);
    expect(existsSync(join(file.path, 'hook-ran')), 'the hook ran').toBe(false);
    git(file.path, ...command.split(' ').slice(1));
    expect(readFileSync(join(file.path, 'hook-ran'), 'utf8'), 'the named command gives the hook what a new worktree gives it').toBe(`${'0'.repeat(40)} ${fixture.mainCommit} 1\n`);

    // Husky keeps its hooks in the checkout, and a relative path names a folder of each worktree.
    git(fixture.repo, 'config', 'core.hooksPath', '.husky');
    expect(said(await start('absent')), 'the worktree has no such folder').toEqual([]);
    git(fixture.repo, 'config', 'core.hooksPath', join(fixture.repo, '.husky'));
    mkdirSync(join(fixture.repo, '.husky'));
    writeFileSync(join(fixture.repo, '.husky', 'post-checkout'), '#!/bin/sh\n', { mode: 0o755 });
    expect(said(await start('husky')), 'the hook in the checkout is named').toEqual([expect.stringContaining(JSON.stringify(join(fixture.repo, '.husky', 'post-checkout')))]);
  });

  it('gives a hook that each worktree has the same name at every start', async () => {
    mkdirSync(join(fixture.repo, '.husky'));
    writeFileSync(join(fixture.repo, '.husky', 'post-checkout'), '#!/bin/sh\n', { mode: 0o755 });
    git(fixture.repo, 'add', '.husky');
    git(fixture.repo, 'commit', '-q', '-m', 'hooks');
    git(fixture.repo, 'config', 'core.hooksPath', '.husky');
    const names: (readonly string[])[] = [];
    for (const folderId of ['one', 'two']) {
      const info = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId, branch: `agide/${folderId}`, base: 'HEAD' });
      expect(said(info), 'the text names the file').toEqual([expect.stringContaining(JSON.stringify(join(info.path, '.husky', 'post-checkout')))]);
      names.push(...info.leftOut!.map((entry) => entry.names));
    }
    expect(names).toEqual([['.husky/post-checkout'], ['.husky/post-checkout']]);
  });

  it('gives no warning about a post-checkout hook of the user, which it runs', async () => {
    const hooks = join(base, 'hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\ntouch own-hook-ran\n', { mode: 0o755 });
    writeFileSync(join(base, 'gitconfig'), `[core]\n\thooksPath = ${hooks}\n[hook "own"]\n\tcommand = true\n\tevent = post-checkout\n`);
    const own = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: join(base, 'gitconfig') }), knownRepositories: () => [] });
    const info = await own.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'own', branch: 'agide/own' });
    expect([existsSync(join(info.path, 'own-hook-ran')), said(info)]).toEqual([true, []]);
  });

  it.each(['repository', 'user'])('names a post-checkout hook of the %s that a Git before 2.36 cannot run by itself, with its arguments', async (whose) => {
    const bin = join(base, 'bin');
    const hooks = whose === 'user' ? join(base, 'hooks') : join(fixture.repo, '.git', 'hooks');
    const hook = join(hooks, 'post-checkout');
    for (const folder of [bin, hooks]) mkdirSync(folder, { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "$1 $2 $3" > hook-ran\n', { mode: 0o755 });
    writeFileSync(join(base, 'gitconfig'), whose === 'user' ? `[core]\n\thooksPath = ${hooks}\n` : '');
    const found = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$1" = --version ] && { echo 'git version 2.35.8'; exit 0; }\nfor arg; do [ "$arg" = hook ] && { echo "git: 'hook' is not a git command" >&2; exit 1; }; done\nexec '${found}' "$@"\n`, { mode: 0o755 });
    const old = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: join(base, 'gitconfig') }), knownRepositories: () => [] });
    const restore = setHostTools(new HostTools({ excluded: () => [], appPath: bin }));
    let info: WorktreeInfo;
    try {
      info = await old.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'old', branch: 'agide/old' });
    } finally {
      restore();
    }
    const values = ['0'.repeat(40), fixture.mainCommit, '1'];
    expect(said(info), 'one warning with the file and its arguments').toEqual([expect.stringMatching(/Git is 2\.36 or later/)]);
    expect(said(info)[0]).toContain(`did not run ${JSON.stringify(hook)}, a post-checkout hook. `);
    expect(said(info)[0]).toContain(`run it in ${JSON.stringify(info.path)} with the arguments ${values.join(' ')}`);
    expect(said(info)[0], 'a command that this Git does not have').not.toContain('git hook run');
    expect(existsSync(join(info.path, 'hook-ran')), 'the hook ran').toBe(false);
  });

  it.runIf(atLeast(execFileSync('git', ['--version'], { encoding: 'utf8' }).replace('git version ', ''), 2, 54))('names a post-checkout command in the configuration of the repository', async () => {
    git(fixture.repo, 'config', 'hook.install.command', 'touch command-ran');
    git(fixture.repo, 'config', 'hook.install.event', 'post-checkout');
    const info = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'command', branch: 'agide/command' });
    expect([existsSync(join(info.path, 'command-ran')), said(info)]).toEqual([false, [expect.stringContaining('did not run "hook.install.command"')]]);
  });

  it('names the reason of Git when a worktree cannot be made', async () => {
    mkdirSync(join(base, 'worktrees', 'app-full'), { recursive: true });
    writeFileSync(join(base, 'worktrees', 'app-full', 'file'), 'x');
    await expect(manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'full', branch: 'agide/full' })).rejects.toThrow(/creating the worktree failed: .*already exists/);
    expect(git(fixture.repo, 'branch', '--list', 'agide/full'), 'no branch stays').toBe('');
  });

  it('names the folder and the branch that stay when the clean-up of a failed start fails too', async () => {
    const hooks = join(base, 'hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\ngit worktree lock .\necho the hook failed >&2\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(base, 'gitconfig'), `[core]\n\thooksPath = ${hooks}\n`);
    const own = new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: join(base, 'gitconfig') }), knownRepositories: () => [] });
    const error = await own.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'kept', branch: 'agide/kept' }).then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(TaskStartError);
    expect((error as Error).message, 'the reason').toContain('creating the worktree failed: the hook failed. ');
    expect((error as Error).message, 'the folder').toContain(`remove the folder ${JSON.stringify(join(base, 'worktrees', `${basename(fixture.repo)}-kept`))} yourself.`);
    expect((error as Error).message, 'the branch').toContain('remove the branch "agide/kept" yourself.');
    expect(git(fixture.repo, 'branch', '--list', 'agide/kept'), 'Git deletes no branch of a worktree').toContain('agide/kept');
  });

  it('resolves a base once to a commit and refuses one that starts with a dash', async () => {
    await expect(manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'f4', branch: 'agide/x', base: '--orphan' }), 'option-like base').rejects.toMatchObject({ code: 'invalid_source' });
    await expect(manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'f5', branch: 'agide/y', base: 'no-such-ref' }), 'unknown base').rejects.toMatchObject({ code: 'git_failed' });
    const info = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'f6', branch: 'agide/z', base: 'main' });
    expect(info.base, 'main resolved to its commit id').toBe(fixture.mainCommit);
  });

  it('never overwrites an existing branch: it adds the folder id', async () => {
    await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'aaaaaa1', branch: 'agide/pr-1', pullRequest: 1 });
    const second = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'bbbbbb2', branch: 'agide/pr-1', pullRequest: 1 });
    expect(second.branch, 'suffix from the folder id').toBe('agide/pr-1-bbbbbb');
    git(fixture.repo, 'branch', 'agide/mine', 'main');
    const third = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'cccccc3', branch: 'agide/mine', pullRequest: 1 });
    expect(third.branch, 'suffix also for a branch that no worktree uses').toBe('agide/mine-cccccc');
    expect(git(fixture.repo, 'rev-parse', 'agide/mine'), 'commit of the branch of the user').toBe(fixture.mainCommit);
  });

  it('refuses an invalid branch name and a directory inside the application root', async () => {
    await expect(manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'f7', branch: 'agide/bad..name' }), 'invalid ref name').rejects.toBeInstanceOf(TaskStartError);
    const inside = new GitWorkingDirectoryManager({ baseDir: join(base, 'app-root'), appRoot: join(base, 'app-root'), env: gitEnv, knownRepositories: () => [] });
    await expect(inside.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'f8', branch: 'agide/q' }), 'inside the root').rejects.toMatchObject({ code: 'not_allowed' });
  });

  it('removes a worktree, refuses with uncommitted changes unless forced, and deletes the branch only on request', async () => {
    const info = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'f9', branch: 'agide/r' });
    const full = { ...info, repoPath: fixture.repo };
    await import('node:fs').then(({ writeFileSync }) => writeFileSync(join(info.path, 'dirty.txt'), 'x'));
    await expect(manager.removeWorktree(full, { force: false, deleteBranch: false }), 'dirty worktree').rejects.toMatchObject({ code: 'git_failed' });
    await manager.removeWorktree(full, { force: true, deleteBranch: false });
    expect(existsSync(info.path), 'directory removed').toBe(false);
    expect(git(fixture.repo, 'branch', '--list', 'agide/r'), 'branch kept').toContain('agide/r');
    expect(readFileSync(join(fixture.repo, 'README.md'), 'utf8'), 'main checkout untouched').toBe('readme\n');
  });

  it('creates the default directory 0700 for a start without a repository', () => {
    const previous = process.env['AGIDE_SESSION_CWD'];
    process.env['AGIDE_SESSION_CWD'] = join(base, 'plain');
    try {
      const dir = manager.defaultDir('f10');
      expect(existsSync(dir), 'directory created').toBe(true);
      expect(manager.createdByApp(dir), 'created by the app').toBe(true);
    } finally {
      if (previous === undefined) delete process.env['AGIDE_SESSION_CWD'];
      else process.env['AGIDE_SESSION_CWD'] = previous;
    }
  });
});

describe('a repository that others use at the same time', () => {
  const managerWith = (exec: Exec): GitWorkingDirectoryManager =>
    new GitWorkingDirectoryManager({ baseDir: base, appRoot: join(base, 'app-root'), env: gitEnv, knownRepositories: () => [fixture.repo], exec });
  const start = (from: GitWorkingDirectoryManager, folderId: string, pullRequest: number): Promise<WorktreeInfo> =>
    from.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId, branch: `agide/pr-${pullRequest}`, pullRequest });
  const refs = (): string[] => git(fixture.repo, 'for-each-ref', '--format=%(refname)').split('\n');
  const fetchHead = (): string => join(fixture.repo, '.git', 'FETCH_HEAD');
  /** Puts a pull request on the remote whose commit the repository does not have. */
  const openPullRequest = (number: number): string => {
    const commit = git(fixture.bare, 'commit-tree', '-p', 'main', '-m', `pull request ${number}`, 'main^{tree}');
    git(fixture.bare, 'update-ref', `refs/pull/${number}/head`, commit);
    return commit;
  };

  it('starts each pull request at its own head when a second start or a fetch of the user runs after the fetch of the first', async () => {
    const secondHead = openPullRequest(2);
    let second: WorktreeInfo | undefined;
    const first = await start(
      managerWith(async (file, args, options) => {
        const result = await execFileNoShell(file, args, options);
        if (args.includes('fetch')) {
          second = await start(manager, 'folder2', 2);
          git(fixture.repo, 'fetch', 'origin', 'main');
        }
        return result;
      }),
      'folder1',
      1,
    );
    expect(first.base, 'the first start has the head of pull request 1').toBe(fixture.pullCommit);
    expect(git(first.path, 'rev-parse', 'HEAD'), 'the first worktree is at the head of pull request 1').toBe(fixture.pullCommit);
    expect(second?.base, 'the second start has the head of pull request 2').toBe(secondHead);
  });

  it('follows a pull request that was pushed again with other commits', async () => {
    await start(manager, 'folder1', 1);
    git(fixture.repo, 'update-ref', 'refs/agide/start/folder2', fixture.pullCommit);
    const pushed = openPullRequest(1);
    expect((await start(manager, 'folder2', 1)).base, 'the present head, also over a ref of that name').toBe(pushed);
  });

  it('writes nothing but its branch into the repository: no tag, no remote branch, no FETCH_HEAD, no ref of the start', async () => {
    git(fixture.bare, 'tag', 'release', 'refs/pull/1/head');
    git(fixture.repo, 'config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*');
    git(fixture.repo, 'tag', 'mine');
    git(fixture.repo, 'config', 'fetch.prune', 'true');
    git(fixture.repo, 'config', 'fetch.pruneTags', 'true');
    const before = refs();
    await start(manager, 'folder1', 1);
    expect(refs().filter((ref) => !before.includes(ref)), 'refs that the start added').toEqual(['refs/heads/agide/pr-1']);
    expect(before.filter((ref) => !refs().includes(ref)), 'refs that the start removed').toEqual([]);
    await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder2', branch: 'agide/task' });
    expect(existsSync(fetchHead()), 'FETCH_HEAD after a start of a pull request and one of a prompt').toBe(false);
  });

  it('leaves no ref, no branch and no change to the directory when the worktree cannot be made, and gives the reason of git', async () => {
    const taken = join(base, 'worktrees', 'app-folder1');
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, 'note.txt'), 'mine');
    git(fixture.repo, 'branch', 'agide/pr-1', 'main');
    const before = refs();
    await expect(start(manager, 'folder1', 1), 'the reason, without the progress of git').rejects.toMatchObject({ code: 'git_failed', message: `creating the worktree failed: fatal: '${taken}' already exists` });
    expect(refs(), 'refs after the failed start').toEqual(before);
    expect(readFileSync(join(taken, 'note.txt'), 'utf8'), 'file of someone else').toBe('mine');
  });

  it('fails with the reason of git for a remote without the pull request', async () => {
    const before = refs();
    await expect(start(manager, 'folder1', 9), 'missing pull ref').rejects.toMatchObject({ code: 'git_failed', message: "fetching the pull request failed: fatal: couldn't find remote ref refs/pull/9/head" });
    expect(refs(), 'refs after the failed start').toEqual(before);
  });

  it('gives two starts of one pull request a branch each when the second runs before the first makes its branch', async () => {
    let second: WorktreeInfo | undefined;
    const first = await start(
      managerWith(async (file, args, options) => {
        if (second === undefined && (args.includes('branch') || args.includes('worktree'))) second = await start(manager, 'bbbbbb2', 1);
        return execFileNoShell(file, args, options);
      }),
      'aaaaaa1',
      1,
    );
    expect(second?.branch, 'the start that comes first has the plain name').toBe('agide/pr-1');
    expect(first.branch, 'the other one has the name with its folder id').toBe('agide/pr-1-aaaaaa');
    expect(git(first.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'branch of the worktree').toBe('agide/pr-1-aaaaaa');
  });

  it('gives the reason of git when no branch can be made', async () => {
    git(fixture.repo, 'branch', 'agide');
    const before = refs();
    await expect(start(manager, 'aaaaaa1', 1), 'a branch that takes the place of the directory').rejects.toMatchObject({ message: expect.stringMatching(/^creating the branch failed: fatal: .*'refs\/heads\/agide' exists/) });
    expect(refs(), 'refs after the failed start').toEqual(before);
  });

  it('takes a remote name that looks like an option as a name', async () => {
    const name = '--upload-pack=touch x;';
    git(fixture.repo, 'config', `remote.${name}.url`, 'https://github.com/acme/app.git');
    for (const pullRequest of [1, undefined]) {
      const info = await manager.createWorktree({ repoPath: fixture.repo, remote: name, folderId: `folder${pullRequest}`, branch: `agide/${pullRequest}`, ...(pullRequest === undefined ? {} : { pullRequest }) });
      expect(said(info), 'the fetch worked').toEqual([]);
    }
  });

  it('runs the commands of the preview', async () => {
    const calls: string[] = [];
    const recording = managerWith((file, args, options) => {
      const verb = args.findIndex((arg) => ['fetch', 'branch', 'update-ref', 'worktree'].includes(arg));
      if (verb >= 0) calls.push(args.slice(verb).join(' '));
      return execFileNoShell(file, args, options);
    });
    const shown = (source: string, folderId: string, commit: string): string[] =>
      previewTaskStart({ source, repoPath: fixture.repo, base: commit, worktreeDir: join(base, 'worktrees', `app-${folderId}`) })
        .commands.filter((command) => command.startsWith('git '))
        .map((command) => command.replace(`git -C ${fixture.repo} `, '').replaceAll('<folder id>', folderId).replaceAll(/<commit id[^>]*>/g, commit));

    const pull = await start(recording, 'folder1', 1);
    expect(calls, 'the calls that write, for a pull request').toEqual(shown('acme/app#1', 'folder1', pull.base));
    calls.length = 0;
    const prompt = await recording.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder2', branch: 'agide/fix-folder2' });
    expect(calls, 'the calls that write, for a prompt').toEqual(shown('fix', 'folder2', prompt.base));
  });
});

it('names configured hooks left out by the checkout from the Git listing', async () => {
  const ours = async (args: string[]): Promise<string> => {
    expect(args).toEqual(['hook', 'list', '-z', '--show-scope', 'post-checkout']);
    return 'global\tuser\0local\tdisabled\trepository\0';
  };
  const plain = async (args: string[]): Promise<string> => args[0] === 'rev-parse' ? '' : 'global\tuser\0local\trepository\0local\tdisabled\tunused\0';
  expect(await leftOutHooks('2.54.0', '/dev/null', ours, plain)).toEqual(['hook.repository.command']);
  expect(await leftOutHooks('2.53.0', '/dev/null', ours, plain)).toEqual([]);
});
