import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { adoptPopup, attachExtensionPageGuards, ExtensionWindows, windowSize, type PageContents, type PopupLike, type WindowLike } from './extensionPages';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

class FakeContents extends EventEmitter implements PageContents {
  openHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | undefined;
  loaded: string[] = [];
  destroyed = false;
  readonly id = 7;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void {
    this.openHandler = handler;
  }
  loadURL(url: string): Promise<void> {
    this.loaded.push(url);
    return Promise.resolve();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

let nextWindowId = 30;

class FakeWindow extends EventEmitter implements WindowLike {
  readonly id = (nextWindowId += 1);
  readonly webContents = new FakeContents();
  closed = false;
  /** The page refuses to close, as one with a `beforeunload` handler does. */
  refuses = false;
  isDestroyed(): boolean {
    return this.closed;
  }
  close(): void {
    if (!this.refuses) this.destroy();
  }
  destroy(): void {
    this.closed = true;
    this.emit('closed');
  }
}

function navigate(contents: FakeContents, event: string, url: string, isMainFrame = true): boolean {
  let prevented = false;
  contents.emit(event, { url, isMainFrame, preventDefault: () => (prevented = true) });
  return prevented;
}

describe('the guards of an extension page', () => {
  it('lets the page navigate within its own extension only', () => {
    const contents = new FakeContents();
    attachExtensionPageGuards(contents, ID);
    expect(navigate(contents, 'will-navigate', `chrome-extension://${ID}/popup.html#/vault`), 'its own page').toBe(false);
    expect(navigate(contents, 'will-navigate', `chrome-extension://${OTHER}/popup.html`), 'another extension').toBe(true);
    expect(navigate(contents, 'will-navigate', 'https://evil.example/'), 'a web page').toBe(true);
    expect(navigate(contents, 'will-navigate', `chrome-extension://${ID}.evil.example/`), 'a host that starts with the id').toBe(true);
    expect(navigate(contents, 'will-redirect', 'https://evil.example/'), 'a redirect of the main frame').toBe(true);
    expect(navigate(contents, 'will-redirect', `chrome-extension://${ID}/index.html`), 'a redirect within the extension').toBe(false);
  });

  it('leaves the frames inside the page to the page', () => {
    const contents = new FakeContents();
    attachExtensionPageGuards(contents, ID);
    expect(navigate(contents, 'will-redirect', 'https://vault.example/frame', false), 'a sub-frame redirect').toBe(false);
  });

  it('denies window.open and refuses webviews', () => {
    const contents = new FakeContents();
    attachExtensionPageGuards(contents, ID);
    expect(contents.openHandler?.({ url: 'https://vault.example/' }), 'window.open').toEqual({ action: 'deny' });
    let prevented = false;
    contents.emit('will-attach-webview', { preventDefault: () => (prevented = true) });
    expect(prevented, 'a webview').toBe(true);
  });

  it('never listens to the console of the page', () => {
    const contents = new FakeContents();
    attachExtensionPageGuards(contents, ID);
    expect(contents.listenerCount('console-message'), 'no console listener').toBe(0);
  });
});

describe('windowSize', () => {
  it('clamps the size an extension asks for to 320 to 1,200 by 240 to 900', () => {
    expect(windowSize({ width: 10, height: 10 }), 'too small').toEqual({ width: 320, height: 240 });
    expect(windowSize({ width: 5000, height: 5000 }), 'too large').toEqual({ width: 1200, height: 900 });
    expect(windowSize({ width: 500.7, height: 620.2 }), 'inside, rounded down').toEqual({ width: 500, height: 620 });
    expect(windowSize({}), 'not given').toEqual({ width: 380, height: 600 });
    expect(windowSize({ width: Number.NaN, height: Number.POSITIVE_INFINITY }), 'not numbers').toEqual({ width: 380, height: 600 });
  });
});

describe('extension windows', () => {
  function setup(hidden = false) {
    const made: { options: Record<string, unknown>; window: FakeWindow }[] = [];
    const adopted: object[] = [];
    const registered: string[] = [];
    const windows = new ExtensionWindows({
      hidden,
      createWindow: (options) => {
        const window = new FakeWindow();
        made.push({ options, window });
        return window;
      },
      adopt: (contents) => void adopted.push(contents),
    });
    const session = { name: 'persist:web' };
    const library = { addTab: (tab: { id: number }, window: object) => void registered.push(`${tab.id} ${window === made.at(-1)?.window}`) };
    return { windows, made, adopted, registered, session, library };
  }


  it('accepts the library removal after closed and before contents destruction', async () => {
    const { windows, made, session } = setup();
    let removed: Promise<void> | undefined;
    await windows.open({ session, extensionId: ID, url: `chrome-extension://${ID}/page.html`, library: { addTab: (_tab, window) => {
      (window as FakeWindow).on('closed', () => { removed = Promise.resolve().then(() => windows.remove(window)); });
    } } });
    windows.dispose();
    await expect(removed, 'library callback resolves after host forgets the window').resolves.toBeUndefined();
    expect(made[0]!.window.webContents.isDestroyed(), 'contents destruction has not happened yet').toBe(false);
    expect(() => windows.remove(new FakeWindow()), 'a live foreign window remains refused').toThrow('did not open');
  });

  it('ends the other extension windows after one destroy throws', async () => {
    const { windows, made, session, library } = setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 2; i++) await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/page.html` });
      made[0]!.window.on('closed', () => { throw new Error('listener failed'); });
      windows.dispose();
      expect(made[1]!.window.closed, 'the remaining window ends').toBe(true);
      expect(log, 'the failure is logged').toHaveBeenCalledOnce();
    } finally { log.mockRestore(); }
  });
  it('opens the extension\'s own page in a sandboxed window of the session, registered as a tab and adopted', async () => {
    const { windows, made, adopted, registered, session, library } = setup();
    const { window } = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/popup.html`, width: 2000 });
    const options = made[0]!.options;
    expect(options['show'], 'shown in a visible run').toBe(true);
    expect(options['width'], 'clamped width').toBe(1200);
    expect(options['webPreferences'], 'the session and the sandbox').toEqual({ session, sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(adopted, 'adopted before the backstop looks').toEqual([made[0]!.window.webContents]);
    expect(registered, 'registered with the library with its own window').toEqual(['7 true']);
    expect((window as FakeWindow).webContents.loaded, 'the page loads').toEqual([`chrome-extension://${ID}/popup.html`]);
    expect(navigate((window as FakeWindow).webContents, 'will-navigate', 'https://evil.example/'), 'with the guards of an extension page').toBe(true);
  });

  it('never shows a window in a hidden run', async () => {
    const { windows, made, session, library } = setup(true);
    await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/popup.html` });
    expect(made[0]!.options['show'], 'hidden').toBe(false);
  });

  it('refuses a page of another extension and an address outside the extension', async () => {
    const { windows, made, session, library } = setup();
    await expect(windows.open({ session, library, extensionId: ID, url: `chrome-extension://${OTHER}/popup.html` }), 'another extension').rejects.toThrow(/own pages/);
    await expect(windows.open({ session, library, extensionId: ID, url: 'https://evil.example/' }), 'a web page').rejects.toThrow(/own pages/);
    expect(made, 'no window').toEqual([]);
  });

  it('closes a window it made and refuses one it did not make', async () => {
    const { windows, session, library } = setup();
    const { window } = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/popup.html` });
    expect(windows.owns(window), 'its own window').toBe(true);
    windows.remove(window);
    expect((window as FakeWindow).closed, 'closed').toBe(true);
    expect(windows.owns(window), 'forgotten once closed').toBe(false);
    expect(() => windows.remove(new FakeWindow()), 'a window of the app').toThrow(/did not open/);
  });

  it('knows each window by its id and the extension it was opened for', async () => {
    const { windows, session, library } = setup();
    const { window } = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/popup.html` });
    const id = (window as FakeWindow).id;
    expect(windows.ownsId(ID, id), 'its own window').toBe(true);
    expect(windows.ownsId(OTHER, id), 'not another extension\'s').toBe(false);
    expect(windows.ownsId(ID, id + 100), 'not another id').toBe(false);
    windows.remove(window);
    expect(windows.ownsId(ID, id), 'not once closed').toBe(false);
  });

