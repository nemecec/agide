// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { accessDismissTitle, EXPIRED_HINT } from '../../../core/access/accessCard';
import { ACCESS_ITEM_ORIGIN } from '../../../core/access/types';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ItemCard } from './ItemCard';

/** The parts of the inbox card that `ItemCard` itself shows around an access request, which the card answers. */

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const item = (patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'r1',
  folderId: 'f1',
  folderRemoved: false,
  kind: 'approval',
  state: 'new',
  urgency: 'high',
  source: 'app',
  origin: ACCESS_ITEM_ORIGIN,
  sessionId: 's1',
  linkNodeId: 'leaf1',
  message: 'Build asks to read a note',
  textAuthor: 'app',
  payload: { action: 'note.read', targetKind: 'note', targetId: 'n1' },
  occurrences: 1,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...patch,
});

async function show(row: ItemRow): Promise<void> {
  installFakeApi({ inbox_context: {} });
  rendered = await render(createElement(ItemCard, { item: row, canPeek: false, peeking: false, onPeek: () => undefined }));
}

describe('ItemCard for an access request', () => {
  it('does not send the user to the session: the card answers the request', async () => {
    await show(item());
    expect(byId('inbox-answer-note'), 'no notice that the card cannot answer').toBeNull();
    expect(byId('inbox-answer-in-session'), 'no button that opens the session to answer').toBeNull();
  });

  it('says that dismissing denies the request', async () => {
    await show(item());
    const dismiss = byId('inbox-done');
    expect(dismiss?.textContent, 'the button says that it denies').toBe('Dismiss and deny');
    expect(dismiss?.title, 'its title says what a dismissal of a read does').toBe(accessDismissTitle({ action: 'note.read' }));
    expect(dismiss?.title, 'and never that the request stays open').not.toContain('stays open');
  });

  it('says on the closed card that no answer was in time when the time ran out', async () => {
    await show(item({ state: 'done', resolution: 'expired' }));
    expect(byId('inbox-access-expired')?.textContent, 'what the end means').toBe(EXPIRED_HINT);
  });

  it.each([{ state: 'done', resolution: 'approved' }, { state: 'done', resolution: 'expired', origin: 'hook:PermissionRequest' }] as const)('says nothing of that for %o', async (patch) => {
    await show(item(patch));
    expect(byId('inbox-access-expired')).toBeNull();
  });

  it('keeps the session notice and button for a permission approval of the CLI', async () => {
    await show(item({ origin: 'hook:PermissionRequest', source: 'hook', payload: { tool_name: 'Write' } }));
    expect(byId('inbox-answer-note'), 'the notice for an approval the card cannot answer').not.toBeNull();
    expect(byId('inbox-answer-in-session'), 'the button that opens the session').not.toBeNull();
    expect(byId('inbox-done')?.textContent, 'the plain dismissal').toBe('Dismiss without answering');
  });
});
