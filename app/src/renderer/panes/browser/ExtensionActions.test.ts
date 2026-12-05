// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { render, type Rendered } from '../../testing/render';
import type { BrowserTabView } from './model';
import { ExtensionActions } from './ExtensionActions';
import { browserActionApi, type BrowserActionApi } from './extensionActionsApi';
import { ExtensionsSection } from '../settings/ExtensionsSection';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  delete (window as unknown as { browserAction?: unknown }).browserAction;
});

const view = { known: true, leafId: 'leaf1', tabNumber: 1, service: 'web', url: 'https://a.test/', title: 'A', loading: false, canGoBack: false, canGoForward: false, crashed: false, dialog: false, mode: 'on-demand', blocked: false, acting: false, approvals: [] } as BrowserTabView & { known: true };

describe('the extension interface stubs', () => {
  it('draw nothing until the interface builder fills them', async () => {
    rendered = await render(createElement('div', null, createElement(ExtensionActions, { leafId: 'leaf1', view }), createElement(ExtensionsSection)));
    expect(rendered.container.firstElementChild?.innerHTML, 'both stubs render nothing').toBe('');
  });

  it('read the library\'s toolbar API from the window, and say so when the preload did not install it', () => {
    expect(browserActionApi(), 'no preload, no API').toBeUndefined();
    const api = { getState: async () => ({ actions: [] }) } as unknown as BrowserActionApi;
    (window as unknown as { browserAction?: BrowserActionApi }).browserAction = api;
    expect(browserActionApi(), 'the installed API').toBe(api);
  });
});
