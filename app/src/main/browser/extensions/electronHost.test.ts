import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appFrameCheck, clearExtensionData, ELECTRON, electronHostDeps, serviceForUrl, userAddress, type ElectronParts } from './electronHost';
import type { LoadedLibrary } from './library';

const APP = 'file:///app/out/renderer/index.html';

function parts() {
  const windows: { url: string; destroyed: boolean; closedListeners: (() => void)[] }[] = [];
  const created: Record<string, unknown>[] = [];
  const parked: { closed: boolean }[] = [];
  const createdListeners = new Set<(event: unknown, window: unknown) => void>();
  const defaultSession = { name: 'default' };
  const appContents = { session: {}, mainFrame: {} };
  const electron = {
    ipcMain: { handle: () => undefined, removeHandler: () => undefined, on: () => undefined, removeListener: () => undefined },
    app: {
      isPackaged: true,
      on: (_event: string, listener: (event: unknown, window: unknown) => void) => createdListeners.add(listener),
      removeListener: (_event: string, listener: (event: unknown, window: unknown) => void) => createdListeners.delete(listener),
    },
    session: { defaultSession },
    BrowserWindow: Object.assign(
      function BrowserWindow(this: unknown, options: Record<string, unknown>) {
        created.push(options);
        return { on: () => undefined, once: () => undefined, isDestroyed: () => false, close: () => undefined, webContents: {} };
      },
      {
        getAllWindows: () =>
          windows
            .filter((window) => !window.destroyed)
            .map((window) => ({ isDestroyed: () => window.destroyed, once: (_event: string, listener: () => void) => void window.closedListeners.push(listener), webContents: { getURL: () => window.url } })),
        fromWebContents: (contents: unknown) => (contents === appContents ? {} : null),
      },
    ),
    BaseWindow: function BaseWindow(this: unknown) {
      const window = { closed: false };
      parked.push(window);
      return { isDestroyed: () => window.closed, close: () => void (window.closed = true) };
    },
  } as unknown as ElectronParts;
  const deps = electronHostDeps({
    electron,
    isAppFrame: appFrameCheck(true, 'file:///app/out/renderer'),
    library: {} as LoadedLibrary,
    hidden: true,
    enabledFor: () => [],
    ready: async () => undefined,
    stubPreloads: () => new Map(),
    recordBlocked: () => undefined,
    emit: () => undefined,
    adopt: () => undefined,
    openTab: async () => ({ leafId: 'l' }),
    revealLeaf: () => undefined,
    removeLeaf: () => undefined,
    folderOf: () => undefined,
  });
  /** A window as Electron announces it: listed, and told about through `browser-window-created`. */
  const open = (url: string) => {
    const window = { url, destroyed: false, closedListeners: [] as (() => void)[] };
    windows.push(window);
    const handle = { isDestroyed: () => window.destroyed, once: (_event: string, listener: () => void) => void window.closedListeners.push(listener), webContents: { getURL: () => window.url } };
    for (const listener of createdListeners) listener({}, handle);
    return {
      close: () => {
        window.destroyed = true;
        for (const listener of window.closedListeners) listener();
      },
    };
  };
  return { deps, windows, created, parked, appContents, open, createdListeners, defaultSession };
}

