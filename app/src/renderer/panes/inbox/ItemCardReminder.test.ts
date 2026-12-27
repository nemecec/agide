// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { onShowSurface } from '../../layout/showSurface';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ItemCard } from './ItemCard';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const linked: ItemRow = {
  id: 'r1',
  folderId: null,
  folderRemoved: false,
  kind: 'reminder',
  state: 'new',
  urgency: 'low',
  source: 'app',
  origin: 'setup',
  linkNodeId: 'leaf-github',
  message: 'Sign in to GitHub',
  textAuthor: 'app',
  occurrences: 1,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};
const { linkNodeId: _link, ...unlinked } = linked;

async function show(row: ItemRow): Promise<void> {
  fake = installFakeApi({ inbox_context: {}, ui_focus_node: { focused: true }, inbox_mark_seen: {} });
  rendered = await render(createElement(ItemCard, { item: row, canPeek: false, peeking: false, onPeek: () => undefined }));
}

describe('the dismiss button of a reminder', () => {
  it('reads Dismiss on a setup reminder, which skips the step, and resolves it as dismissed', async () => {
    await show(linked);
    const button = byId('inbox-done');
    expect(button?.textContent, 'the label says what it does').toBe('Dismiss');
    await click(button!);
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'inbox_resolve'), 'resolved as dismissed').toEqual([['inbox_resolve', { itemId: 'r1', resolution: 'dismissed' }]]);
  });

  it('keeps Done on a reminder of another origin', async () => {
    await show({ ...linked, origin: 'reminder' });
    expect(byId('inbox-done')?.textContent, 'the label of other reminders').toBe('Done');
  });
});

describe('ItemCard for a reminder that links to a tree node', () => {
  it('opens the linked leaf with the Open button', async () => {
    await show(linked);
    const open = byId('inbox-open-reminder');
    expect(open?.textContent, 'the button is named Open').toBe('Open');
    await click(open!);
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'ui_focus_node'), 'the leaf of the step is focused').toEqual([['ui_focus_node', { nodeId: 'leaf-github' }]]);
  });

  it('is a real button that the keyboard reaches', async () => {
    await show(linked);
    const open = byId('inbox-open-reminder') as HTMLButtonElement;
    expect([open.tagName, open.type, open.disabled], 'an enabled button').toEqual(['BUTTON', 'button', false]);
  });

  it('offers no Open for a reminder without a link', async () => {
    await show({ ...unlinked, origin: 'reminder' });
    expect(byId('inbox-open-reminder'), 'no button').toBeNull();
  });

  it('offers no Open for a reminder that is done', async () => {
    await show({ ...linked, state: 'done' });
    expect(byId('inbox-open-reminder'), 'no button').toBeNull();
  });

  it('offers no Open for an item of another kind', async () => {
    await show({ ...linked, kind: 'status' });
    expect(byId('inbox-open-reminder'), 'no button').toBeNull();
  });
});

describe('Open on a reminder shows the surface host after it focuses the leaf', () => {
  it('asks the layout to bring the surface host to the front once the focus command answered', async () => {
    await show(linked);
    fake.respond('ui_list_tree', { nodes: [{ id: linked.linkNodeId, kind: 'leaf' }] });
    fake.respond('ui_get_context', { 'node.current': linked.linkNodeId });
    const order: string[] = [];
    fake.respond('ui_focus_node', () => void order.push('focus'));
    const stop = onShowSurface(() => order.push('show'));
    await click(byId('inbox-open-reminder')!);
    stop();
    expect(order, 'focus first, then the request to show').toEqual(['focus', 'show']);
  });
});

it('keeps a card unread until it is selected again or repeated', async () => {
  vi.useFakeTimers();
  try {
    await show({ ...linked, state: 'seen' });
    await rendered!.rerender(createElement(ItemCard, { item: { ...linked, state: 'new' }, canPeek: false, peeking: false, onPeek: () => {} }));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'inbox_mark_seen'), 'mark unread survives the timer').toEqual([]);
    await rendered!.rerender(createElement(ItemCard, { item: { ...linked, occurrences: 2 }, canPeek: false, peeking: false, onPeek: () => {} }));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(fake.invoke, 'a repeated item can be read').toHaveBeenCalledWith('inbox_mark_seen', { itemId: linked.id });
  } finally { vi.useRealTimers(); }
});
