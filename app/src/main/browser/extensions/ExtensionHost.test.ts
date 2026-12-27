import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { BrowserExtensionEvent } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';
import { ExtensionHost, type EnabledExtensionEntry, type HostDeps, type HostSession } from './ExtensionHost';
import type { LibraryInstance, LibraryOptions, LoadedLibrary } from './library';
import { BINDING_REFUSAL, type IpcLike, type WorkerLike } from './senderBinding';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

function fakeIpc() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const listeners = new Map<string, Set<(...args: any[]) => unknown>>();
  const ipc: IpcLike = {
    handle: (channel, handler) => {
      if (handlers.has(channel)) throw new Error(`second handler for ${channel}`);
      handlers.set(channel, handler);
    },
    removeHandler: (channel) => void handlers.delete(channel),
    on: (channel, listener) => listeners.set(channel, (listeners.get(channel) ?? new Set()).add(listener)),
    removeListener: (channel, listener) => listeners.get(channel)?.delete(listener),
  };
  return { ipc, handlers, listeners, invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!(...args) };
}

class FakeSession extends EventEmitter implements HostSession {
  constructor(readonly partition = '') {
    super();
  }
  readonly log: string[] = [];
  readonly preloads: string[] = [];
  readonly workers = new Map<number, WorkerLike>();
  /** The id Electron derives for a folder; a test can make it differ from the record. */
  idOf = (path: string): string => path.split('/').at(-2) ?? '';
  readonly extensions = {
    loadExtension: async (path: string, options: { allowFileAccess: boolean }) => {
      this.log.push(`load ${path} fileAccess=${options.allowFileAccess}`);
      return { id: this.idOf(path) };
    },
    removeExtension: (id: string) => void this.log.push(`remove ${id.slice(0, 1)}`),
  };
  readonly serviceWorkers = Object.assign(new EventEmitter(), { getWorkerFromVersionID: (versionId: number) => this.workers.get(versionId) });
  registerPreloadScript(script: { id: string; type: string; filePath: string }): string {
    this.preloads.push(script.id);
    this.log.push(`register ${script.id}`);
    return script.id;
  }
  unregisterPreloadScript(id: string): void {
    this.preloads.splice(this.preloads.indexOf(id), 1);
    this.log.push(`unregister ${id}`);
  }
}

/** A stand-in for electron-chrome-extensions: one shared routing delegate on ipcMain, a router per session, a popup event. */
function fakeLibrary(ipc: IpcLike) {
  const instances: FakeInstance[] = [];
  let delegate: { onRouterMessage: (...args: any[]) => unknown; onRemoteMessage: (...args: any[]) => unknown; onAddListener: (...args: any[]) => unknown; onRemoveListener: (...args: any[]) => unknown } | undefined;
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const sent: string[] = [];
  const iconSessions: object[] = [];
  let resolver: ((partition: string) => object) | undefined;
  class FakeInstance extends EventEmitter implements LibraryInstance {
    static handleCRXProtocol(session: object): void {
      iconSessions.push(session);
    }
    readonly tabs: string[] = [];
    readonly tabSet = new Set<{ id: number }>();
    active: { id: number } | undefined;
    readonly ctx: LibraryInstance['ctx'];
    constructor(readonly options: LibraryOptions) {
      super();
      if (instances.some((instance) => instance.options.session === options.session)) throw new Error('Extensions instance already exists for the given session');
      instances.push(this);
      const session = options.session as FakeSession;
      const router = {
        onExtensionMessage: async (event: unknown, extensionId: string | undefined, name: string, ...args: unknown[]) => handlers.get(name)?.(event, extensionId, ...args),
        sendEvent: (target: string | undefined, eventName: string, ...args: unknown[]) => void sent.push(`${target === undefined ? 'all' : target.slice(0, 1)} ${eventName} ${JSON.stringify(args)}`),
      };
      if (delegate === undefined) {
        const routeOf = (event: { sender?: { session: object }; session?: object }) => instances.find((instance) => instance.options.session === (event.session ?? event.sender?.session))?.ctx.router;
        delegate = {
          onRouterMessage: async (event: any, id: string, name: string, ...args: unknown[]) => routeOf(event)?.onExtensionMessage(event, id, name, ...args),
          onRemoteMessage: async (event: any, partition: string, name: string, ...args: unknown[]) =>
            instances.find((instance) => (instance.options.session as FakeSession).partition === partition)?.ctx.router.onExtensionMessage(event, undefined, name, ...args),
          onAddListener: () => undefined,
          onRemoveListener: () => undefined,
        };
        ipc.handle('crx-msg', delegate.onRouterMessage);
        ipc.handle('crx-msg-remote', delegate.onRemoteMessage);
        ipc.on('crx-add-listener', delegate.onAddListener);
        ipc.on('crx-remove-listener', delegate.onRemoveListener);
      }
      this.ctx = {
        router: Object.assign(router, { delegate }),
        store: {
          getTabById: (id: number) => [...this.tabSet].find((tab) => tab.id === id),
          getActiveTabOfCurrentWindow: () => this.active,
        },
      };
      session.registerPreloadScript({ id: 'crx-mv2-preload', type: 'frame', filePath: '/lib/preload.js' });
      session.registerPreloadScript({ id: 'crx-mv3-preload', type: 'service-worker', filePath: '/lib/preload.js' });
    }
    addTab(tab: { id: number }): void {
      this.tabs.push(`add ${tab.id}`);
      this.tabSet.add(tab);
    }
    removeTab(tab: { id: number }): void {
      this.tabs.push(`remove ${tab.id}`);
    }
    selectTab(tab: { id: number }): void {
      this.tabs.push(`select ${tab.id}`);
    }
  }
  const library: LoadedLibrary = {
    ElectronChromeExtensions: FakeInstance,
    setSessionPartitionResolver: (next) => {
      resolver = next;
    },
    preloadPath: '/lib/preload.js',
  };
  return { library, instances, handlers, sent, iconSessions, resolve: (partition: string) => resolver?.(partition) };
}

