import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hostTools } from '../../isolation/hostTools';
import { GitBlobReader } from './blobReader';
import { makeRepo, sh, write, type Repo } from './gitFixtures';
import { execGit, ReviewGitError, type GitExec } from './guardedGit';

/** The reader answers for the files of a changeset's two sides: text, or the reason there is none. */
describe('GitBlobReader', () => {
  let repo: Repo;
  let work: string;
  let marks: string;
  const ids: Record<string, string> = {};
  const calls: (readonly string[])[] = [];
  const recording: GitExec = (args, options) => {
    calls.push(args);
    return execGit(args, options);
  };
  const reader = (paths: Record<string, string | undefined> = { sw1: repo.main }, exec: GitExec = recording): GitBlobReader => new GitBlobReader({ repoPathOf: (swarmId) => paths[swarmId], exec });
  const blob = (name: string, content: string | Buffer): string => {
    write(join(repo.root, 'objects-src', name), content);
    return sh(repo.main, ['hash-object', '-w', join(repo.root, 'objects-src', name)]).trim();
  };

  beforeAll(() => {
    repo = makeRepo({ 'a.txt': 'one\n' }, 'blobs');
    ids['text'] = blob('text', 'first line\nsecond line\n');
    ids['unicode'] = blob('unicode', 'naïve café 日本語 😀\r\nno final newline');
    ids['empty'] = blob('empty', '');
    ids['binary'] = blob('binary', Buffer.from([0x50, 0x4b, 0x00, 0x03, 0x04, 0x0a]));
    ids['lateNul'] = blob('lateNul', Buffer.concat([Buffer.from('text '.repeat(3_000)), Buffer.from([0]), Buffer.from('tail')]));
    ids['latin1'] = blob('latin1', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    ids['tree'] = sh(repo.main, ['rev-parse', 'HEAD^{tree}']).trim();
    ids['commit'] = repo.base;
    work = repo.worktree('agent');
    marks = join(repo.root, 'marks');
    mkdirSync(marks);
    const script = join(repo.root, 'driver.sh');
    writeFileSync(script, `#!/bin/sh\ntouch "${marks}/ran"\ncat\n`);
    chmodSync(script, 0o755);
    for (const key of ['filter.evil.smudge', 'filter.evil.clean', 'filter.evil.process', 'core.fsmonitor', 'core.pager', 'diff.evil.textconv']) sh(repo.main, ['config', key, script]);
    sh(repo.main, ['config', 'filter.evil.required', 'true']);
    write(join(repo.commonDir, 'info', 'attributes'), '* filter=evil diff=evil\n');
  });
  afterAll(() => repo.cleanup());

  it('returns the text of a blob and its size in bytes, with line ends and multibyte characters as stored', async () => {
    expect(await reader().text('sw1', ids['text']!, 1_000), 'a text blob').toEqual({ ok: true, text: 'first line\nsecond line\n', bytes: 23 });
    const unicode = await reader().text('sw1', ids['unicode']!, 1_000);
    expect(unicode, 'CRLF, no final newline and characters of more than one byte are kept').toEqual({ ok: true, text: 'naïve café 日本語 😀\r\nno final newline', bytes: Buffer.byteLength('naïve café 日本語 😀\r\nno final newline') });
    expect(await reader().text('sw1', ids['empty']!, 1_000), 'an empty blob is an empty text').toEqual({ ok: true, text: '', bytes: 0 });
  });

  it('shows a blob that is not valid UTF-8 as text with replacement characters, so the lines still match the diff', async () => {
    expect(await reader().text('sw1', ids['latin1']!, 1_000), 'a Latin-1 file').toEqual({ ok: true, text: 'caf�\n', bytes: 5 });
  });

  it('refuses a blob that holds a zero byte, wherever it is', async () => {
    expect(await reader().text('sw1', ids['binary']!, 1_000), 'a zero byte at the start').toEqual({ ok: false, reason: 'binary' });
    expect(await reader().text('sw1', ids['lateNul']!, 100_000), 'a zero byte after thousands of text bytes').toEqual({ ok: false, reason: 'binary' });
  });

  it('refuses a blob over the limit without reading it, and reads one of exactly the limit', async () => {
    expect(await reader().text('sw1', ids['text']!, 22), 'one byte over').toEqual({ ok: false, reason: 'too_large' });
    expect(await reader().text('sw1', ids['text']!, 23), 'exactly the limit').toMatchObject({ ok: true });
    const before = calls.length;
    await reader().text('sw1', ids['text']!, 22);
    const used = calls.slice(before).map((args) => args.filter((arg) => !arg.startsWith('-') && !arg.includes('=')).join(' '));
    expect(used.some((call) => call.includes('cat-file blob')), 'the content was not requested').toBe(false);
  });

  it('answers missing for an object that is not in the repository, is not a blob, or has no swarm', async () => {
    expect(await reader().text('sw1', '0123456789abcdef0123456789abcdef01234567', 1_000), 'an unknown object').toEqual({ ok: false, reason: 'missing' });
    expect(await reader().text('sw1', ids['tree']!, 1_000), 'a tree').toEqual({ ok: false, reason: 'missing' });
    expect(await reader().text('sw1', ids['commit']!, 1_000), 'a commit').toEqual({ ok: false, reason: 'missing' });
    expect(await reader().text('other', ids['text']!, 1_000), 'a swarm without a repository').toEqual({ ok: false, reason: 'missing' });
  });

  it('runs no git for a name that is not an object id, so no option or revision reaches it', async () => {
    const before = calls.length;
    for (const name of ['--help', '-s', 'HEAD', 'HEAD:a.txt', 'main', ids['text']!.slice(0, 12), ids['text']!.toUpperCase(), `${ids['text']!}\n`, '']) {
      expect(await reader().text('sw1', name, 1_000), `the name "${name.trim()}"`).toEqual({ ok: false, reason: 'missing' });
    }
    expect(calls.length, 'git was not run').toBe(before);
  });

  it('passes a name of 64 digits to git, since repositories that use SHA-256 name objects so', async () => {
    const before = calls.length;
    expect(await reader().text('sw1', 'a'.repeat(64), 1_000), 'no such object in this repository').toEqual({ ok: false, reason: 'missing' });
    expect(calls.length, 'git was asked').toBeGreaterThan(before);
  });

  it('reads through a linked worktree path of the repository', async () => {
    expect(await reader({ sw1: work }).text('sw1', ids['text']!, 1_000), 'the objects are those of the common directory').toMatchObject({ ok: true, bytes: 23 });
  });

  it('runs git with the guard of the capture and no program named by the repository configuration', async () => {
    const started = vi.spyOn(hostTools(), 'execFileBuffer');
    try {
      await reader().text('sw1', ids['text']!, 1_000);
      const [binary, read, options] = started.mock.calls.find(([, args]) => args.includes('cat-file') && args.includes('blob'))!;
      expect(binary, 'the executable is git').toBe('git');
      expect(read.some((arg) => arg.startsWith('--git-dir=')), 'one git directory').toBe(true);
      expect(read.some((arg) => arg.startsWith('--attr-source=')), 'no attributes from the repository').toBe(true);
      const env = options.env!;
      expect(env['GIT_ALLOW_PROTOCOL'], 'the guarded call permits no transport').toBe('');
      const settings = Object.fromEntries(Array.from({ length: Number(env['GIT_CONFIG_COUNT']) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
      expect(settings, 'the environment of the Git process disables hooks, fsmonitor and the pager').toMatchObject({ 'core.hooksPath': '/dev/null', 'core.fsmonitor': 'false', 'core.pager': 'cat' });
      expect(read.at(-1), 'the object id is the last argument').toBe(ids['text']);
      expect(existsSync(join(marks, 'ran')), 'no filter, fsmonitor, pager or textconv of the configuration ran').toBe(false);
    } finally {
      started.mockRestore();
    }
  });

  it('lets a failure of git other than a missing object reach the caller', async () => {
    const failing = (error: ReviewGitError): GitExec => (args, options) => (args.includes('cat-file') ? Promise.reject(error) : execGit(args, options));
    await expect(reader({ sw1: repo.main }, failing(new ReviewGitError('fatal: something else', 'stderr', 1))).text('sw1', ids['text']!, 1_000), 'git exits with another code').rejects.toBeInstanceOf(ReviewGitError);
    await expect(reader({ sw1: repo.main }, failing(new ReviewGitError('timed out'))).text('sw1', ids['text']!, 1_000), 'git is killed and has no exit code').rejects.toBeInstanceOf(ReviewGitError);
    expect(await reader({ sw1: repo.main }, failing(new ReviewGitError('fatal: could not get object info', '', 128))).text('sw1', ids['text']!, 1_000), 'git says the object is gone').toEqual({ ok: false, reason: 'missing' });
  });
});
