import { expect, it } from 'vitest';
import { launchSourceOf } from './launchSource';
it('accepts references that round trip with their site', () => {
  expect(launchSourceOf({ source: 'sample/repo#1' }), 'pull request').toBe('sample/repo#1');
  expect(launchSourceOf({ source: 'APP-2' }), 'bare key').toBe('APP-2');
  expect(launchSourceOf({ source: 'APP-2', site: 'team.atlassian.net' }), 'issue address retains site').toBe('https://team.atlassian.net/browse/APP-2');
  for (const launch of [{ source: 'APP-2', site: 'two.team.atlassian.net' }, { source: 'sample/repo#01' }, { source: 'https://github.com/sample/repo/pull/1' }, { source: 'write tests' }, { source: 'APP-2', site: 'example.com' }]) expect(launchSourceOf(launch), JSON.stringify(launch)).toBeUndefined();
});