const entry = (id: string, version = '1'): EnabledExtensionEntry => ({
  id,
  dir: `/data/browser-extensions/${id}/${version}`,
  webAccessible: [{ resources: ['frame.html'], matches: ['http://127.0.0.1/*'], useDynamicUrl: true }],
  allowHosts: ['vault.example'],
  pageHosts: [],
  permissions: ['cookies'],
  hostPermissions: ['https://*/*'],
});

function setup(overrides: Partial<HostDeps> = {}) {
  const main = fakeIpc();
  const { library, instances, handlers, sent, iconSessions, resolve } = fakeLibrary(main.ipc);
  const appWindow = { gone: [] as (() => void)[], parkingClosed: 0, stopped: 0 };
  const enabled = new Map<ServiceId, EnabledExtensionEntry[]>();
  const events: BrowserExtensionEvent[] = [];
  const blocked: string[] = [];
  const adopted: object[] = [];
  const windows: EventEmitter[] = [];
  let ready: () => void = () => undefined;
  let readyPromise: Promise<void> = Promise.resolve();
  const deps: HostDeps = {
    library,
    ipcMain: main.ipc,
    hidden: true,
    enabledFor: (service) => enabled.get(service) ?? [],
    ready: () => readyPromise,
    stubPreloads: () => new Map([['agide-crx-side-panel', '/stubs/side.js'], ['agide-crx-capture-visible-tab', '/stubs/capture.js']]),
    recordBlocked: (id, service, host) => void blocked.push(`${id.slice(0, 1)} ${service} ${host}`),
    emit: (event) => void events.push(event),
    tabWindow: () => ({ name: 'main' }),
    closeParking: () => void (appWindow.parkingClosed += 1),
    watchAppWindow: (gone) => {
      appWindow.gone.push(gone);
      return () => void (appWindow.stopped += 1);
    },
    appSession: { name: 'app window session' },
    isAppWindowMainFrame: (event) => event.senderFrame?.url === 'app://agide/index.html',
    adopt: (contents) => void adopted.push(contents),
    createWindow: (options) => {
      const window = Object.assign(new EventEmitter(), {
        id: 300 + windows.length,
        options,
        webContents: Object.assign(new EventEmitter(), { id: 900 + windows.length, setWindowOpenHandler: () => undefined, loadURL: async () => undefined, isDestroyed: () => false }),
        closed: false,
        isDestroyed: () => window.closed,
        close: () => window.destroy(),
        destroy: () => {
          window.closed = true;
          window.emit('closed');
        },
      });
      windows.push(window);
      return window;
    },
    userAddress: (url) => (/^https?:/.test(url) ? new URL(url).href : undefined),
    serviceForUrl: () => 'web',
    folderOf: () => 'folder-1',
    openTab: async () => ({ leafId: 'leaf-new' }),
    revealLeaf: () => undefined,
    removeLeaf: () => undefined,
    now: () => 0,
    ...overrides,
  };
  const host = new ExtensionHost(deps);
  return {
    host,
    main,
    instances,
    handlers,
    enabled,
    events,
    blocked,
    adopted,
    windows,
    sent,
    iconSessions,
    resolve,
    appWindow,
    holdReady: () => {
      readyPromise = new Promise((resolve) => (ready = resolve));
      return () => ready();
    },
  };
}

