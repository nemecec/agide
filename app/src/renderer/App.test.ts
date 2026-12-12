// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from './testing/fakeApi';
import { render, type Rendered } from './testing/render';

vi.mock('./layout/LayoutHost', () => ({ LayoutHost: () => createElement('main', { 'data-testid': 'layout' }) }));
vi.mock('./panes/swarm/SwarmActionDialogs', () => ({ SwarmActionDialogs: () => null }));
vi.mock('./theme/ThemeNotice', () => ({ ThemeNotice: () => null }));

const { App } = await import('./App');

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

describe('App', () => {
  it('shows the quick command bar for Cmd+T anywhere in the window', async () => {
    installFakeApi({ quickbar_settings_get: { modelHelp: true }, quickbar_open: {}, browser_views_suspend: { stills: [] }, browser_views_resume: {} });
    rendered = await render(createElement(App));
    expect(document.querySelector('[data-testid="quickbar"]'), 'the bar is closed at first').toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-testid="quickbar"]'), 'the bar shows after the chord').not.toBeNull();
  });
});
