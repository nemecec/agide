// @vitest-environment jsdom
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { SessionLabelChips } from './SessionLabelChips';

it('shows three escaped references, their sources and the remaining count', async () => {
  installFakeApi({ session_labels_get: { labels: ['scan', 'user', 'agent', 'pr_link', 'agent'].map((addedBy, i) =>
    ({ addedBy, refKind: 'pr', refKey: 'sample/\u202erepo#' + i, relation: 'review' })) } });
  const view = await render(createElement(SessionLabelChips, { sessionId: 's' }));
  try {
    const chips = [...view.container.querySelectorAll('.ui-chip')];
    expect(chips.map(c => c.textContent)).toEqual([0, 1, 2].map(i => 'PR sample/\\u{202E}repo#' + i + ' · review').concat('+2'));
    expect(chips.slice(0, 3).map(c => c.getAttribute('title'))).toEqual(['found in the transcript', 'added by you', 'attached by the agent'].map(s => expect.stringMatching('review.*' + s)));
  } finally { await view.unmount(); }
});