const extensionFrame = (id: string, session: object) => {
  const frame = { origin: `chrome-extension://${id}`, url: `chrome-extension://${id}/popup.html` };
  return { type: 'frame' as const, sender: { session, mainFrame: frame }, senderFrame: frame };
};

describe('the library per session', () => {
  it('creates no instance, preload or IPC for a session without an enabled extension', async () => {
    const { host, instances, main } = setup();
    const session = new FakeSession();
    await host.prepare('web', session);
    expect(instances, 'no instance').toEqual([]);
    expect(session.preloads, 'no preload').toEqual([]);
    expect(main.handlers.size, 'no library IPC').toBe(0);
    expect(host.request('web', { url: 'https://evil.example/', initiatorOrigin: `chrome-extension://${ID}`, fromTab: false }), 'no extension to attribute').toBe('not_extension');
  });

  it('registers the stubs around the library\'s preload, binds the IPC and loads the extension without file access', async () => {
    const { host, instances, enabled, main, events } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    expect(instances, 'one instance').toHaveLength(1);
    expect(session.preloads, 'the side panel before the library, the capture after it, each for frames and workers').toEqual([
      'agide-crx-side-panel-frame',
      'agide-crx-side-panel-service-worker',
      'crx-mv2-preload',
      'crx-mv3-preload',
      'agide-crx-capture-visible-tab-frame',
      'agide-crx-capture-visible-tab-service-worker',
    ]);
    expect(session.log.filter((line) => line.startsWith('load')), 'the approved folder, without file access').toEqual([`load /data/browser-extensions/${ID}/1 fileAccess=false`]);
    expect(host.loaded('web'), 'loaded').toEqual([ID]);
    await expect(main.invoke('crx-msg', extensionFrame(OTHER, session), ID, 'cookies.getAll'), 'the ipcMain channel is bound').rejects.toThrow(BINDING_REFUSAL);
    expect(events, 'the change is announced').toEqual([{ type: 'browser.extensions_changed', extensionId: ID }]);
  });

  it('loads nothing before the checks at start are done', async () => {
    const { host, enabled, holdReady } = setup();
    enabled.set('web', [entry(ID)]);
    const release = holdReady();
    const session = new FakeSession();
    const prepared = host.prepare('web', session);
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.log, 'nothing loaded while the checks run').toEqual([]);
    release();
    await prepared;
    expect(host.loaded('web'), 'loaded after the checks').toEqual([ID]);
  });

  it('does not run a copy whose loaded id differs from its record', async () => {
    const { host, enabled } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    session.idOf = () => OTHER;
    await host.prepare('web', session);
    expect(session.log.at(-1), 'removed again').toBe('remove b');
    expect(host.loaded('web'), 'not loaded').toEqual([]);
  });

  it('keeps one instance per session across preparations and refreshes', async () => {
    const { host, enabled, instances } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    await host.prepare('web', session);
    await host.refresh();
    expect(instances, 'one instance').toHaveLength(1);
    expect(session.log.filter((line) => line.startsWith('load')), 'loaded once').toHaveLength(1);
  });

  it('removes the extension and unregisters every preload when the last extension is switched off, and registers them again when one comes back', async () => {
    const { host, enabled, instances } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    enabled.set('web', []);
    await host.refresh();
    expect(session.preloads, 'no preload left').toEqual([]);
    expect(session.log.includes(`remove a`), 'the extension is removed').toBe(true);
    expect(host.loaded('web'), 'nothing loaded').toEqual([]);
    expect(host.request('web', { url: 'https://vault.example/', initiatorOrigin: `chrome-extension://${ID}`, fromTab: false }), 'a request of the removed extension').toBe('block');
    enabled.set('web', [entry(ID)]);
    await host.refresh();
    expect(instances, 'the instance stays').toHaveLength(1);
    expect(session.preloads, 'registered again in the same order').toEqual([
      'agide-crx-side-panel-frame',
      'agide-crx-side-panel-service-worker',
      'crx-mv2-preload',
      'crx-mv3-preload',
      'agide-crx-capture-visible-tab-frame',
      'agide-crx-capture-visible-tab-service-worker',
    ]);
    expect(host.loaded('web'), 'loaded again').toEqual([ID]);
  });

  it('replaces the loaded copy when another version is approved', async () => {
    const { host, enabled } = setup();
    enabled.set('web', [entry(ID, '1')]);
    const session = new FakeSession();
    await host.prepare('web', session);
    enabled.set('web', [entry(ID, '2')]);
    await host.refresh();
    expect(session.log.slice(-2), 'the old copy goes, the new one loads').toEqual(['remove a', `load /data/browser-extensions/${ID}/2 fileAccess=false`]);
  });

  it('keeps going when a load fails', async () => {
    const { host, enabled } = setup();
    enabled.set('web', [entry(ID), entry(OTHER)]);
    const session = new FakeSession();
    session.extensions.loadExtension = async (path: string) => {
      if (path.includes(ID)) throw new Error('bad manifest');
      return { id: OTHER };
    };
    await host.prepare('web', session);
    expect(host.loaded('web'), 'the other extension loads').toEqual([OTHER]);
  });

  it('binds the channels of each extension worker when it starts, after the library', async () => {
    const { host, enabled } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    const worker = fakeIpc();
    worker.ipc.handle('crx-msg', async () => 'library');
    worker.ipc.handle('crx-msg-remote', async () => 'library');
    session.workers.set(4, { scope: `chrome-extension://${ID}/`, ipc: worker.ipc });
    session.serviceWorkers.emit('running-status-changed', { runningStatus: 'running', versionId: 4 });
    await expect(worker.invoke('crx-msg-remote', {}, 'persist:web', 'browserAction.getState'), 'not yet bound while running').resolves.toBe('library');
    session.serviceWorkers.emit('running-status-changed', { runningStatus: 'starting', versionId: 4 });
    session.serviceWorkers.emit('running-status-changed', { runningStatus: 'starting', versionId: 5 });
    await expect(worker.invoke('crx-msg-remote', {}, 'persist:web', 'browserAction.getState'), 'a worker\'s remote call').rejects.toThrow(BINDING_REFUSAL);
  });
});

