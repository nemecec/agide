// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { DialogRoot } from '../../ui/Dialog';
import { RemoveAssistantDialog } from './RemoveAssistantDialog';
import { plainText } from '../../panes/review/plainText';
let rendered: Rendered;
afterEach(async () => { await rendered?.unmount(); });
async function mount(onClose: () => void) { rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => {}, children: createElement(RemoveAssistantDialog, { onClose }) })); }
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;
it('names the escaped note, cancels without a command, and removes only on confirmation', async () => {
  const fake = installFakeApi({ assistant_state: { state: { enabled: false, preferencesNoteId: 'prefs', settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'off', unretired: [], unreadable: false }, ui_list_tree: [{ id: 'note', kind: 'leaf', title: 'a\u202eb', titleSource: 'user', surfaceType: 'note', surfaceId: 'prefs', parentId: null, order: 0 }] });
  const close = vi.fn(); await mount(close);
  expect(document.body.textContent, 'escaped actual note title').toContain(plainText('a\u202eb'));
  await act(async () => button('Cancel').click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_disable'), 'cancel sends nothing').toHaveLength(0);
  await act(async () => button('Turn off and remove').click());
  expect(fake.invoke, 'removal flag supplied').toHaveBeenCalledWith('assistant_disable', { remove: true });
  expect(close, 'cancel and successful confirm close').toHaveBeenCalledTimes(2);
});
it('keeps the dialog open on refusal with a fallback note name', async () => {
  installFakeApi({ assistant_disable: { ok: false, error: { code: 'refused', message: 'Cannot remove' } } });
  const close = vi.fn(); await mount(close);
  expect(document.body.textContent, 'fallback while title unknown').toContain('your preferences note');
  await act(async () => button('Turn off and remove').click());
  expect(document.body.textContent, 'refusal visible').toContain('Cannot remove');
  expect(close, 'refusal leaves dialog open').not.toHaveBeenCalled();
});
