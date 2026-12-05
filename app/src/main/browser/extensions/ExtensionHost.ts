import { AsyncLocalStorage } from 'node:async_hooks';
import { decideExtensionFrame } from '../../../core/browser/extensions/frameRule';
import type { BrowserExtensionEvent, ExtensionId, HostPattern, PermissionSummary } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';
import { partitionName } from '../../../core/profile/partition';
import { decideCall, filterCookieEvents, type CallTab } from './callRules';
import { adoptPopup, ExtensionWindows, type PopupLike, type WindowLike } from './extensionPages';
import { countExtensionFrames, type ExtensionRequestFacts, type ExtensionSessionHooks } from './hooks';
import type { LibraryInstance, LoadedLibrary } from './library';
import { BlockedHostLog, decideExtensionRequest } from './requestDecision';
import { SenderBinding, type FrameEventLike, type IpcLike, type WorkerLike } from './senderBinding';
import { STUBS } from './stubs';
import { TabBridge, type BridgeCaller, type TabContents } from './tabBridge';

/** An extension that a service's session loads: an approved copy, enabled for the service in the settings. */
export interface EnabledExtensionEntry {
  readonly id: ExtensionId;
  /** The absolute folder of the approved copy. */
  readonly dir: string;
  readonly webAccessible: PermissionSummary['webAccessible'];
  readonly allowHosts: readonly HostPattern[];
  readonly pageHosts: readonly HostPattern[];
  /** The manifest's `permissions` of the approved copy. */
  readonly permissions: readonly string[];
  /** The manifest's `host_permissions` of the approved copy. */
  readonly hostPermissions: readonly string[];
}

/** The parts of an Electron `Session` the host uses. */
export interface HostSession {
  readonly extensions: {
    loadExtension(path: string, options: { allowFileAccess: boolean }): Promise<{ readonly id: string }>;
    removeExtension(id: string): void;
  };
  registerPreloadScript(script: { readonly id: string; readonly type: 'frame' | 'service-worker'; readonly filePath: string }): string;
  unregisterPreloadScript(id: string): void;
  readonly serviceWorkers: {
    on(event: 'running-status-changed', listener: (details: { readonly runningStatus: string; readonly versionId: number }) => void): unknown;
    getWorkerFromVersionID(versionId: number): WorkerLike | undefined;
  };
}

export interface HostDeps {
  readonly library: LoadedLibrary;
  readonly ipcMain: IpcLike;
  /** A hidden run never shows an extension window or a popup. */
  readonly hidden: boolean;
  /** The extensions the session of the service loads now. */
  enabledFor(service: ServiceId): readonly EnabledExtensionEntry[];
  /** Settles when the checks at start are done, so no copy loads before its tree hash was compared with its record. */
  ready(): Promise<void>;
  /** The preload file of each stub of `STUBS`, by id. */
  stubPreloads(): ReadonlyMap<string, string>;
  recordBlocked(extensionId: ExtensionId, service: ServiceId, host: string): void;
  emit(event: BrowserExtensionEvent): void;
  /** The window tabs are registered with: the app's main window, else a hidden window of the host. */
  tabWindow(): object;
  /** Closes the hidden window of `tabWindow`, if there is one. */
  closeParking(): void;
  /** Calls `gone` each time the app's main window has closed; returns the function that stops it. */
  watchAppWindow(gone: () => void): () => void;
  /** The session of the app window, whose toolbar shows the actions' icons through `crx:` addresses. */
  readonly appSession: object | undefined;
  isAppWindowMainFrame(event: FrameEventLike): boolean;
  adopt(contents: object): void;
  createWindow(options: Record<string, unknown>): WindowLike;
  /** An http or https address the address policy lets the user open, in its normal form. */
  userAddress(url: string): string | undefined;
  serviceForUrl(url: string): ServiceId;
  folderOf(leafId: string): string | undefined;
  openTab(input: { readonly folderId: string; readonly url: string }): Promise<{ readonly leafId: string }>;
  revealLeaf(leafId: string): void;
  removeLeaf(leafId: string): void;
  now(): number;
}

