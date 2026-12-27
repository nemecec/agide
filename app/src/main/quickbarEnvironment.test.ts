import { expect, it } from 'vitest';
import { quickbarEnvironment } from '../../e2e/fixtures/quickbarEnvironment';

it('uses the fixture GitHub executable and its response', () => {
  const env = quickbarEnvironment({ PATH: '/host/bin', FAKE_GH_PR: 'host' }, { path: '/fixture/bin', env: { FAKE_GH_PR: 'fixture' } });
  expect(env, 'the fixture supplies the GitHub process environment').toMatchObject({ PATH: '/fixture/bin', FAKE_GH_PR: 'fixture' });
});