describe('the remote channel and activations', () => {
  const appEvent = (zoom = 1) => {
    const frame = { origin: 'app://agide', url: 'app://agide/index.html' };
    return { type: 'frame' as const, sender: { session: {}, mainFrame: frame, getZoomFactor: () => zoom }, senderFrame: frame };
  };

  it('passes the toolbar for a partition with a loaded extension and refuses one without', async () => {
    const { host, enabled, main, handlers } = setup();
    handlers.set('browserAction.getState', async () => ({ actions: [] }));
    enabled.set('web', [entry(ID)]);
    await host.prepare('web', new FakeSession('persist:web'));
    await host.prepare('slack', new FakeSession('persist:slack'));
    await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:web', 'browserAction.getState'), 'web has an extension').resolves.toEqual({ actions: [] });
    await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:slack', 'browserAction.getState'), 'slack has none').rejects.toThrow(BINDING_REFUSAL);
    await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:jira', 'browserAction.getState'), 'jira was never prepared').rejects.toThrow(BINDING_REFUSAL);
  });

  it('selects the named tab and scales the anchor before the library activates the action', async () => {
    const { host, enabled, main, handlers, instances } = setup();
    const seen: unknown[] = [];
    handlers.set('browserAction.activate', async (_event, _id, details) => void seen.push(details));
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession('persist:web');
    await host.prepare('web', session);
    const tab = { id: 41, isDestroyed: () => false };
    host.tabCreated('web', 'leaf-1', tab);
    await main.invoke('crx-msg-remote', appEvent(2), 'persist:web', 'browserAction.activate', { eventType: 'click', extensionId: ID, tabId: 41, anchorRect: { x: 5, y: 6, width: 7, height: 8 } });
    expect(instances[0]!.tabs, 'registered, then selected').toEqual(['add 41', 'select 41']);
    expect(seen, 'the anchor in native pixels').toEqual([{ eventType: 'click', extensionId: ID, tabId: 41, anchorRect: { x: 10, y: 12, width: 14, height: 16 } }]);
  });
});

