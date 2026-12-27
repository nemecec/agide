import { expect, it, vi } from 'vitest';
import { followPageTitle } from './pageTitle';
it('follows persisted external titles and preserves explicit user titles after restart', () => {
  for (const titleSource of ['external', 'user'] as const) {
    const rename = vi.fn();
    const tree = { get: () => ({ title: 'Invoice 2', titleSource }), rename };
    followPageTitle(tree as never, 'leaf', 'Payroll');
    expect(rename.mock.calls, 'only a page-owned title follows the page').toEqual(titleSource === 'external' ? [['leaf', 'Payroll', 'external']] : []);
  }
});

it.each(['app', 'unknown', 'user'] as const)('handles a stored %s title using its previous page title', source => {
  const rename = vi.fn();
  let node = { title: 'Old page', titleSource: source };
  const tree = { get: () => node, rename };
  followPageTitle(tree as never, 'leaf', 'Next page', 'Old page');
  expect(rename.mock.calls, 'only a recorded app title follows; ambiguous and user titles stay').toEqual(source === 'app' ? [['leaf', 'Next page', 'external']] : []);
  rename.mockClear();
  node = { title: 'My label', titleSource: source };
  followPageTitle(tree as never, 'leaf', 'Next page', 'Old page');
  expect(rename, 'a distinct stored label stays').not.toHaveBeenCalled();
});