/** The library's preloads, registered by its constructor under these ids. */
const LIBRARY_PRELOADS = [
  { id: 'crx-mv2-preload', type: 'frame' },
  { id: 'crx-mv3-preload', type: 'service-worker' },
] as const;
const PRELOAD_TYPES = ['frame', 'service-worker'] as const;

/** What the library's partition resolver answers for a partition without a loaded extension: no library instance has it. */
const NO_SESSION: object = Object.freeze({});

interface SessionState {
  readonly service: ServiceId;
  readonly session: HostSession;
  instance?: LibraryInstance;
  /** The library's preloads and the stubs are registered on the session. */
  preloads: boolean;
  /** Loaded extensions by id, with the folder each was loaded from. */
  readonly loaded: Map<ExtensionId, EnabledExtensionEntry>;
  /** The load and unload steps of the session, one after another. */
  work: Promise<void>;
}

/**
 * `ExtensionSessionHooks` with electron-chrome-extensions (record 0049 sections 4.6 to 4.11). One library instance per session
 * that has an enabled extension, created at the first `prepare` of the service or when an extension is switched on for it;
 * sessions without one get no instance, no preload and no library IPC. The instance stays until the app quits: when the last
 * extension of a session goes, its extensions are removed and the preloads unregistered, and they are registered again when one
 * is switched on. Every entry point of the library is bound to its sender before any extension loads.
 */
export class ExtensionHost implements ExtensionSessionHooks {
  private readonly states = new Map<ServiceId, SessionState>();
  private readonly binding: SenderBinding;
  private readonly bridge: TabBridge;
  private readonly windows: ExtensionWindows;
  private readonly blockedLog: BlockedHostLog;
  private readonly calls = new AsyncLocalStorage<BridgeCaller>();
  private readonly popups = new Set<PopupLike>();
  private disposed = false;
  private readonly stopWatching: () => void;

  constructor(private readonly deps: HostDeps) {
    this.binding = new SenderBinding({
      enabledIn: (session, extensionId) => this.stateOfSession(session)?.loaded.has(extensionId) === true,
      remotePartitionAllowed: (partition) => [...this.states.values()].some((state) => partitionName(state.service) === partition && state.loaded.size > 0),
      isAppWindowMainFrame: (event) => deps.isAppWindowMainFrame(event),
      closed: () => this.disposed,
      beforeActivate: (details) => {
        if (typeof details['tabId'] === 'number') this.bridge.selectById(details['tabId']);
      },
    });
    this.windows = new ExtensionWindows({ hidden: deps.hidden, createWindow: deps.createWindow, adopt: deps.adopt });
    this.bridge = new TabBridge({
      window: deps.tabWindow,
      caller: () => this.calls.getStore(),
      hostsOf: (extensionId) => {
        const entry = this.entry(extensionId);
        return entry === undefined ? [] : [...entry.allowHosts, ...entry.pageHosts];
      },
      userAddress: deps.userAddress,
      serviceForUrl: deps.serviceForUrl,
      folderOf: deps.folderOf,
      openTab: deps.openTab,
      openExtensionWindow: async (service, extensionId, url) => {
        const state = this.states.get(service);
        if (state?.instance === undefined) throw new Error('the session has no extensions');
        return this.windows.open({ session: state.session, library: state.instance, extensionId, url });
      },
      revealLeaf: deps.revealLeaf,
      removeLeaf: deps.removeLeaf,
      now: deps.now,
    });
    this.blockedLog = new BlockedHostLog({
      record: deps.recordBlocked,
      announce: (extensionId, service, host) => deps.emit({ type: 'browser.extension_host_blocked', extensionId, service, host }),
      now: deps.now,
    });
    // The remote channel and the `crx:` icons resolve partitions through this one point; it never creates a session.
    deps.library.setSessionPartitionResolver((partition) => this.sessionForPartition(partition));
    if (deps.appSession !== undefined) deps.library.ElectronChromeExtensions.handleCRXProtocol(deps.appSession);
    this.stopWatching = deps.watchAppWindow(() => this.closeWindows());
  }