describe('the tab bridge through the host', () => {
  it('registers a tab that came before the session\'s library, and tells the library about focus and removal', async () => {
    const { host, enabled, instances } = setup();
    const tab = { id: 7, isDestroyed: () => false };
    host.tabCreated('web', 'leaf-1', tab);
    enabled.set('web', [entry(ID)]);
    await host.prepare('web', new FakeSession());
    host.tabFocused(tab);
    host.tabDestroyed(tab);
    expect(instances[0]!.tabs, 'add, select, remove').toEqual(['add 7', 'select 7', 'remove 7']);
  });

  it('knows the calling extension inside its library call, so an extension can open a tab of its allowed hosts', async () => {
    const opened: string[] = [];
    const tabs = new Map<string, { id: number; isDestroyed(): boolean }>();
    let hostRef: ExtensionHost | undefined;
    const { host, enabled, main, handlers, instances } = setup({
      openTab: async (input) => {
        opened.push(input.url);
        const tab = { id: 60 + opened.length, isDestroyed: () => false };
        tabs.set(`leaf-${opened.length + 1}`, tab);
        hostRef?.tabCreated('web', `leaf-${opened.length + 1}`, tab);
        return { leafId: `leaf-${opened.length + 1}` };
      },
    });
    hostRef = host;
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    host.tabCreated('web', 'leaf-1', { id: 50, isDestroyed: () => false });
    handlers.set('tabs.create', async (_event, _id, details) => {
      await Promise.resolve();
      const [tab] = await instances[0]!.options.createTab(details as { url: string });
      return (tab as { id: number }).id;
    });
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.create', { url: 'https://vault.example/login' }), 'an allowed host').resolves.toBe(61);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.create', { url: 'https://evil.example/' }), 'a host outside the list').rejects.toThrow(/not on the extension's list/);
    await expect(instances[0]!.options.createTab({ url: 'https://vault.example/' }), 'a call outside any extension call').rejects.toThrow(/no extension/);
    expect(opened, 'one tab').toEqual(['https://vault.example/login']);
  });

  it('opens an extension window for the calling extension\'s own page only, and closes only its own windows', async () => {
    const { host, enabled, main, handlers, instances, windows, adopted } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    handlers.set('windows.create', async (_event, _id, details) => instances[0]!.options.createWindow(details as { url: string }));
    const window = await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.create', { url: `chrome-extension://${ID}/popup.html`, width: 9999 });
    expect(windows, 'one window').toHaveLength(1);
    expect((windows[0] as unknown as { options: Record<string, unknown> }).options['show'], 'hidden in a hidden run').toBe(false);
    expect((windows[0] as unknown as { options: Record<string, unknown> }).options['width'], 'clamped').toBe(1200);
    expect(adopted, 'adopted').toEqual([(windows[0] as unknown as { webContents: object }).webContents]);
    expect(instances[0]!.tabs, 'its contents registered as a tab').toEqual(['add 900']);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.create', { url: [`chrome-extension://${ID}/a.html`, `chrome-extension://${OTHER}/b.html`] }), 'another extension\'s page').rejects.toThrow(/own pages/);
    await expect(instances[0]!.options.createWindow({ url: `chrome-extension://${ID}/a.html` }), 'outside an extension call').rejects.toThrow(/no extension/);
    expect(() => instances[0]!.options.removeWindow({}), 'a window it did not open').toThrow(/did not open/);
    instances[0]!.options.removeWindow(window as object);
    expect((window as { closed: boolean }).closed, 'its own window closes').toBe(true);
  });

  it('answers false to permission requests', async () => {
    const { host, enabled, instances } = setup();
    enabled.set('web', [entry(ID)]);
    await host.prepare('web', new FakeSession());
    await expect(instances[0]!.options.requestPermissions(), 'requestPermissions').resolves.toBe(false);
  });
});

describe('the popup', () => {
  it('adopts the popup, announces its close once, and closes it on dispose', async () => {
    const { host, enabled, instances, adopted, events } = setup();
    enabled.set('web', [entry(ID)]);
    await host.prepare('web', new FakeSession());
    const browserWindow = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { id: 70, setWindowOpenHandler: () => undefined, loadURL: async () => undefined, isDestroyed: () => false }),
      isDestroyed: () => false,
      close: () => undefined,
    });
    let destroyed = 0;
    const popup = { extensionId: ID, browserWindow, show: () => undefined, destroy: () => void (destroyed += 1) };
    instances[0]!.emit('browser-action-popup-created', popup);
    expect(adopted, 'adopted').toEqual([browserWindow.webContents]);
    host.dispose();
    expect(destroyed, 'closed on dispose').toBe(1);
    browserWindow.emit('closed');
    expect(events.filter((event) => event.type === 'browser.extension_popup_closed'), 'one close event').toEqual([{ type: 'browser.extension_popup_closed', service: 'web', extensionId: ID }]);
  });
});

