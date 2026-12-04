// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { TerminalDialogReminder } from './TerminalDialogReminder';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const reminder = (overrides: Partial<Record<keyof ItemRow, unknown>> = {}): ItemRow =>
  ({ id: 'r1', kind: 'input', origin: 'hooks:terminal_dialog', state: 'new', linkNodeId: 'leaf-1', sessionId: 's1', message: 'Build: a permission dialog waits in its terminal', ...overrides }) as ItemRow;

async function mount(row: ItemRow): Promise<void> {
  fake = installFakeApi({ ui_focus_node: { focused: true }, inbox_resolve: {} });
  rendered = await render(createElement(TerminalDialogReminder, { item: row }));
}

describe('TerminalDialogReminder', () => {
  it('opens the terminal of the session', async () => {
    await mount(reminder());
    expect(byId('terminal-dialog')?.textContent, 'the buttons and the hint').toBe('Open terminalDoneCloses when the session goes on');
    await click(byId('terminal-dialog-open')!);
    expect(fake.invoke.mock.calls.at(-1), 'focus the session leaf').toEqual(['ui_focus_node', { nodeId: 'leaf-1' }]);
  });

  it('resolves the item with Done', async () => {
    await mount(reminder());
    await click(byId('terminal-dialog-done')!);
    expect(fake.invoke.mock.calls.at(-1), 'dismissed').toEqual(['inbox_resolve', { itemId: 'r1', resolution: 'dismissed' }]);
  });

  it('offers no Open terminal without a session leaf', async () => {
    await mount(reminder({ linkNodeId: undefined }));
    expect([byId('terminal-dialog-open'), byId('terminal-dialog-done') !== null], 'only Done').toEqual([null, true]);
  });

  it.each([
    ['another origin', reminder({ origin: 'hook:Stop' })],
    ['a done reminder', reminder({ state: 'done' })],
  ])('renders nothing for %s', async (_name, row) => {
    await mount(row);
    expect(byId('terminal-dialog'), 'nothing').toBeNull();
  });
});
