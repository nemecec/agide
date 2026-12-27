// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../core/tree/types';
import { click, setValue } from '../testing/dom';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';

vi.mock('./TerminalPane', () => ({ TerminalPane: () => null }));
const { SurfacePane } = await import('./SurfacePane');

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const tab = (id: string): TreeNode & { readonly kind: 'leaf' } => ({ kind: 'leaf', id, parentId: null, title: id, titleSource: 'user', order: 0, surfaceType: 'browser-tab', surfaceId: `surface-${id}` });
const view = ({ leafId }: { readonly leafId: string }) => ({ known: true, leafId, tabNumber: 1, service: 'web', url: `https://${leafId}.test/`, title: leafId, loading: false, canGoBack: false, canGoForward: false, crashed: false, dialog: false, mode: 'off', blocked: false, acting: false, approvals: [] });
const byId = <T extends HTMLElement>(id: string): T | null => document.querySelector<T>(`[data-testid="${id}"]`);

it('shows a browser tab without the typed address and the refusal of the tab that was open before', async () => {
  installFakeApi({ browser_tab_state: view, browser_view_place: {}, browser_nav: { ok: false, error: { code: 'invalid_input', message: 'This is no address.' } } });
  rendered = await render(createElement(SurfacePane, { node: tab('one') }));
  await click(byId('address-display')!);
  await setValue(byId<HTMLInputElement>('address-input')!, 'no address');
  byId<HTMLInputElement>('address-input')!.form!.requestSubmit();
  await vi.waitFor(() => expect(rendered!.container.textContent, 'the refusal in its own tab').toContain('This is no address.'));
  await rendered.rerender(createElement(SurfacePane, { node: tab('two') }));
  expect(byId('address-input'), 'no typed address').toBeNull();
  expect(byId('address-display')?.title, 'the address of the tab').toBe('https://two.test/');
  expect(rendered.container.textContent, 'no refusal').not.toContain('This is no address.');
});