describe('frames and requests', () => {
  it('decides frames by the extensions loaded in the session', async () => {
    const { host, enabled } = setup();
    enabled.set('web', [entry(ID)]);
    await host.prepare('web', new FakeSession());
    expect(host.extensionFrame('web', 'chrome-extension://0b2c7d1e-1111-4222-8333-444455556666/frame.html', false), 'the dynamic step').toBe(true);
    expect(host.extensionFrame('web', `chrome-extension://${ID}/frame.html`, true), 'the redirect to the id').toBe(true);
    expect(host.extensionFrame('web', `chrome-extension://${ID}/frame.html`, false), 'a page\'s frame by the plain id').toBe(false);
    expect(host.extensionFrame('web', `chrome-extension://${OTHER}/frame.html`, true), 'an extension that is not loaded').toBe(false);
    expect(host.extensionFrame('slack', `chrome-extension://${ID}/frame.html`, true), 'a session without it').toBe(false);
  });

  it('allows an extension\'s requests to its hosts, blocks and records the others, and hands page requests on', async () => {
    const { host, enabled, blocked, events } = setup();
    enabled.set('web', [entry(ID)]);
    await host.prepare('web', new FakeSession());
    expect(host.request('web', { url: 'https://vault.example/api', initiatorOrigin: `chrome-extension://${ID}`, fromTab: false }), 'an allowed host').toBe('allow');
    expect(host.request('web', { url: 'https://evil.example/x', initiatorOrigin: `chrome-extension://${ID}`, fromTab: false }), 'another host').toBe('block');
    expect(host.request('web', { url: 'https://evil.example/y', frameOrigin: `chrome-extension://${ID}`, fromTab: true }), 'an overlay frame in a tab').toBe('block');
    expect(host.request('web', { url: 'https://evil.example/', initiatorOrigin: 'https://page.example', fromTab: true }), 'a page request').toBe('not_extension');
    expect(blocked, 'recorded by host').toEqual(['a web evil.example', 'a web evil.example']);
    expect(events.filter((event) => event.type === 'browser.extension_host_blocked'), 'announced once in the minute').toEqual([{ type: 'browser.extension_host_blocked', extensionId: ID, service: 'web', host: 'evil.example' }]);
  });

  it('counts the extension frames of a tab from the frame tree', () => {
    const { host } = setup();
    const contents = { mainFrame: { framesInSubtree: [{ origin: 'https://page.example', url: 'https://page.example/' }, { origin: `chrome-extension://${ID}`, url: `chrome-extension://${ID}/frame.html` }] } };
    expect(host.extensionFrames(contents), 'one extension frame').toBe(1);
  });
});