  it('names the extension of the window that shows a contents, and closes that window for it', async () => {
    const { windows, session, library } = setup();
    const { window, contents } = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/popup.html` });
    expect(windows.ownerOfContents(contents), 'the window\'s contents').toBe(ID);
    expect(windows.ownerOfContents({}), 'other contents').toBeUndefined();
    expect(windows.closeShowing({}), 'no window shows other contents').toBe(false);
    expect(windows.closeShowing(contents), 'its window').toBe(true);
    expect((window as FakeWindow).closed, 'closed').toBe(true);
    expect(windows.ownerOfContents(contents), 'not once closed').toBeUndefined();
    expect(windows.closeShowing(contents), 'not twice').toBe(false);
  });

  it('names no extension for, and closes nothing of, a window that is already destroyed', async () => {
    const { windows, session, library } = setup();
    const { window, contents } = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/popup.html` });
    (window as FakeWindow).closed = true;
    expect(windows.ownerOfContents(contents), 'a destroyed window').toBeUndefined();
    expect(windows.closeShowing(contents), 'nothing to close').toBe(false);
  });

  it('closes every window it made on dispose', async () => {
    const { windows, session, library } = setup();
    const first = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/a.html` });
    const second = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/b.html` });
    windows.dispose();
    expect([(first.window as FakeWindow).closed, (second.window as FakeWindow).closed], 'both closed').toEqual([true, true]);
  });

  it('keeps a window whose page refuses to close, and ends it on dispose', async () => {
    const { windows, session, library } = setup();
    const { window } = await windows.open({ session, library, extensionId: ID, url: `chrome-extension://${ID}/a.html` });
    (window as FakeWindow).refuses = true;
    windows.remove(window);
    expect((window as FakeWindow).closed, 'the page refused').toBe(false);
    expect(windows.owns(window), 'an open window stays the extension\'s').toBe(true);
    windows.dispose();
    expect((window as FakeWindow).closed, 'ended without asking the page').toBe(true);
  });
});

