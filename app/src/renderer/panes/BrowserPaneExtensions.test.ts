// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, createElement, Fragment, useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../core/tree/types';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import type { BrowserTabView } from './browser/model';

const seen: { leafId: string; view: BrowserTabView }[] = [];
vi.mock('./browser/ExtensionActions', () => ({
  ExtensionActions: (props: { leafId: string; view: BrowserTabView }) => {
    seen.push(props);
    return createElement('span', { 'data-testid': 'extension-actions' });
  },
}));

const { BrowserPane } = await import('./BrowserPane');

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  seen.length = 0;
});

const view = (over: Record<string, unknown> = {}): BrowserTabView =>
  ({ known: true, leafId: 'leaf1', tabNumber: 1, service: 'web', url: 'https://a.test/', title: 'A', loading: false, canGoBack: false, canGoForward: false, crashed: false, dialog: false, mode: 'on-demand', blocked: false, acting: false, approvals: [], ...over }) as BrowserTabView;
const node = { id: 'leaf1', kind: 'leaf', title: 'A', surfaceId: 'surf1' } as unknown as TreeNode & { kind: 'leaf' };

async function mount(state: BrowserTabView) {
  installFakeApi({ browser_tab_state: state, browser_view_place: {} });
  rendered = await render(createElement(BrowserPane, { node }));
}

describe('the browser pane and the extension toolbar', () => {
  it('places the extension buttons in the tab chrome between the observation control and Open in Chrome, with the tab view', async () => {
    await mount(view({ service: 'github' }));
    const chrome = document.querySelector('[data-testid="browser-chrome"]')!;
    const buttons = chrome.querySelector('[data-testid="extension-actions"]');
    const observation = chrome.querySelector('[data-testid="observation-button"]')!;
    const openInChrome = chrome.querySelector('button[aria-label="Open in Chrome"]')!;
    expect(buttons, 'the stub is called once in the chrome').not.toBeNull();
    expect(observation.compareDocumentPosition(buttons!) & Node.DOCUMENT_POSITION_FOLLOWING, 'after the observation control').toBeTruthy();
    expect(buttons!.compareDocumentPosition(openInChrome) & Node.DOCUMENT_POSITION_FOLLOWING, 'before Open in Chrome').toBeTruthy();
    expect(chrome.querySelectorAll('[data-testid="extension-actions"]'), 'one call').toHaveLength(1);
    expect(seen.at(-1), 'the leaf and the whole tab view').toMatchObject({ leafId: 'leaf1', view: { known: true, service: 'github' } });
  });

  it('does not call it for a leaf that is not a browser tab', async () => {
    await mount({ known: false });
    expect(seen, 'no call').toEqual([]);
  });
});

it('clears an address error when editing is cancelled', async () => {
  const { act } = await import('react');
  const { click, setValue } = await import('../testing/dom');
  installFakeApi({ browser_tab_state: view(), browser_view_place: {}, browser_nav: { ok: false, error: { code: 'invalid', message: 'Invalid address' } } });
  rendered = await render(createElement(BrowserPane, { node }));
  const fail = async () => {
    await click(document.querySelector('[data-testid="address-display"]')!);
    await setValue(document.querySelector('input')!, 'bad address');
    await act(async () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  };
  await fail();
  expect(rendered.container.textContent, 'the refused navigation shows its error').toContain('Invalid address');
  await act(async () => document.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(rendered.container.textContent, 'cancel clears the address error').not.toContain('Invalid address');
});

it('keeps the surviving host visible when another host of the same leaf leaves', async () => {
  vi.useFakeTimers();
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 300, 200));
  const fake = installFakeApi({ browser_tab_state: view(), browser_view_place: {} });
  try {
    rendered = await render(createElement(Fragment, null, createElement(BrowserPane, { key: 'first', node }), createElement(BrowserPane, { key: 'second', node })));
    await act(async () => { vi.advanceTimersByTime(32); });
    await rendered.rerender(createElement(Fragment, null, createElement(BrowserPane, { key: 'second', node })));
    await act(async () => { vi.advanceTimersByTime(32); });
    const placements = fake.invoke.mock.calls.filter(([id]) => id === 'browser_view_place');
    expect(placements.at(-1)?.[1], 'the surviving pane places the view after ownership changes').toMatchObject({ leafId: 'leaf1', visible: true });
  } finally {
    await rendered?.unmount();
    rendered = undefined;
    rect.mockRestore();
    vi.useRealTimers();
  }
});


it('has no other-host hint before the only pane registers', async () => {
  installFakeApi({ browser_tab_state: view(), browser_view_place: {} });
  let hint: string | null | undefined;
  function Inspect() {
    useLayoutEffect(() => { hint = document.querySelector('[data-testid="browser-other-host"]')?.textContent; }, []);
    return createElement(BrowserPane, { node });
  }
  rendered = await render(createElement(Inspect));
  expect(hint, 'an unregistered host is not another pane').toBeUndefined();
});

it('keeps the host suffix at the visible end with its text in reading order', async () => {
  const host = `accounts.${'long-label.'.repeat(12)}example.test`;
  await mount(view({ url: `https://${host}/a/long/path` }));
  const address = rendered!.container.querySelector('[data-testid="address-display"]')!;
  const field = address.querySelector('.host')!;
  expect(field.getAttribute('dir'), 'overflow starts at the left').toBe('rtl');
  expect(field.querySelector('bdi')?.getAttribute('dir'), 'host letters keep their order').toBe('ltr');
  expect(field.textContent, 'the full host remains available').toBe(host);
  const style = document.createElement('style');
  style.textContent = readFileSync('src/renderer/panes/browser/browser.css', 'utf8');
  document.head.append(style);
  try {
    expect(getComputedStyle(field).textOverflow, 'host clipping is marked').toBe('ellipsis');
    expect(getComputedStyle(field).overflow, 'host overflow stays in its field').toBe('hidden');
    expect(getComputedStyle(address).display, 'host and path have separate space').toBe('flex');
  } finally { style.remove(); }
  expect(address.querySelector('.address-path')?.textContent, 'path has its own overflow').toBe('/a/long/path');
});

describe('what the browser pane says about its page', () => {
  const messages = () => [...document.querySelectorAll('.ui-banner-message')].map((element) => element.textContent);

  it('names the site of an open dialog and of tabs and windows that did not open', async () => {
    await mount(view({ url: 'https://user.example/agide', dialog: true, blockedOpens: 3 }));
    expect(messages(), 'the banners').toEqual(['The page of user.example shows a dialog that the user must answer.', 'The page of user.example opens too many tabs and windows; 3 did not open.']);
  });

  it('says nothing about a page without either', async () => {
    await mount(view({ blockedOpens: 0 }));
    expect(messages(), 'the banners').toEqual([]);
  });
});