  /** The session of `persist:<service>` when it has a loaded extension; for any other partition an object that is no session. */
  sessionForPartition(partition: string): object {
    for (const state of this.states.values()) if (partitionName(state.service) === partition && state.loaded.size > 0) return state.session;
    return NO_SESSION;
  }

  /** Calls of the library refused by the sender binding since start. */
  get refusals(): number {
    return this.binding.refusals;
  }

  /** The extensions loaded in the service's session now. */
  loaded(service: ServiceId): ExtensionId[] {
    return [...(this.states.get(service)?.loaded.keys() ?? [])];
  }

  /** The contents of the service's tabs, for a reload after a change. */
  tabsOf(service: ServiceId): TabContents[] {
    return this.bridge.contentsOf(service);
  }

  private stateOfSession(session: object): SessionState | undefined {
    for (const state of this.states.values()) if (state.session === session) return state;
    return undefined;
  }

  private entry(extensionId: ExtensionId): EnabledExtensionEntry | undefined {
    for (const state of this.states.values()) {
      const entry = state.loaded.get(extensionId);
      if (entry !== undefined) return entry;
    }
    return undefined;
  }

  async prepare(service: ServiceId, session: object): Promise<void> {
    let state = this.states.get(service);
    if (state === undefined) {
      state = { service, session: session as HostSession, preloads: false, loaded: new Map(), work: Promise.resolve() };
      this.states.set(service, state);
    }
    await this.sync(state);
  }

  /** Loads and unloads the extensions of every prepared session after a change of the settings or the approved versions. */
  async refresh(): Promise<void> {
    await Promise.all([...this.states.values()].map((state) => this.sync(state)));
  }

  /** Each step waits for the checks at start, so a command during the checks loads no copy that was not compared yet. */
  private sync(state: SessionState): Promise<void> {
    const step = state.work.then(async () => {
      await this.deps.ready().catch(() => undefined);
      await this.apply(state);
    });
    state.work = step.catch(() => undefined);
    return step;
  }

  private async apply(state: SessionState): Promise<void> {
    // A step that waited for a check past dispose changes nothing.
    if (this.disposed) return;
    const wanted = this.deps.enabledFor(state.service);
    const changed = new Set<ExtensionId>();
    for (const [id, loaded] of [...state.loaded]) {
      const next = wanted.find((entry) => entry.id === id);
      if (next !== undefined && next.dir === loaded.dir) {
        state.loaded.set(id, next);
        continue;
      }
      state.loaded.delete(id);
      changed.add(id);
      try {
        state.session.extensions.removeExtension(id);
      } catch {
        // Already gone.
      }
    }
    if (wanted.length === 0) {
      if (state.preloads) this.unregisterPreloads(state);
    } else {
      if (state.instance === undefined) this.createInstance(state);
      else if (!state.preloads) this.registerPreloads(state, 'all');
      for (const entry of wanted) {
        // Dispose can come while an earlier entry loads.
        if (this.disposed) break;
        if (state.loaded.has(entry.id)) continue;
        if (await this.load(state, entry)) changed.add(entry.id);
      }
    }
    for (const extensionId of changed) this.deps.emit({ type: 'browser.extensions_changed', extensionId });
  }

