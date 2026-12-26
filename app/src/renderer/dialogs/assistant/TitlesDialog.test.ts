// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../../core/tree/types';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { DialogRoot } from '../../ui/Dialog';
import { TitlesDialog } from './TitlesDialog';
import { plainText } from '../../panes/review/plainText';
let rendered: Rendered;
afterEach(async () => { await rendered?.unmount(); });
const node = (id: string, title = id): TreeNode => ({ id, title, titleSource: 'unknown', kind: 'folder', parentId: null, order: 0 });
async function mount(onClose = vi.fn()) { rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => {}, children: createElement(TitlesDialog, { onClose }) })); }
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;
const confirm = () => button('Let the assistant read them');
it('shows escaped titles and sends raw pairs, refreshing skipped titles', async () => {
  const raw = 'a\u202eb';
  const fake = installFakeApi({ ui_list_tree: { nodes: [node('one', raw)] }, ui_confirm_titles: { confirmed: 0, skipped: ['one'] } });
  await mount();
  expect(document.body.textContent, 'escaped title visible').toContain(plainText(raw));
  expect(confirm().disabled, 'nothing selected initially').toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>('[role=checkbox]')!.click());
  fake.respond('ui_list_tree', { nodes: [node('one', 'Changed')] });
  await act(async () => confirm().click());
  expect(fake.invoke, 'stored raw title confirmed').toHaveBeenCalledWith('ui_confirm_titles', { titles: [{ nodeId: 'one', title: raw }] });
  expect(document.querySelector('[data-skipped]')?.textContent, 'skipped row uses current title').toContain('Changed');
  expect(document.body.textContent, 'race warning visible').toContain('Some titles changed');
  expect(confirm().disabled, 'ticks cleared after refresh').toBe(true);
});
it('shows a title that an agent changed before the confirm, with the reason, until the user confirms it', async () => {
  const rows = () => [...document.querySelectorAll<HTMLElement>('.assistant-title-list > div')];
  const tick = (index: number) => act(async () => rows()[index]!.querySelector<HTMLButtonElement>('[role=checkbox]')!.click());
  const byAgent: TreeNode = { ...node('one', 'Billing of May'), titleSource: 'agent' };
  const fake = installFakeApi({ ui_list_tree: [node('one', 'Billing'), node('two', 'Plans')], ui_confirm_titles: { confirmed: 0, skipped: ['one'] } });
  await mount();
  await tick(0);
  fake.respond('ui_list_tree', [byAgent, node('two', 'Plans')]);
  await act(async () => confirm().click());
  const skippedRow = () => document.querySelector('[data-skipped]')?.textContent;
  expect(skippedRow(), 'the present title and why it is there').toContain('Billing of Mayin Top level; an agent changed this title after you opened the list');
  expect(rows(), 'one row for each title').toHaveLength(2);
  fake.respond('ui_confirm_titles', { confirmed: 1, skipped: [] });
  fake.respond('ui_list_tree', [byAgent, { ...node('two', 'Plans'), titleSource: 'user' }]);
  await tick(1);
  await act(async () => confirm().click());
  expect(skippedRow(), 'the title stays after a confirm of another one').toContain('Billing of May');
  fake.respond('ui_list_tree', [{ ...byAgent, titleSource: 'user' }, { ...node('two', 'Plans'), titleSource: 'user' }]);
  await tick(0);
  await act(async () => confirm().click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'ui_confirm_titles').at(-1)?.[1], 'the present title is confirmed').toEqual({ titles: [{ nodeId: 'one', title: 'Billing of May' }] });
  expect(document.body.textContent, 'nothing waits for the user').toContain('There is no title to confirm.');
});
it('batches at the command limit and reports success', async () => {
  const nodes = Array.from({ length: 201 }, (_, i) => node(String(i)));
  const fake = installFakeApi({ ui_list_tree: nodes, ui_confirm_titles: { confirmed: 0, skipped: [] } });
  await mount();
  await act(async () => { for (const checkbox of document.querySelectorAll<HTMLButtonElement>('[role=checkbox]')) checkbox.click(); });
  await act(async () => confirm().click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'ui_confirm_titles').map(c => c[1].titles.length), 'batches respect limit').toEqual([200, 1]);
  expect(document.body.textContent, 'success feedback').toContain('The assistant can read the titles you ticked.');
});
it('stops batches on refusal and closes without sending more', async () => {
  const fake = installFakeApi({ ui_list_tree: Array.from({ length: 201 }, (_, i) => node(String(i))), ui_confirm_titles: { ok: false, error: { code: 'refused', message: 'Refused titles' } } });
  const close = vi.fn(); await mount(close);
  await act(async () => { for (const checkbox of document.querySelectorAll<HTMLButtonElement>('[role=checkbox]')) checkbox.click(); });
  await act(async () => confirm().click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'ui_confirm_titles'), 'first refusal stops later batch').toHaveLength(1);
  expect(document.body.textContent, 'failure visible').toContain('Refused titles');
  await act(async () => button('Close').click());
  expect(close, 'Close callback').toHaveBeenCalledOnce();
});
it('shows an empty list and a read failure', async () => {
  installFakeApi({ ui_list_tree: [] }); await mount();
  expect(document.body.textContent, 'empty explanation').toContain('There is no title to confirm.');
  await rendered.unmount();
  installFakeApi({ ui_list_tree: { ok: false, error: { code: 'failed', message: 'Read failed' } } }); await mount();
  expect(document.body.textContent, 'read failure visible').toContain('Read failed');
});
it('removes vanished skipped nodes and reports a failed refresh without success', async () => {
  const fake = installFakeApi({ ui_list_tree: [node('one')], ui_confirm_titles: { confirmed: 0, skipped: ['one'] } });
  await mount();
  await act(async () => document.querySelector<HTMLButtonElement>('[role=checkbox]')!.click());
  fake.respond('ui_list_tree', []);
  await act(async () => confirm().click());
  expect(document.querySelector('[data-skipped]'), 'deleted skipped node has no row').toBeNull();
  await rendered.unmount();
  fake.respond('ui_list_tree', [node('one')]); await mount();
  await act(async () => document.querySelector<HTMLButtonElement>('[role=checkbox]')!.click());
  fake.respond('ui_list_tree', { ok: false, error: { code: 'failed', message: 'Refresh failed' } });
  await act(async () => confirm().click());
  expect(document.body.textContent, 'refresh error shown').toContain('Refresh failed');
  expect(document.body.textContent, 'failed refresh makes no success claim').not.toContain('The assistant can read the titles you ticked.');
});

it('reloads confirmed rows and retains skipped rows after a later batch is refused', async () => {
  const nodes = Array.from({ length: 401 }, (_, i) => node(String(i)));
  let batch = 0;
  const fake = installFakeApi({ ui_list_tree: nodes, ui_confirm_titles: () => ++batch < 3 ? { confirmed: 199, skipped: [batch === 1 ? '0' : '200'] } : { ok: false, error: { code: 'refused', message: 'Later refusal' } } });
  await mount();
  await act(async () => { for (const checkbox of document.querySelectorAll<HTMLButtonElement>('[role=checkbox]')) checkbox.click(); });
  fake.respond('ui_list_tree', nodes.map(n => ({ ...n, titleSource: ['0', '200', '400'].includes(n.id) ? 'agent' : 'user' })));
  await act(async () => confirm().click());
  expect(document.querySelectorAll('.assistant-title-list > div'), 'confirmed titles leave list').toHaveLength(2);
  expect(document.querySelectorAll('[data-skipped]'), 'skips from both batches retained').toHaveLength(2);
  expect(document.body.textContent, 'refusal displayed').toContain('Later refusal');
  expect(confirm().disabled, 'selection cleared').toBe(true);
});