describe('the call rules through the host', () => {
  const tab = (id: number, url: string) => ({ id, isDestroyed: () => false, getURL: () => url });

  async function loadedHost() {
    const context = setup();
    context.enabled.set('web', [entry(ID)]);
    const session = new FakeSession('persist:web');
    await context.host.prepare('web', session);
    return { ...context, session };
  }

  it('refuses tabs.update to an address outside the rules before the library loads it, and passes an allowed one in its normal form', async () => {
    const { host, main, handlers, session } = await loadedHost();
    const loads: unknown[] = [];
    handlers.set('tabs.update', async (_event, _id, tabId, props) => void loads.push([tabId, props]));
    host.tabCreated('web', 'leaf-1', tab(41, 'https://page.example/'));
    for (const url of ['data:text/html,x', 'file:///etc/hosts', `chrome-extension://${ID}/popup.html`, 'https://evil.example/']) {
      await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.update', 41, { url }), url).rejects.toThrow(BINDING_REFUSAL);
    }
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.update', 41, { url: 'https://VAULT.example' });
    expect(loads, 'only the allowed address, in its normal form').toEqual([[41, { url: 'https://vault.example/' }]]);
  });

  it('refuses an address for an extension window, which is no leaf', async () => {
    const { main, handlers, session, instances } = await loadedHost();
    const loads: unknown[] = [];
    handlers.set('tabs.update', async (_event, _id, tabId, props) => void loads.push([tabId, props]));
    handlers.set('windows.create', async (_event, _id, details) => instances[0]!.options.createWindow(details as { url: string }));
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.create', { url: `chrome-extension://${ID}/popup.html` });
    expect(instances[0]!.tabs, 'the window\'s contents are a tab of the library').toEqual(['add 900']);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.update', 900, { url: 'https://vault.example/' }), 'the extension window').rejects.toThrow(BINDING_REFUSAL);
    expect(loads, 'nothing loaded').toEqual([]);
  });

  it('refuses tabs.remove of a tab the extension did not open, before the library forgets it', async () => {
    const { host, main, handlers, session } = await loadedHost();
    const removed: unknown[] = [];
    handlers.set('tabs.remove', async (_event, _id, tabId) => void removed.push(tabId));
    host.tabCreated('web', 'leaf-1', tab(41, 'https://page.example/'));
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.remove', 41), 'the user\'s tab').rejects.toThrow(BINDING_REFUSAL);
    expect(removed, 'the library never saw it').toEqual([]);
  });

  it('closes the extension\'s own window when it removes the tab of that window, as the library\'s tabs.remove does it', async () => {
    const { main, handlers, session, instances, windows } = await loadedHost();
    handlers.set('windows.create', async (_event, _id, details) => instances[0]!.options.createWindow(details as { url: string }));
    handlers.set('tabs.remove', async (_event, _id, ids) => {
      for (const id of ids as number[]) {
        const contents = instances[0]!.ctx.store.getTabById(id);
        if (contents !== undefined) instances[0]!.options.removeTab(contents, {});
      }
    });
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.create', { url: `chrome-extension://${ID}/popup.html` });
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.remove', 900);
    expect((windows[0] as unknown as { closed: boolean }).closed, 'the window of the tab closed').toBe(true);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.update', (windows[0] as unknown as { id: number }).id, {}), 'the window is no longer the extension\'s').rejects.toThrow(BINDING_REFUSAL);
  });

  it('acts on a window only when the host opened it for the extension, so the app window cannot be removed or resized', async () => {
    const { host, main, handlers, session, instances } = await loadedHost();
    const acted: string[] = [];
    handlers.set('windows.remove', async (_event, _id, windowId) => void acted.push(`remove ${String(windowId)}`));
    handlers.set('windows.update', async (_event, _id, windowId) => void acted.push(`update ${String(windowId)}`));
    handlers.set('windows.create', async (_event, _id, details) => instances[0]!.options.createWindow(details as { url: string }));
    const opened = (await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.create', { url: `chrome-extension://${ID}/popup.html` })) as { id: number };
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.remove', 1), 'the app window').rejects.toThrow(BINDING_REFUSAL);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.update', 1, { state: 'minimized' }), 'the app window minimized').rejects.toThrow(BINDING_REFUSAL);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.remove'), 'the current window').rejects.toThrow(BINDING_REFUSAL);
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.update', opened.id, { state: 'maximized' });
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.remove', opened.id);
    expect(acted, 'only its own window').toEqual([`update ${opened.id}`, `remove ${opened.id}`]);
    expect(host, 'the host').toBeDefined();
  });

  it('filters cookies.getAll and cookies.onChanged by the extension\'s hosts', async () => {
    const { main, handlers, session, instances, sent } = await loadedHost();
    const cookies = [{ name: 'a', domain: 'vault.example', httpOnly: true }, { name: 'b', domain: '.bank.example', httpOnly: true }];
    handlers.set('cookies.getAll', async () => cookies);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'cookies.getAll', {}), 'the cookies of its hosts').resolves.toEqual([cookies[0]]);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'cookies.get', { url: 'https://bank.example/', name: 'b' }), 'a cookie of another host').rejects.toThrow(BINDING_REFUSAL);
    instances[0]!.ctx.router.sendEvent(undefined, 'cookies.onChanged', { cookie: cookies[1], removed: false });
    instances[0]!.ctx.router.sendEvent(undefined, 'cookies.onChanged', { cookie: cookies[0], removed: false });
    expect(sent.map((line) => line.split(' ').slice(0, 2).join(' ')), 'the change of its own host, to it alone').toEqual(['a cookies.onChanged']);
  });

  it('refuses a page of an extension that was switched off, though the page keeps calling the library', async () => {
    const { host, main, handlers, session, enabled } = await loadedHost();
    handlers.set('tabs.query', async () => []);
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.query', {}), 'while enabled').resolves.toEqual([]);
    enabled.set('web', []);
    await host.refresh();
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.query', {}), 'after it was switched off').rejects.toThrow(BINDING_REFUSAL);
    const before = host.refusals;
    for (const listener of main.listeners.get('crx-add-listener') ?? []) listener(extensionFrame(ID, session), ID, 'tabs.onUpdated');
    expect(host.refusals, 'its listener is refused too').toBe(before + 1);
  });
});

