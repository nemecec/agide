// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { SendBackDialog } from './ReviewDialogs';
import { detailFixture, threadRecord } from './reviewFixtures';
it('refreshes the send-back preview when draft messages change', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ review_send_back: { preview: { text: 'message', trimmed: [], threads: 0 } } });
  const props = { detail: detailFixture(), outdated: [], onClose: () => undefined, onDone: () => undefined };
  const view = await render(createElement(SendBackDialog, { ...props, drafts: [] }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await view.rerender(createElement(SendBackDialog, { ...props, drafts: [threadRecord()] }));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'review_send_back'), 'the changed draft list requests a fresh preview').toHaveLength(2);
  await view.unmount();
  vi.useRealTimers();
});
