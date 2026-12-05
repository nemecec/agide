// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../../../testing/fakeApi';
import { flush, render, type Rendered } from '../../../testing/render';
import { Toolbar } from '../../../ui/Toolbar';
import { ExtensionActions } from '../ExtensionActions';
import type { ActivateDetails, BrowserActionApi, BrowserActionState } from '../extensionActionsApi';
import type { BrowserTabView } from '../model';
import { takeOpener } from './popupFocus';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER = 'ponmlkjihgfedcbaponmlkjihgfedcba';

type View = BrowserTabView & { known: true };
const view = (over: Partial<Extract<BrowserTabView, { known: true }>> = {}): View =>
  ({ known: true, leafId: 'leaf1', tabNumber: 1, service: 'web', url: 'https://a.test/', title: 'A', loading: false, canGoBack: false, canGoForward: false, crashed: false, dialog: false, mode: 'on-demand', blocked: false, acting: false, approvals: [], contentsId: 7, extensions: [{ id: ID, title: 'Vault' }], ...over }) as View;

interface FakeToolbar {
  readonly api: BrowserActionApi;
  readonly activate: ReturnType<typeof vi.fn>;
  readonly observed: () => string[];
  state: BrowserActionState;
}

function installToolbarApi(state: BrowserActionState): FakeToolbar {
  const observed = new Set<string>();
  const activate = vi.fn(async (_partition: string, _details: ActivateDetails) => undefined);
  const toolbar: FakeToolbar = {
    state,
    activate,
    observed: () => [...observed],
    api: {
      getState: async () => toolbar.state,
      activate,
      addObserver: (partition) => void observed.add(partition),
      removeObserver: (partition) => void observed.delete(partition),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  };
  (window as unknown as { __agideBrowserAction?: BrowserActionApi }).__agideBrowserAction = toolbar.api;
  return toolbar;
}

const popupState: BrowserActionState = { activeTabId: 7, actions: [{ id: ID, title: 'Vault', popup: 'popup.html', text: '3', tabs: {} }] };

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  delete (window as unknown as { __agideBrowserAction?: unknown }).__agideBrowserAction;
  takeOpener('leaf1', ID);
  takeOpener('leaf2', ID);
  document.body.replaceChildren();
});

async function mount(...views: View[]): Promise<void> {
  fake = installFakeApi();
  rendered = await render(createElement(Toolbar, { 'aria-label': 'Browser' }, ...views.map((one) => createElement(ExtensionActions, { key: one.leafId, leafId: one.leafId, view: one }))));
  await flush();
}
const buttons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="extension-actions"] button')];
const popupClosed = (extensionId = ID, service = 'web') => act(async () => fake.emit({ type: 'browser.extension_popup_closed', service, extensionId } as never));