  private async load(state: SessionState, entry: EnabledExtensionEntry): Promise<boolean> {
    try {
      const extension = await state.session.extensions.loadExtension(entry.dir, { allowFileAccess: false });
      if (extension.id !== entry.id) {
        // Electron derived another id from the copy than the one its record has: it does not run.
        state.session.extensions.removeExtension(extension.id);
        return false;
      }
      state.loaded.set(entry.id, entry);
      return true;
    } catch (error) {
      console.error(`could not load extension ${entry.id} in ${state.service}:`, error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private registerPreloads(state: SessionState, which: 'before' | 'after' | 'all'): void {
    const paths = this.deps.stubPreloads();
    const stubs = (order: 'before' | 'after'): void => {
      for (const stub of STUBS.filter((candidate) => candidate.order === order)) {
        const filePath = paths.get(stub.id);
        if (filePath === undefined) continue;
        for (const type of PRELOAD_TYPES) state.session.registerPreloadScript({ id: `${stub.id}-${type}`, type, filePath });
      }
    };
    if (which !== 'after') stubs('before');
    if (which === 'all') for (const preload of LIBRARY_PRELOADS) state.session.registerPreloadScript({ ...preload, filePath: this.deps.library.preloadPath });
    if (which !== 'before') stubs('after');
    state.preloads = true;
  }

  private unregisterPreloads(state: SessionState): void {
    const ids = [...LIBRARY_PRELOADS.map((preload) => preload.id), ...STUBS.flatMap((stub) => PRELOAD_TYPES.map((type) => `${stub.id}-${type}`))];
    for (const id of ids) {
      try {
        state.session.unregisterPreloadScript(id);
      } catch {
        // Not registered.
      }
    }
    state.preloads = false;
  }

  /** The library's constructor registers its preloads and its IPC; the host binds every entry point before an extension loads. */
  private createInstance(state: SessionState): void {
    const { service, session } = state;
    this.registerPreloads(state, 'before');
    const impl = this.bridge.impl(service);
    const instance = new this.deps.library.ElectronChromeExtensions({
      session,
      createTab: (details) => impl.createTab(details) as Promise<[object, object]>,
      selectTab: (tab, window) => impl.selectTab(tab as TabContents, window),
      // A tab of an extension window reaches here only through `tabs.remove` of its own extension (the call rules) or when it is destroyed.
      removeTab: (tab, window) => {
        if (!this.windows.closeShowing(tab)) impl.removeTab(tab as TabContents, window);
      },
      createWindow: (details) => this.createWindow(state, details),
      removeWindow: (window) => this.windows.remove(window),
      requestPermissions: impl.requestPermissions,
    });
    state.instance = instance;
    const { router } = instance.ctx;
    this.binding.bindDelegate(router.delegate, this.deps.ipcMain);
    this.binding.bindRouter(
      router,
      (extensionId, call) => (extensionId === undefined ? call() : this.calls.run({ extensionId, service }, call)),
      (extensionId, handlerName, args) => decideCall(extensionId, handlerName, args, this.callDeps(state, instance)),
    );
    filterCookieEvents(router, { loaded: () => [...state.loaded.keys()], extension: (id) => state.loaded.get(id) });
    session.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
      if (runningStatus !== 'starting') return;
      const worker = session.serviceWorkers.getWorkerFromVersionID(versionId);
      if (worker !== undefined) this.binding.bindWorker(worker, router.delegate);
    });
    instance.on('browser-action-popup-created', (popup) => {
      this.popups.add(popup);
      adoptPopup(popup, {
        service,
        hidden: this.deps.hidden,
        adopt: this.deps.adopt,
        closed: (closedService, extensionId) => {
          this.popups.delete(popup);
          this.deps.emit({ type: 'browser.extension_popup_closed', service: closedService, extensionId });
        },
      });
    });
    this.registerPreloads(state, 'after');
    this.bridge.attach(service, {
      addTab: (tab, window) => instance.addTab(tab, window),
      removeTab: (tab) => instance.removeTab(tab),
      selectTab: (tab) => instance.selectTab(tab),
    });
  }

  private callDeps(state: SessionState, instance: LibraryInstance): Parameters<typeof decideCall>[3] {
    const tabOf = (contents: object | undefined): CallTab | undefined => {
      if (contents === undefined) return undefined;
      const tab = contents as TabContents & { getURL?(): string };
      const createdBy = this.bridge.creatorOf(tab);
      const windowOwner = this.windows.ownerOfContents(tab);
      return {
        leaf: this.bridge.leafOf(tab) !== undefined,
        url: tab.getURL?.() ?? '',
        ...(createdBy === undefined ? {} : { createdBy }),
        ...(windowOwner === undefined ? {} : { windowOwner }),
      };
    };
    return {
      service: state.service,
      extension: (id) => state.loaded.get(id),
      tab: (id) => tabOf(typeof id === 'number' && id !== 0 ? instance.ctx.store.getTabById(id) : instance.ctx.store.getActiveTabOfCurrentWindow()),
      ownsWindow: (extensionId, windowId) => this.windows.ownsId(extensionId, windowId),
      userAddress: this.deps.userAddress,
      serviceForUrl: this.deps.serviceForUrl,
    };
  }

  /** `chrome.windows.create`: the calling extension's own pages only. */
  private async createWindow(state: SessionState, details: { readonly url?: string | string[]; readonly width?: number; readonly height?: number }): Promise<object> {
    const caller = this.calls.getStore();
    if (caller === undefined || caller.service !== state.service || state.instance === undefined) throw new Error('no extension of this session asked for the window');
    const urls = Array.isArray(details.url) ? details.url : details.url === undefined ? [] : [details.url];
    const url = urls[0];
    if (url === undefined || urls.some((candidate) => typeof candidate !== 'string' || !candidate.startsWith(`chrome-extension://${caller.extensionId}/`))) {
      throw new Error('an extension window shows only the extension\'s own pages');
    }
    const opened = await this.windows.open({
      session: state.session,
      library: state.instance,
      extensionId: caller.extensionId,
      url,
      ...(details.width === undefined ? {} : { width: details.width }),
      ...(details.height === undefined ? {} : { height: details.height }),
    });
    return opened.window;
  }

  tabCreated(service: ServiceId, leafId: string, contents: object): void {
    this.bridge.tabCreated(service, leafId, contents as TabContents);
  }

  tabFocused(contents: object): void {
    this.bridge.tabFocused(contents as TabContents);
  }

  tabDestroyed(contents: object): void {
    this.bridge.tabDestroyed(contents as TabContents);
  }

  extensionFrame(service: ServiceId, url: string, redirect: boolean): boolean {
    const enabled = [...(this.states.get(service)?.loaded.values() ?? [])];
    return decideExtensionFrame({ url, step: redirect ? 'redirect' : 'navigate', enabled }).allow;
  }

  request(service: ServiceId, facts: ExtensionRequestFacts): 'allow' | 'block' | 'not_extension' {
    const state = this.states.get(service);
    // A session that never had the library has no extension to attribute; one that had it keeps blocking an unloaded extension.
    if (state?.instance === undefined) return 'not_extension';
    const verdict = decideExtensionRequest(facts, [...state.loaded.values()]);
    if (verdict.kind !== 'block') return verdict.kind;
    if (verdict.host !== undefined) this.blockedLog.blocked(verdict.extensionId, service, verdict.host);
    return 'block';
  }

  extensionFrames(contents: object): number {
    return countExtensionFrames(contents as Parameters<typeof countExtensionFrames>[0]);
  }

  /** Extension windows, popups and the hidden window of the tabs close, so none keeps the app running without its window. */
  private closeWindows(): void {
    this.windows.dispose();
    for (const popup of [...this.popups]) popup.destroy();
    this.popups.clear();
    this.deps.closeParking();
  }

  /** The windows close and the host stops watching the app window; the instances stay until the app quits. Later steps load nothing. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopWatching();
    this.closeWindows();
  }
}
