// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ItemCard } from './ItemCard';

/** The parts of the inbox card that `ItemCard` shows around a held permission request and the terminal-dialog reminder. */

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const FAR = new Date(Date.now() + 60 * 60_000).toISOString();

const item = (patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'i1',
  folderId: 'f1',
  folderRemoved: false,
  kind: 'approval',
  state: 'new',
  urgency: 'normal',
  source: 'hook',
  origin: 'hook:PermissionRequest',
  sessionId: 's1',
  linkNodeId: 'leaf1',
  message: 'Wants to run Bash: make',
  textAuthor: 'agent',
  payload: { toolName: 'Bash', toolInput: { command: 'make' }, hold: { expiresAt: FAR } },
  occurrences: 1,
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
  ...patch,
});

async function show(row: ItemRow): Promise<void> {
  installFakeApi({ inbox_context: {} });
  rendered = await render(createElement(ItemCard, { item: row, canPeek: false, peeking: false, onPeek: () => undefined }));
}

describe('ItemCard for a held permission request', () => {
  it('answers on the card and keeps the session as the second way', async () => {
    await show(item());
    expect(byId('hook-approval-allow'), 'the card answers').not.toBeNull();
    expect(byId('inbox-answer-note'), 'no notice that the card cannot answer').toBeNull();
    expect(byId('inbox-answer-in-session')?.dataset['variant'], 'opening the session is the secondary action').toBe('secondary');
  });

  it('keeps the notice and the primary button for an approval the app does not hold', async () => {
    await show(item({ payload: { toolName: 'Bash', toolInput: { command: 'make' } } }));
    expect(byId('hook-approval-allow'), 'no card answer').toBeNull();
    expect(byId('inbox-answer-note'), 'answer in the session').not.toBeNull();
    expect(byId('inbox-answer-in-session')?.dataset['variant'], 'the primary way').toBe('primary');
  });
});

describe('ItemCard for the terminal-dialog reminder', () => {
  it('shows the reminder actions in place of the generic Done', async () => {
    await show(item({ id: 'r1', kind: 'input', urgency: 'high', source: 'app', origin: 'hooks:terminal_dialog', textAuthor: 'app', message: 'S: a permission dialog waits in its terminal', payload: { focusLink: true } }));
    expect(byId('terminal-dialog-open'), 'Open terminal').not.toBeNull();
    expect(byId('inbox-done'), 'one Done only').toBeNull();
    expect(byId('terminal-dialog-done'), 'the quiet Done of the reminder').not.toBeNull();
  });
});
