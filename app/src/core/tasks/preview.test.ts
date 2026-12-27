import { describe, expect, it } from 'vitest';
import { previewTaskStart } from './preview';

const worktreeDir = '/tmp/work/tree';

describe('previewTaskStart', () => {
  it('previews a pull request with the commands for the local repository and the prompt', () => {
    const preview = previewTaskStart({ source: 'https://github.com/acme/widgets/pull/42', repoPath: '/repos/widgets', worktreeDir });
    expect(preview.kind, 'kind').toBe('pull-request');
    expect(preview.repoPath, 'repo').toBe('/repos/widgets');
    expect(preview.commands[0], 'reads the pull request').toMatch(/^gh pr view 42 --repo=acme\/widgets /);
    expect(preview.commands.slice(1), 'fetches the head into a ref of the start, makes the branch and adds the worktree').toEqual([
      'git -C /repos/widgets fetch --quiet --no-write-fetch-head --no-tags --refmap= -- origin +refs/pull/42/head:refs/agide/start/<folder id>',
      'git -C /repos/widgets branch -- agide/pr-42 <commit id>',
      'git -C /repos/widgets update-ref -d -- refs/agide/start/<folder id>',
      `git -C /repos/widgets worktree add --quiet -- ${worktreeDir} agide/pr-42`,
    ]);
    expect(preview.prompt, 'prompt names the pull request').toContain('42');
  });

  it('previews a pull request without a local repository as the read only', () => {
    const preview = previewTaskStart({ source: 'acme/widgets#7', worktreeDir });
    expect(preview.commands, 'one command').toHaveLength(1);
    expect(preview.commands[0], 'read').toContain('gh pr view 7');
    expect(preview, 'no repo path').not.toHaveProperty('repoPath');
  });

  it('uses the given remote for the fetch', () => {
    const preview = previewTaskStart({ source: 'acme/widgets#7', repoPath: '/r', remote: 'upstream', worktreeDir });
    expect(preview.commands[1], 'upstream fetch').toContain(' -- upstream +refs/pull/7/head:');
  });

  it('previews a ticket with a fetch and a worktree on the base, with a placeholder for the folder id', () => {
    const preview = previewTaskStart({ source: 'ABC-12', repoPath: '/repos/widgets', base: 'origin/main', worktreeDir });
    expect(preview.kind, 'kind').toBe('jira');
    expect(preview.commands, 'fetch, branch and worktree').toEqual([
      'git -C /repos/widgets fetch --quiet --no-write-fetch-head -- origin',
      'git -C /repos/widgets branch -- agide/abc-12-<folder id> <commit id of origin/main>',
      `git -C /repos/widgets worktree add --quiet -- ${worktreeDir} agide/abc-12-<folder id>`,
    ]);
  });

  it('defaults the base to the remote head', () => {
    const preview = previewTaskStart({ source: 'ABC-12', repoPath: '/r', worktreeDir });
    expect(preview.commands[1], 'default base').toContain('<commit id of origin/HEAD>');
  });

  it('previews a prompt without a repository as no commands', () => {
    const preview = previewTaskStart({ source: 'Fix the flaky login test', worktreeDir });
    expect(preview.kind, 'kind').toBe('prompt');
    expect(preview.commands, 'nothing runs').toEqual([]);
    expect(preview.prompt, 'prompt holds the text').toContain('Fix the flaky login test');
  });

  it('adds the instruction of the user to the prompt of a ticket', () => {
    const preview = previewTaskStart({ source: 'ABC-12', instruction: 'Look at CI first', worktreeDir });
    expect(preview.prompt, 'instruction in prompt').toContain('Look at CI first');
  });

  it('falls back to a plain slug for a prompt whose title has no usable characters', () => {
    const preview = previewTaskStart({ source: '!!!', repoPath: '/r', worktreeDir });
    expect(preview.commands[1], 'fallback slug').toContain('agide/task-<folder id>');
  });

  it('treats text that nearly matches a pull request form as a prompt, so no command takes the pieces', () => {
    const preview = previewTaskStart({ source: 'acme/widgets#7; rm -rf /', worktreeDir });
    expect(preview.kind, 'kind').toBe('prompt');
    expect(preview.commands, 'nothing runs').toEqual([]);
  });
});

it('discloses the fork owner in the preview', () => {
  const preview = previewTaskStart({ source: 'example/project#7', worktreeDir, pullRequest: { number: 7, title: 'Change', url: '', state: 'OPEN', author: 'author', headRefName: 'topic', baseRefName: 'main', isCrossRepository: true, headRepositoryOwner: 'contributor', body: '', files: [] } });
  expect(preview.fork, 'the source fork is named').toBe('contributor');
});

it('previews the fork instruction and known base', () => {
  const preview = previewTaskStart({ source: 'example/project#7', repoPath: '/repo', worktreeDir, isCrossRepository: true, baseRefName: 'release/2' });
  expect(preview.prompt, 'the fork instruction is included').toContain('The pull request comes from a fork.');
  expect(preview.prompt, 'the base is included').toContain('release/2');
});

it('refuses a pull request without a repository in its preview', () => {
  const preview = previewTaskStart({ source: 'example/project#7', worktreeDir });
  expect(preview.refusal, 'a repository must be chosen').toContain('no local repository');
  expect(preview.prompt, 'no session prompt is offered').toBe('');
});
