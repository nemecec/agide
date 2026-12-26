// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { OpenLaunchBanner } from './OpenLaunchBanner';
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); rendered = undefined; vi.useRealTimers(); });
const item = (id: string): ItemRow => ({ folderId: 'f', folderRemoved: false, kind: 'approval', urgency: 'normal', source: 'hook', textAuthor: 'app', message: 'Launch', occurrences: 1, createdAt: '', id, sessionId: 's', state: 'new', origin: 'hook:PermissionRequest', updatedAt: id, payload: { classId: 'assistant.launch', hold: { expiresAt: 'later' } } });
it('shows no banner without a waiting launch', async () => {
  installFakeApi(); rendered = await render(createElement(OpenLaunchBanner, { sessionId: 's' }));
  expect(rendered.container.textContent, 'no open card').toBe('');
});
it.each([1, 2])('opens the newest of %s cards and keeps an error until the next list', async count => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_list: { items: Array.from({ length: count }, (_, n) => item(String(n))) }, inbox_open_item: { ok: false, error: { code: 'not_found', message: 'Card is gone' } } });
  rendered = await render(createElement(OpenLaunchBanner, { sessionId: 's' }));
  expect(rendered.container.textContent, 'waiting text').toContain('The assistant asks to start work and waits for your answer' + (count > 1 ? ' on 2 cards' : ''));
  await act(async () => rendered!.container.querySelector('button')!.click());
  expect(fake.invoke, 'newest opens').toHaveBeenCalledWith('inbox_open_item', { itemId: String(count - 1) });
  expect(rendered.container.textContent, 'open failure visible').toContain('Card is gone');
  await act(async () => { fake.emit({ type: 'inbox.item_changed', item: item('0'), change: 'updated' }); await vi.advanceTimersByTimeAsync(30); });
  expect(rendered.container.textContent, 'list clears failure').not.toContain('Card is gone');
});
