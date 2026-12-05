// @vitest-environment jsdom
import { createElement } from 'react';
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