describe('the extension buttons in the tab chrome', () => {
  it('draws nothing where the preload did not install the toolbar API', async () => {
    await mount(view());
    expect(buttons(), 'no buttons').toEqual([]);
    expect(document.querySelector('[data-testid="extension-actions"]'), 'no empty container in the toolbar').toBeNull();
  });

  it('draws nothing for a tab whose service has no loaded extension, or that has no web contents yet, and observes nothing', async () => {
    const toolbar = installToolbarApi(popupState);
    await mount(view({ extensions: [] }), view({ leafId: 'leaf2', extensions: undefined }), view({ leafId: 'leaf3', contentsId: undefined }));
    expect(buttons(), 'no buttons').toEqual([]);
    expect(document.querySelector('[data-testid="extension-actions"]'), 'no empty container in the toolbar').toBeNull();
    expect(toolbar.observed(), 'nothing observed').toEqual([]);
  });

  it('draws one button per extension with its title as the name, its badge, its icon of this tab and its popup flag', async () => {
    const toolbar = installToolbarApi(popupState);
    await mount(view());
    const [button] = buttons();
    expect(button?.getAttribute('aria-label'), 'name: title and badge').toBe('Vault, 3');
    expect(button?.getAttribute('aria-haspopup'), 'a popup opens').toBe('dialog');
    expect(button?.getAttribute('aria-expanded'), 'closed at the start').toBe('false');
    expect(button?.querySelector('img')?.getAttribute('src'), 'the icon address').toBe(`crx://extension-icon/${ID}/32/2?tabId=7&partition=persist%3Aweb`);
    expect(button?.querySelector('.ui-badge')?.textContent, 'the badge count').toContain('3');
    expect(button?.querySelector('img')?.getAttribute('draggable'), 'the icon cannot be dragged out of the toolbar').toBe('false');
    expect(toolbar.observed(), 'the partition of the service is observed').toEqual(['persist:web']);
  });

  it('shows a badge that is not a number as a dot and keeps its text in the name', async () => {
    installToolbarApi({ actions: [{ id: ID, title: 'Vault', text: 'new', tabs: {} }] });
    await mount(view());
    expect(buttons()[0]?.querySelector('.ui-badge')?.getAttribute('data-kind'), 'a dot').toBe('dot');
    expect(buttons()[0]?.getAttribute('aria-label'), 'the text in the name').toBe('Vault, new');
  });

  it('shows a large count as the badge does, with a cap', async () => {
    installToolbarApi({ actions: [{ id: ID, title: 'Vault', text: '1500', tabs: {} }] });
    await mount(view());
    expect(buttons()[0]?.querySelector('.ui-badge')?.getAttribute('data-kind'), 'a count').toBe('count');
    expect(buttons()[0]?.querySelector('.ui-badge')?.textContent, 'capped at 99+').toContain('99+');
    expect(buttons()[0]?.getAttribute('aria-label'), 'the name keeps the whole number').toBe('Vault, 1500');
  });

  it('has no popup flag and no badge for an action that only reports clicks', async () => {
    installToolbarApi({ actions: [{ id: ID, title: 'Vault', tabs: {} }] });
    await mount(view());
    expect(buttons()[0]?.hasAttribute('aria-haspopup'), 'no popup flag').toBe(false);
    expect(buttons()[0]?.hasAttribute('aria-expanded'), 'no expanded state').toBe(false);
    expect(buttons()[0]?.querySelector('.ui-badge'), 'no badge').toBeNull();
  });

  it('shows the extension glyph when the icon cannot be loaded', async () => {
    installToolbarApi(popupState);
    await mount(view());
    const image = buttons()[0]!.querySelector('img')!;
    await act(async () => void image.dispatchEvent(new Event('error')));
    expect(buttons()[0]?.querySelector('img'), 'the image is gone').toBeNull();
    expect(buttons()[0]?.querySelector('svg'), 'a glyph in its place').not.toBeNull();
  });

  it('draws only text nodes for the words of an extension', async () => {
    installToolbarApi({ actions: [{ id: ID, title: '<img src=x onerror=alert(1)>', text: '<b>', tabs: {} }] });
    await mount(view());
    expect(buttons()[0]?.getAttribute('aria-label'), 'the markup stays text').toBe('<img src=x onerror=alert(1)>, <b>');
    expect(document.querySelectorAll('[data-testid="extension-actions"] img[onerror]'), 'no element was made from the title').toHaveLength(0);
  });

  it('activates the action for the tab with the rectangle of the button, and marks the popup as open', async () => {
    const toolbar = installToolbarApi(popupState);
    await mount(view());
    const [button] = buttons();
    button!.getBoundingClientRect = () => ({ left: 100, top: 10, width: 24, height: 24, right: 124, bottom: 34, x: 100, y: 10, toJSON: () => ({}) });
    await act(async () => button!.click());
    expect(toolbar.activate, 'the click').toHaveBeenCalledWith('persist:web', { eventType: 'click', extensionId: ID, tabId: 7, anchorRect: { x: 100, y: 10, width: 24, height: 24 } });
    expect(button?.getAttribute('aria-expanded'), 'open while the popup is').toBe('true');
    await popupClosed();
    expect(button?.getAttribute('aria-expanded'), 'closed when the host says so').toBe('false');
  });

  it('does not offer the library\'s menu on a right click: the extension is not told and no popup is expected', async () => {
    const toolbar = installToolbarApi(popupState);
    await mount(view());
    await act(async () => void buttons()[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    expect(toolbar.activate, 'the library is not called').not.toHaveBeenCalled();
    expect(buttons()[0]?.getAttribute('aria-expanded'), 'no popup is expected').toBe('false');
  });

  it('is not expanded when the activation fails', async () => {
    const toolbar = installToolbarApi(popupState);
    toolbar.activate.mockRejectedValueOnce(new Error('Unable to get active tab'));
    await mount(view());
    await act(async () => buttons()[0]!.click());
    await flush();
    expect(buttons()[0]?.getAttribute('aria-expanded'), 'no popup opened').toBe('false');
  });

  it('returns focus to the button that opened the popup when it closes and focus is on nothing', async () => {
    installToolbarApi(popupState);
    await mount(view());
    await act(async () => buttons()[0]!.click());
    await act(async () => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement, 'focus is on the body').toBe(document.body);
    await popupClosed();
    expect(document.activeElement, 'back on the button').toBe(buttons()[0]);
  });

  it('leaves the focus where the user put it when the popup closes because of a click elsewhere in the window', async () => {
    installToolbarApi(popupState);
    await mount(view());
    await act(async () => buttons()[0]!.click());
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    await popupClosed();
    expect(document.activeElement, 'the field keeps it').toBe(field);
  });

  it('returns focus only in the tab whose button opened the popup, and for the closed extension of this service only', async () => {
    installToolbarApi(popupState);
    await mount(view(), view({ leafId: 'leaf2', contentsId: 8 }));
    const [first, second] = buttons();
    await act(async () => first!.click());
    await act(async () => (document.activeElement as HTMLElement | null)?.blur());
    await popupClosed(OTHER);
    expect(document.activeElement, 'another extension closed').toBe(document.body);
    await popupClosed(ID, 'github');
    expect(document.activeElement, 'another service closed').toBe(document.body);
    await popupClosed();
    expect(document.activeElement, 'the first tab\'s button, not the second').toBe(first);
    expect(second?.getAttribute('aria-expanded'), 'the second was never open').toBe('false');
  });

  it('does not move the focus when a popup closes that no button of this window opened', async () => {
    installToolbarApi(popupState);
    await mount(view());
    await act(async () => (document.activeElement as HTMLElement | null)?.blur());
    await popupClosed();
    expect(document.activeElement, 'the focus stays on the body').toBe(document.body);
  });

  it('does not expect a popup after a click on an action that has none, so a later popup does not take the focus', async () => {
    const toolbar = installToolbarApi({ actions: [{ id: ID, title: 'Vault', tabs: {} }] });
    await mount(view());
    await act(async () => buttons()[0]!.click());
    await act(async () => (document.activeElement as HTMLElement | null)?.blur());
    await popupClosed();
    expect(toolbar.activate.mock.calls[0]?.[1], 'the extension was told of the click').toMatchObject({ eventType: 'click', extensionId: ID });
    expect(document.activeElement, 'no button opened a popup').toBe(document.body);
  });

  it('forgets the opener when the activation fails, so a popup that opens later does not take the focus', async () => {
    const toolbar = installToolbarApi(popupState);
    toolbar.activate.mockRejectedValueOnce(new Error('Unable to get active tab'));
    await mount(view());
    await act(async () => buttons()[0]!.click());
    await flush();
    await act(async () => (document.activeElement as HTMLElement | null)?.blur());
    await popupClosed();
    expect(document.activeElement, 'the focus stays on the body').toBe(document.body);
  });

  it('closes only the popup of the extension that the host names, when a tab has two buttons', async () => {
    installToolbarApi({ activeTabId: 7, actions: [{ id: ID, title: 'Vault', popup: 'popup.html', tabs: {} }, { id: OTHER, title: 'Other', popup: 'popup.html', tabs: {} }] });
    await mount(view({ extensions: [{ id: ID, title: 'Vault' }, { id: OTHER, title: 'Other' }] }));
    const [first, second] = buttons();
    await act(async () => first!.click());
    expect(first?.getAttribute('aria-expanded'), 'the first is open').toBe('true');
    await popupClosed(OTHER);
    expect(first?.getAttribute('aria-expanded'), 'the close of the other extension leaves it open').toBe('true');
    expect(second?.getAttribute('aria-expanded'), 'the second was never open').toBe('false');
    await popupClosed();
    expect(first?.getAttribute('aria-expanded'), 'its own close ends it').toBe('false');
  });

  it('observes and activates the partition of the tab\'s own service', async () => {
    const toolbar = installToolbarApi(popupState);
    await mount(view({ service: 'github' }));
    expect(toolbar.observed(), 'the partition of the service').toEqual(['persist:github']);
    expect(buttons()[0]?.querySelector('img')?.getAttribute('src'), 'the icon of the same partition').toContain('partition=persist%3Agithub');
    await act(async () => buttons()[0]!.click());
    expect(toolbar.activate.mock.calls[0]?.[0], 'the activation names the same partition').toBe('persist:github');
  });

  it('stops observing the partition when the tab goes away', async () => {
    const toolbar = installToolbarApi(popupState);
    await mount(view());
    expect(toolbar.observed(), 'observed while shown').toEqual(['persist:web']);
    await rendered?.unmount();
    rendered = undefined;
    expect(toolbar.observed(), 'released').toEqual([]);
  });
});