describe('the popup additions', () => {
  function popup(): PopupLike & { browserWindow: FakeWindow; shown: number; destroyed: number } {
    const window = new FakeWindow();
    const value = {
      extensionId: ID,
      browserWindow: window,
      shown: 0,
      destroyed: 0,
      show() {
        value.shown += 1;
      },
      destroy() {
        value.destroyed += 1;
        window.close();
      },
    };
    return value;
  }

  it('adopts the popup, guards it, closes it on Escape and tells the renderer once when it closes', () => {
    const target = popup();
    const adopted: object[] = [];
    const closed: string[] = [];
    adoptPopup(target, { service: 'web', hidden: false, adopt: (contents) => void adopted.push(contents), closed: (service, id) => void closed.push(`${service} ${id.slice(0, 1)}`) });
    expect(adopted, 'adopted').toEqual([target.browserWindow.webContents]);
    expect(navigate(target.browserWindow.webContents, 'will-navigate', 'https://evil.example/'), 'guarded').toBe(true);
    let prevented = false;
    target.browserWindow.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, { type: 'keyDown', key: 'a' });
    expect(target.destroyed, 'another key leaves it open').toBe(0);
    target.browserWindow.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, { type: 'keyUp', key: 'Escape' });
    expect(target.destroyed, 'a key release leaves it open').toBe(0);
    target.browserWindow.webContents.emit('before-input-event', { preventDefault: () => (prevented = true) }, { type: 'keyDown', key: 'Escape' });
    expect(target.destroyed, 'Escape closes it').toBe(1);
    expect(prevented, 'the key does not reach the page').toBe(true);
    target.browserWindow.webContents.emit('destroyed');
    expect(closed, 'one closed event').toEqual(['web a']);
  });

  it('keeps the popup hidden in a hidden run', () => {
    const target = popup();
    adoptPopup(target, { service: 'web', hidden: true, adopt: () => undefined, closed: () => undefined });
    target.show();
    expect(target.shown, 'never shown').toBe(0);
    const visible = popup();
    adoptPopup(visible, { service: 'web', hidden: false, adopt: () => undefined, closed: () => undefined });
    visible.show();
    expect(visible.shown, 'shown in a visible run').toBe(1);
  });

  it('does nothing for a popup whose window is already gone', () => {
    const target = { extensionId: ID, show: () => undefined, destroy: () => undefined };
    expect(() => adoptPopup(target, { service: 'web', hidden: false, adopt: () => undefined, closed: () => undefined }), 'no window').not.toThrow();
  });
});
