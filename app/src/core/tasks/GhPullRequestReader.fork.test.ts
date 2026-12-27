import { expect, it } from 'vitest';
import { GhPullRequestReader } from './GhPullRequestReader';

it('keeps the owner of the source fork', async () => {
  const reader = new GhPullRequestReader({ env: () => ({}), exec: async () => ({ stdout: JSON.stringify({ number: 7, title: 'Change', url: 'https://github.com/example/project/pull/7', state: 'OPEN', headRefName: 'topic', baseRefName: 'main', isCrossRepository: true, headRepositoryOwner: { login: 'contributor' } }), stderr: '' }) });
  const result = await reader.read({ kind: 'pull-request', host: 'github.com', owner: 'example', repo: 'project', number: 7 });
  expect(result, 'the fork owner reaches the preview').toMatchObject({ headRepositoryOwner: 'contributor' });
});
