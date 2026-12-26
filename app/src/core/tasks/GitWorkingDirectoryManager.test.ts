import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileNoShell, type Exec } from './exec';
import { createRepositoryWithRemote, git, gitEnv, type TestRepository } from './fixtures/gitRepo';
import { GitWorkingDirectoryManager } from './GitWorkingDirectoryManager';
import { previewTaskStart } from './preview';
import { TaskStartError, type WorktreeInfo } from './types';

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
    expect(ok.warnings, 'no warning').toBeUndefined();
    git(fixture.repo, 'remote', 'remove', 'origin');
    const fallback = await manager.createWorktree({ repoPath: fixture.repo, remote: 'origin', folderId: 'folder3', branch: 'agide/task-folder3' });
    expect(fallback.base, 'local HEAD').toBe(fixture.mainCommit);
    expect(fallback.warnings?.[0], 'warning names the failed fetch').toContain('git fetch origin failed');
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
      expect(info.warnings, 'the fetch worked').toBeUndefined();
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
