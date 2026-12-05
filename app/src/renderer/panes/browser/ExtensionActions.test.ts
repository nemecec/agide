// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import type { BrowserTabView } from './model';
import { ExtensionActions } from './ExtensionActions';
import { browserActionApi, type BrowserActionApi } from './extensionActionsApi';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  delete (window as unknown as { browserAction?: unknown }).browserAction;
  delete (window as unknown as { __agideBrowserAction?: unknown }).__agideBrowserAction;
});

const view = { known: true, leafId: 'leaf1', tabNumber: 1, service: 'web', url: 'https://a.test/', title: 'A', loading: false, canGoBack: false, canGoForward: false, crashed: false, dialog: false, mode: 'on-demand', blocked: false, acting: false, approvals: [] } as BrowserTabView & { known: true };
const apiNamed = (): BrowserActionApi => ({ getState: async () => ({ actions: [] }), activate: async () => undefined, addObserver: () => undefined, removeObserver: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined });

describe('the extension buttons of a tab', () => {
  it('draw nothing for a tab without loaded extensions, so the toolbar keeps its layout', async () => {
    installFakeApi();
    rendered = await render(createElement('div', null, createElement(ExtensionActions, { leafId: 'leaf1', view })));
    expect(rendered.container.firstElementChild?.innerHTML, 'nothing inside the toolbar').toBe('');
  });
});

describe('the toolbar API of the extension library', () => {
  it('is read from the window, and absent where the preload did not install it', () => {
    expect(browserActionApi(), 'no preload, no API').toBeUndefined();
    const api = apiNamed();
    (window as unknown as { browserAction?: BrowserActionApi }).browserAction = api;
    expect(browserActionApi(), 'the installed API').toBe(api);
  });

  it('is the one a test installs when both exist, since the preload\'s object cannot be redefined', () => {
    const preload = apiNamed();
    const seam = apiNamed();
    (window as unknown as { browserAction?: BrowserActionApi }).browserAction = preload;
    (window as unknown as { __agideBrowserAction?: BrowserActionApi }).__agideBrowserAction = seam;
    expect(browserActionApi(), 'the test\'s API wins').toBe(seam);
  });
});
