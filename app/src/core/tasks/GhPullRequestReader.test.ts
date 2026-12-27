// Container only: this file starts the fake gh executable.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeGh, samplePullRequest } from './fixtures/fakeGh';
import { GH_TIMEOUT_MS, GhPullRequestReader } from './GhPullRequestReader';
import type { ExecOptions } from './exec';
import type { TaskSource } from './types';

const source: Extract<TaskSource, { kind: 'pull-request' }> = { kind: 'pull-request', host: 'github.com', owner: 'acme', repo: 'app', number: 1 };
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function reader(options: Parameters<typeof installFakeGh>[0]) {
  const gh = installFakeGh(options);
  dirs.push(gh.dir);
  return { gh, reader: new GhPullRequestReader({ env: () => ({ ...process.env, ...gh.env, PATH: gh.path }), executable: join(gh.dir, 'bin', 'gh') }) };
}

describe('pull request reader', () => {
  it('reads the pull request through a gh executable on PATH with owner, repo and number as separate arguments', async () => {
    const { gh, reader: r } = reader({ pr: samplePullRequest() });
    const pr = await r.read(source);
    expect(pr, 'mapped pull request').toMatchObject({ number: 1, title: 'Fix the retry in the uploader', author: 'octocat', headRefName: 'fix-retry', baseRefName: 'main', isCrossRepository: false, files: ['src/upload.ts', 'README.md'] });
    const call = JSON.parse(readFileSync(gh.record, 'utf8').trim()) as string[];
    expect(call.slice(0, 4), 'gh arguments').toEqual(['pr', 'view', '1', '--repo=acme/app']);
    expect(call[4], 'json flag').toBe('--json');
  });

  it('reports the first line of stderr and hints at sign-in for a signed-out gh', async () => {
    const { reader: r } = reader({ error: 'To get started with GitHub CLI, please run:  gh auth login' });
    await expect(r.read(source), 'signed out').rejects.toMatchObject({ code: 'gh_not_signed_in', message: expect.stringContaining('not signed in') });
    const other = reader({ error: 'GraphQL: Could not resolve to a PullRequest' });
    await expect(other.reader.read(source), 'other failure').rejects.toMatchObject({ code: 'gh_failed', message: 'gh failed: GraphQL: Could not resolve to a PullRequest' });
  });

  it('says so when gh is not installed', async () => {
    const missing = new GhPullRequestReader({ env: () => ({ PATH: '/nonexistent' }), executable: '/nonexistent/gh' });
    await expect(missing.read(source), 'no gh').rejects.toMatchObject({ code: 'gh_failed', message: expect.stringContaining('not installed') });
  });

  it('refuses output it does not understand', async () => {
    const { reader: r } = reader({ pr: { ...samplePullRequest(), number: 'x' as unknown as number } });
    await expect(r.read(source), 'bad output').rejects.toMatchObject({ code: 'gh_failed' });
  });
});

describe('pull request state reader', () => {
  const headRefOid = 'a'.repeat(40);
  it.each(['MERGED', 'OPEN', 'CLOSED'])('reads %s with only the requested state fields', async (state) => {
    const mergedAt = state === 'MERGED' ? '2026-01-02T03:04:05+02:00' : null;
    const { gh, reader: r } = reader({ pr: samplePullRequest({ state, mergedAt, headRefOid }) });
    expect(await r.readState(source), 'state fields exclude pull request author text').toEqual({ state, headRefOid, ...(mergedAt === null ? {} : { mergedAt }) });
    expect(JSON.parse(readFileSync(gh.record, 'utf8').trim()), 'state query selects the GitHub host and exact fields').toEqual([
      'pr', 'view', '1', '--repo=github.com/acme/app', '--json', 'state,mergedAt,headRefOid',
    ]);
  });

  it('accepts an absent merge time and a longer object id', async () => {
    const oid = 'b'.repeat(64);
    const { reader: r } = reader({ pr: samplePullRequest({ headRefOid: oid }) });
    expect(await r.readState(source), 'absent merge time remains absent').toEqual({ state: 'OPEN', headRefOid: oid });
  });

  it.each([
    { mergedAt: 'not a date', headRefOid },
    { mergedAt: '2026-01-02', headRefOid },
    { headRefOid: 'bad' },
    { headRefOid: 'A'.repeat(40) },
    {},
  ])('refuses malformed state fields %j', async (fields) => {
    const { reader: r } = reader({ pr: samplePullRequest(fields) });
    await expect(r.readState(source), 'invalid state response fails closed').rejects.toMatchObject({ code: 'gh_failed' });
  });

  it('reports sign-in and other failures through the shared runner', async () => {
    const signedOut = reader({ error: 'Please run gh auth login' });
    await expect(signedOut.reader.readState(source), 'state read identifies signed-out gh').rejects.toMatchObject({ code: 'gh_not_signed_in' });
    const failed = reader({ error: 'GraphQL: request failed' });
    await expect(failed.reader.readState(source), 'other state read failures keep their code').rejects.toMatchObject({ code: 'gh_failed' });
  });
});

it('bounds state reads and refuses malformed JSON', async () => {
  let received: ExecOptions | undefined;
  const env = { PATH: '/temporary-tools' };
  const r = new GhPullRequestReader({ env: () => env, exec: async (_file, _args, options) => {
    received = options;
    return { stdout: '{' };
  } });
  await expect(r.readState(source), 'malformed JSON is a failed state read').rejects.toMatchObject({ code: 'gh_failed' });
  expect(received, 'state reads use the profile environment and shared timeout').toEqual({ env, timeoutMs: GH_TIMEOUT_MS });
});
