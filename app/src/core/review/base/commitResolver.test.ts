import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostTools } from '../../isolation/hostTools';
import { execGit as guardedExec, type GitExec } from '../capture/guardedGit';
import { makeRepo, removeTempDirs, sh, tempDir, write, type Repo } from '../capture/gitFixtures';
import { guardedCommitResolver } from './commitResolver';

/** Real git on temporary repositories: a signal suite, run in the container. */

let repo: Repo | undefined;
afterEach(() => {
  repo?.cleanup();
  repo = undefined;
  removeTempDirs();
});

function made(): Repo {
  repo = makeRepo({ 'a.txt': 'a\n' });
  return repo;
}

describe('the guarded commit resolver', () => {
  it('resolves a branch, a tag, a short id, a full id and HEAD to the commit', async () => {
    const r = made();
    sh(r.main, ['branch', 'feature']);
    sh(r.main, ['tag', '-a', 'v1', '-m', 'release']);
    write(join(r.main, 'b.txt'), 'b\n');
    sh(r.main, ['add', '-A']);
    sh(r.main, ['commit', '-q', '--no-verify', '-m', 'second']);
    const head = sh(r.main, ['rev-parse', 'HEAD']).trim();
    const resolver = guardedCommitResolver();
    const resolved = await Promise.all(['HEAD', 'main', 'feature', 'v1', r.base.slice(0, 8), r.base].map((ref) => resolver.resolve(r.main, ref)));
    expect(resolved, 'the commit of each text; the annotated tag is peeled to its commit').toEqual([head, head, r.base, r.base, r.base, r.base].map((commitId) => ({ kind: 'commit', commitId })));
  });

  it('answers no_commit for a text that names nothing, one that reads as an option, and an object that is no commit', async () => {
    const r = made();
    const resolver = guardedCommitResolver();
    const blob = sh(r.main, ['rev-parse', 'HEAD:a.txt']).trim();
    expect(await Promise.all(['no-such-branch', '--upload-pack=x', '-n', 'main~5', blob].map((ref) => resolver.resolve(r.main, ref))), 'nothing resolves').toEqual(Array(5).fill({ kind: 'no_commit' }));
  });

  it('answers no_repository for a directory that is no repository, a path that does not exist and a file', async () => {
    const plain = tempDir('resolver-plain');
    const file = join(plain, 'file.txt');
    writeFileSync(file, 'x\n');
    const resolver = guardedCommitResolver();
    expect(await Promise.all([plain, join(plain, 'missing'), file].map((path) => resolver.resolve(path, 'HEAD'))), 'a partial or wrong path holds no repository').toEqual(Array(3).fill({ kind: 'no_repository' }));
  });

  it('answers no_commit for a repository without a commit', async () => {
    const empty = tempDir('resolver-empty');
    sh(empty, ['init', '-q', '-b', 'main']);
    expect(await guardedCommitResolver().resolve(empty, 'HEAD'), 'a repository, and its head names no commit').toEqual({ kind: 'no_commit' });
  });

  it('resolves in the repository of a subdirectory and of a linked worktree', async () => {
    const r = made();
    mkdirSync(join(r.main, 'sub'));
    const worktree = r.worktree('agent-one');
    const resolver = guardedCommitResolver();
    expect(await Promise.all([join(r.main, 'sub'), worktree].map((path) => resolver.resolve(path, r.base))), 'the commit of the repository').toEqual(Array(2).fill({ kind: 'commit', commitId: r.base }));
  });

  it('resolves HEAD in the worktree that the path names, and the branches of the repository from any worktree', async () => {
    const r = made();
    write(join(r.main, 'b.txt'), 'b\n');
    sh(r.main, ['add', '-A']);
    sh(r.main, ['commit', '-q', '--no-verify', '-m', 'second']);
    const mainHead = sh(r.main, ['rev-parse', 'HEAD']).trim();
    const worktree = r.worktree('agent-one');
    mkdirSync(join(worktree, 'sub'));
    const resolver = guardedCommitResolver();
    expect(await Promise.all([worktree, join(worktree, 'sub')].map((path) => resolver.resolve(path, 'HEAD'))), 'the worktree is on the first commit, the main worktree on the second').toEqual(Array(2).fill({ kind: 'commit', commitId: r.base }));
    expect(await resolver.resolve(r.main, 'HEAD'), 'the main worktree has its own head').toEqual({ kind: 'commit', commitId: mainHead });
    write(join(worktree, 'c.txt'), 'c\n');
    sh(worktree, ['add', '-A']);
    sh(worktree, ['commit', '-q', '--no-verify', '-m', 'agent']);
    const agentHead = sh(worktree, ['rev-parse', 'HEAD']).trim();
    expect(await Promise.all([resolver.resolve(worktree, 'HEAD'), resolver.resolve(worktree, 'main'), resolver.resolve(r.main, 'agide/agent-one')]), 'the head follows the worktree, and a branch is the same from each').toEqual([agentHead, mainHead, agentHead].map((commitId) => ({ kind: 'commit', commitId })));
  });

  it('answers no_commit for a text with a NUL and no_repository for a path with one, without asking git about it', async () => {
    const r = made();
    const calls: (readonly string[])[] = [];
    const exec: GitExec = async (args, options) => {
      calls.push(args);
      return guardedExec(args, options);
    };
    const resolver = guardedCommitResolver(exec);
    expect([await resolver.resolve(r.main, 'HEAD\0x'), await resolver.resolve(`${r.main}\0x`, 'HEAD')], 'neither text can name anything').toEqual([{ kind: 'no_commit' }, { kind: 'no_repository' }]);
    expect(calls.some((args) => args.some((arg) => arg.includes('\0'))), 'no call carries a NUL').toBe(false);
  });

  it('starts no program that the configuration of the repository names', async () => {
    const r = made();
    const marker = join(r.root, 'ran');
    const script = join(r.root, 'hook.sh');
    writeFileSync(script, `#!/bin/sh\necho ran > '${marker}'\n`);
    chmodSync(script, 0o755);
    sh(r.main, ['config', 'core.fsmonitor', script]);
    sh(r.main, ['config', 'core.pager', script]);
    sh(r.main, ['config', 'alias.rev-parse', `!${script}`]);
    mkdirSync(join(r.main, '.git', 'hooks'), { recursive: true });
    for (const name of ['post-checkout', 'reference-transaction']) {
      writeFileSync(join(r.main, '.git', 'hooks', name), `#!/bin/sh\necho ran > '${marker}'\n`);
      chmodSync(join(r.main, '.git', 'hooks', name), 0o755);
    }
    expect(await guardedCommitResolver().resolve(r.main, 'HEAD'), 'the commit is found').toEqual({ kind: 'commit', commitId: r.base });
    expect(existsSync(marker), 'no program of the repository ran').toBe(false);
  });

  it('asks git with the guarded configuration, the end of the options before the text and no shell', async () => {
    const r = made();
    sh(r.main, ['tag', 'v1.2']);
    const started = vi.spyOn(hostTools(), 'execFileBuffer');
    try {
      const resolved = await guardedCommitResolver().resolve(r.main, 'v1.2');
      expect(resolved, 'the resolved commit').toEqual({ kind: 'commit', commitId: r.base });
      const [binary, args, options] = started.mock.calls.find(([, args]) => args.includes('--verify'))!;
      expect(binary, 'the executable is git').toBe('git');
      expect(args.slice(-4), 'the verify call ends with the options end and the peeled text').toEqual(['rev-parse', '--verify', '--end-of-options', 'v1.2^{commit}']);
      expect(args.some((arg) => arg.startsWith('--git-dir=')), 'the call names its git directory').toBe(true);
      const env = options.env!;
      expect(env['GIT_ALLOW_PROTOCOL'], 'the guarded call permits no transport').toBe('');
      const settings = Object.fromEntries(Array.from({ length: Number(env['GIT_CONFIG_COUNT']) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
      expect(settings, 'the environment of the Git process disables hooks, fsmonitor and the pager').toMatchObject({ 'core.hooksPath': '/dev/null', 'core.fsmonitor': 'false', 'core.pager': 'cat' });
      expect(started.mock.calls.find(([, args]) => args.includes('--git-dir'))?.[1].slice(0, 2), 'the git directory is asked of the path with -C').toEqual(['-C', r.main]);
    } finally {
      started.mockRestore();
    }
  });

  it('lets a failure of the commit lookup that is no git failure through', async () => {
    const exec: GitExec = async (args) => {
      if (args.includes('--verify')) throw new TypeError('the app broke on the lookup');
      return { stdout: Buffer.from(args.includes('--git-dir') ? tempDir('resolver-common') : '') };
    };
    await expect(guardedCommitResolver(exec).resolve('/work/project', 'HEAD'), 'an error of the app is not a missing commit').rejects.toThrow('the app broke on the lookup');
  });

  it('lets a failure that is no git failure through', async () => {
    const exec: GitExec = async () => {
      throw new TypeError('the app broke');
    };
    await expect(guardedCommitResolver(exec).resolve('/work/project', 'HEAD'), 'an error of the app is not a missing repository').rejects.toThrow('the app broke');
  });
});