describe('the Electron dependencies of the host', () => {
  it('registers tabs with the app window, else with one hidden window', () => {
    const { deps, windows, parked } = parts();
    const hidden = deps.tabWindow();
    expect(parked.length, 'a hidden window without an app window').toBe(1);
    expect(deps.tabWindow(), 'the same hidden window again').toBe(hidden);
    parked[0]!.closed = true;
    deps.tabWindow();
    expect(parked.length, 'a new one after it closed').toBe(2);
    windows.push({ url: 'chrome-extension://x/popup.html', destroyed: false, closedListeners: [] }, { url: APP, destroyed: true, closedListeners: [] }, { url: APP, destroyed: false, closedListeners: [] });
    expect((deps.tabWindow() as { isDestroyed(): boolean }).isDestroyed(), 'the open app window').toBe(false);
    expect(parked.length, 'no further hidden window').toBe(2);
  });

  it('tells the host when the app window has closed, not when another window closes, and stops when asked', () => {
    const { deps, open, createdListeners } = parts();
    const app = open(APP);
    let gone = 0;
    const stop = deps.watchAppWindow(() => void (gone += 1));
    const extensionWindow = open('chrome-extension://x/popup.html');
    extensionWindow.close();
    expect(gone, 'an extension window closed').toBe(0);
    app.close();
    expect(gone, 'the app window closed').toBe(1);
    stop();
    expect(createdListeners.size, 'no listener left').toBe(0);
    const later = open(APP);
    later.close();
    expect(gone, 'nothing after stop').toBe(1);
  });

  it('does not tell the host when the last app window closes after the watch stopped', () => {
    const { deps, open } = parts();
    const app = open(APP);
    let gone = 0;
    const stop = deps.watchAppWindow(() => void (gone += 1));
    stop();
    app.close();
    expect(gone, 'the app window watched before the stop closed after it').toBe(0);
  });

  it('closes the hidden window of the tabs, and makes a new one when needed again', () => {
    const { deps, parked } = parts();
    deps.tabWindow();
    deps.closeParking();
    expect(parked[0]!.closed, 'closed').toBe(true);
    deps.tabWindow();
    expect(parked, 'a new one').toHaveLength(2);
    expect(() => deps.closeParking(), 'twice').not.toThrow();
  });

  it('gives the default session as the app window\'s session', () => {
    const { deps, defaultSession } = parts();
    expect(deps.appSession, 'the session of the app window').toBe(defaultSession);
  });

  it('trusts only the main frame of an app window that shows the app page', () => {
    const { deps, appContents } = parts();
    const frame = { origin: 'file://', url: APP };
    const event = (sender: object, senderFrame: { origin: string; url: string } | null) => ({ sender: { session: {}, ...sender }, senderFrame });
    expect(deps.isAppWindowMainFrame({ sender: Object.assign(appContents, { session: {}, mainFrame: frame }), senderFrame: frame }), 'the app page').toBe(true);
    expect(deps.isAppWindowMainFrame(event({ mainFrame: frame }, frame)), 'contents outside an app window').toBe(false);
    const sub = { origin: 'file://', url: APP };
    expect(deps.isAppWindowMainFrame({ sender: Object.assign(appContents, { mainFrame: frame }), senderFrame: sub }), 'a sub-frame').toBe(false);
    const other = { origin: 'https://evil.test', url: 'https://evil.test/' };
    expect(deps.isAppWindowMainFrame({ sender: Object.assign(appContents, { mainFrame: other }), senderFrame: other }), 'another page in the window').toBe(false);
    expect(deps.isAppWindowMainFrame({ sender: Object.assign(appContents, { mainFrame: frame }), senderFrame: null }), 'a frame that is gone').toBe(false);
  });

  it('creates extension windows with the options it is given', () => {
    const { deps, created } = parts();
    deps.createWindow({ show: false, width: 380 });
    expect(created, 'the options').toEqual([{ show: false, width: 380 }]);
  });

  it('opens only http and https addresses the policy allows, and maps hosts to services', () => {
    expect(userAddress('https://Vault.Bitwarden.com/#/login'), 'normal form').toBe('https://vault.bitwarden.com/#/login');
    expect(userAddress('http://127.0.0.1:8080/'), 'loopback http').toBe('http://127.0.0.1:8080/');
    expect(userAddress('about:blank'), 'about:blank is no address for a tab').toBeUndefined();
    expect(userAddress('https://user:pw@a.test/'), 'credentials in the address').toBeUndefined();
    expect(userAddress('file:///etc/hosts'), 'file').toBeUndefined();
    expect(serviceForUrl('https://github.com/x'), 'github').toBe('github');
    expect(serviceForUrl('https://accounts.google.com/'), 'a sign-in host').toBe('web');
    expect(serviceForUrl('not a url'), 'no address').toBe('web');
  });

  it('accepts the dev server only in a build that is not packaged', () => {
    const before = process.env['ELECTRON_RENDERER_URL'];
    process.env['ELECTRON_RENDERER_URL'] = 'http://localhost:5173';
    try {
      expect(appFrameCheck(false, 'file:///r')('http://localhost:5173/index.html'), 'dev').toBe(true);
      expect(appFrameCheck(true, 'file:///r')('http://localhost:5173/index.html'), 'packaged').toBe(false);
      expect(appFrameCheck(true, 'file:///r')('file:///r/index.html'), 'the built page').toBe(true);
    } finally {
      if (before === undefined) delete process.env['ELECTRON_RENDERER_URL'];
      else process.env['ELECTRON_RENDERER_URL'] = before;
    }
  });

  it('does not load Electron in plain Node', () => {
    expect(ELECTRON, 'no Electron in a unit run').toBeUndefined();
  });

  it('clears the extension\'s data in the sessions that have a partition folder and creates no other', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agide-clear-data-'));
    try {
      for (const service of ['web', 'jira']) mkdirSync(join(dataDir, 'Partitions', service), { recursive: true });
      const cleared: string[] = [];
      const session = { fromPartition: (partition: string) => ({ clearStorageData: async (options: { origin: string }) => void cleared.push(`${partition} ${options.origin}`) }) };
      await clearExtensionData({ session }, dataDir, 'a'.repeat(32));
      expect(cleared.sort(), 'the two sessions with data').toEqual([`persist:jira chrome-extension://${'a'.repeat(32)}`, `persist:web chrome-extension://${'a'.repeat(32)}`]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