describe('commands while the checks at start run', () => {
  it('loads nothing for a change of the settings until the checks are done', async () => {
    const { host, enabled, holdReady } = setup();
    const session = new FakeSession();
    await host.prepare('web', session);
    const release = holdReady();
    enabled.set('web', [entry(ID)]);
    const refreshed = host.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.log, 'nothing loaded while the checks run').toEqual([]);
    release();
    await refreshed;
    expect(host.loaded('web'), 'loaded after the checks').toEqual([ID]);
  });
});

describe('partitions, icons and the app window', () => {
  it('resolves a partition to a session only for a service with a loaded extension, and creates none', async () => {
    const { host, enabled, resolve } = setup();
    enabled.set('web', [entry(ID)]);
    const web = new FakeSession('persist:web');
    await host.prepare('web', web);
    await host.prepare('slack', new FakeSession('persist:slack'));
    expect(resolve('persist:web'), 'web has an extension').toBe(web);
    for (const partition of ['persist:slack', 'persist:new-folder', 'web', '']) {
      const answer = resolve(partition);
      expect(answer === web || answer instanceof FakeSession, `${partition || 'empty'} gets no session`).toBe(false);
    }
  });

  it('serves the action icons in the app window\'s session', () => {
    const { iconSessions } = setup();
    expect(iconSessions, 'crx: answered in the app window').toEqual([{ name: 'app window session' }]);
  });

  it('loads no further entry when dispose comes while an entry loads, and refuses the extension\'s calls after dispose', async () => {
    const { host, enabled, main, handlers } = setup();
    enabled.set('web', [entry(ID), entry(OTHER)]);
    const session = new FakeSession('persist:web');
    const load = session.extensions.loadExtension;
    session.extensions.loadExtension = async (path, options) => {
      host.dispose();
      return load(path, options);
    };
    await host.prepare('web', session);
    expect(session.log.filter((line) => line.startsWith('load')), 'only the entry that was loading').toHaveLength(1);
    const created: unknown[] = [];
    handlers.set('tabs.create', async (_event, _id, details) => void created.push(details));
    await expect(main.invoke('crx-msg', extensionFrame(ID, session), ID, 'tabs.create', { url: 'https://vault.example/' }), 'a call after dispose').rejects.toThrow(BINDING_REFUSAL);
    expect(created, 'the library never saw it').toEqual([]);
  });

  it('loads nothing after dispose, also for a step that waited for the checks, and disposes once', async () => {
    const { host, enabled, holdReady, appWindow, instances } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession('persist:web');
    const release = holdReady();
    const prepared = host.prepare('web', session);
    host.dispose();
    host.dispose();
    expect(appWindow.stopped, 'disposed once').toBe(1);
    release();
    await prepared;
    await host.refresh();
    await host.prepare('slack', new FakeSession('persist:slack'));
    expect(session.log.filter((line) => line.startsWith('load')), 'nothing loaded').toEqual([]);
    expect(instances, 'no library instance made').toHaveLength(0);
  });

  it('closes the extension windows, the popups and the hidden window when the app window closes, and at dispose', async () => {
    const { host, enabled, instances, windows, appWindow, main, handlers } = setup();
    enabled.set('web', [entry(ID)]);
    const session = new FakeSession();
    await host.prepare('web', session);
    handlers.set('windows.create', async (_event, _id, details) => instances[0]!.options.createWindow(details as { url: string }));
    await main.invoke('crx-msg', extensionFrame(ID, session), ID, 'windows.create', { url: `chrome-extension://${ID}/popup.html` });
    expect(windows, 'one extension window').toHaveLength(1);
    let destroyed = 0;
    instances[0]!.emit('browser-action-popup-created', { extensionId: ID, browserWindow: undefined, show: () => undefined, destroy: () => void (destroyed += 1) });
    expect(appWindow.gone, 'the host watches the app window').toHaveLength(1);
    appWindow.gone[0]!();
    expect(destroyed, 'the popup closed').toBe(1);
    expect(appWindow.parkingClosed, 'the hidden window closed').toBe(1);
    expect(windows.every((window) => (window as unknown as { closed: boolean }).closed), 'every extension window closed').toBe(true);
    host.dispose();
    expect(appWindow.stopped, 'dispose stops watching').toBe(1);
    expect(appWindow.parkingClosed, 'and closes the hidden window').toBe(2);
  });
});
