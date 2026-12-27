import { BaseWindow, BrowserWindow, session as electronSession, shell, WebContentsView, type Input, type InputEvent, type OnBeforeRequestListenerDetails, type Session } from 'electron';
import { PageSession } from '../../core/browser/PageSession';
import type { HistoryAction, TabEvent, TabInfo } from '../../core/browser/runtime';
import type { BrowserTabState, ServiceId } from '../../core/browser/types';
import { partitionName } from '../../core/profile/partition';
import type { Bounds } from '../../core/surfaces/types';
import { debuggerTransport } from './cdpTransport';
import { NO_EXTENSIONS, type ExtensionRequestFacts, type ExtensionSessionHooks } from './extensions/hooks';
import { attachGuards, setupPartition } from './guards';
import type { BrowserViews, ViewStill } from './views';
import { isAbortedLoad, isAgentDownload, nativeBounds, PARKED_BOUNDS, pickEvictionVictim } from './viewPlacement';

const MAX_LIVE = 8;
const IDLE_DETACH_MS = 5 * 60_000;
const LOAD_TIMEOUT_MS = 30_000;
/** How long a service's views wait for the extension host to prepare the session before they go on without extensions. */
export const PREPARE_TIMEOUT_MS = 10_000;
/** How long the tab that `focus` named gets the keyboard when a slot shows its view: a change of the layout makes a new slot. */
export const KEYBOARD_KEPT_MS = 2000;
const CAPTURE_RETRY_MS = 100;
const CAPTURE_CALL_CAP_MS = 2000;
const CAPTURE_CALL_FLOOR_MS = 500;

/** The image of the contents, or undefined when no frame arrives within `ms`. A late result is dropped. */
async function capturePageWithin(contents: WebContentsView['webContents'], ms: number): Promise<Awaited<ReturnType<WebContentsView['webContents']['capturePage']>> | undefined> {
  const capture = contents.capturePage();
  capture.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(ms, 0));
  });
  try {
    return await Promise.race([capture, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A press of a mouse button or of a key; the repeats of a key that is held are none. */
function isPress(input: InputEvent): boolean {
  if (input.type === 'mouseDown') return true;
  return (input.type === 'rawKeyDown' || input.type === 'keyDown') && input.modifiers?.includes('isautorepeat') !== true;
}

/** False when another window of the app or another app is the active one. A window that is not shown never has the focus and takes it from no one. */
function isUserIn(window: BrowserWindow): boolean {
  return window.isFocused() || !window.isVisible();
}

/** The origin of the requesting frame, or undefined when the frame is gone. */
function frameOriginOf(frame: { readonly origin: string } | null | undefined): string | undefined {
  try {
    return frame?.origin;
  } catch {
    return undefined;
  }
}

/** The address of the requesting contents, or undefined when there are none or they are gone. */
function contentsUrlOf(contents: { isDestroyed(): boolean; getURL(): string } | undefined): string | undefined {
  try {
    return contents === undefined || contents.isDestroyed() ? undefined : contents.getURL();
  } catch {
    return undefined;
  }
}

/** `{ [key]: value }`, or nothing when the value is absent, because optional fact fields cannot hold `undefined`. */
function optionalFact<K extends 'frameOrigin' | 'contentsUrl'>(key: K, value: string | undefined): { [P in K]?: string } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: string });
}

/** The preparation of one service's session: `settled` once the host is done, failed or out of time. */
interface Preparation {
  promise: Promise<void>;
  settled: boolean;
}

interface Entry {
  readonly leafId: string;
  readonly service: ServiceId;
  readonly view: WebContentsView;
  readonly transport: ReturnType<typeof debuggerTransport>;
  /** Settles when the first load is under way: the service's extensions are prepared and the tab is announced. */
  ready: Promise<void>;
  /** `start` ran: the host was told about the tab and the first address or the stored history was handed to the contents. */
  started: boolean;
  /** The host was told about the tab (`tabCreated`) and is told when it goes. */
  announced: boolean;
  /** The zoom the user set through `zoom`; it wins over the zoom of the stored state when the view starts later. */
  zoom?: number;
  page?: PageSession | undefined;
  /** The attach in progress; callers that arrive meanwhile wait for it. */
  attaching?: Promise<void> | undefined;
  stopEvents?: (() => void) | undefined;
  bounds?: Bounds;
  placed: boolean;
  suspended: boolean;
  crashed: boolean;
  live: boolean;
  lastUsed: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastActed: number;
}

export interface ElectronViewsOptions {
  /** Show the window's views; hidden test runs still place views, they just never show the window. */
  readonly mainWindow: () => BrowserWindow | undefined;
  /** The profile's data directory; a partition that stores its data elsewhere is refused. */
  readonly dataDir?: string;
}

/**
 * `WebContentsView` per recorded leaf (0026 section 1). A view that no surface host shows sits in a hidden
 * `BaseWindow`, because `setVisible(false)` stops frames and `Page.captureScreenshot` then never answers
 * (probe, 2026-11-17). Partitions are `persist:<service>` under the profile's data directory.
 */
export class ElectronViews implements BrowserViews {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(event: TabEvent) => void>();
  private readonly sessions = new Map<ServiceId, Session>();
  private parking: BaseWindow | undefined;
  private actingProbe: (leafId: string) => boolean = () => false;
  private stateOf: (leafId: string) => BrowserTabState | undefined = () => undefined;
  private readonly owned = new WeakSet<object>();
  private requestPolicy: (leafId: string, url: string) => boolean = () => true;
  private hooks: ExtensionSessionHooks = NO_EXTENSIONS;
  /** Per service: the extension host's preparation of the session. */
  private readonly prepared = new Map<ServiceId, Preparation>();
  /** True between `suspend` and `resume`: a view placed meanwhile stays hidden until `resume`. */
  private allSuspended = false;
  /** The tab that `focus` named, and until when it gets the keyboard. A view loses the keyboard when it moves to another window. */
  private keyboardFor: { readonly leafId: string; readonly until: number } | undefined;
  private watchedWindow: BrowserWindow | undefined;

  constructor(private readonly options: ElectronViewsOptions) {}

  setStateSource(source: (leafId: string) => BrowserTabState | undefined): void {
    this.stateOf = source;
  }

  setExtensionHooks(hooks: ExtensionSessionHooks): void {
    this.hooks = hooks;
  }

  /** True for the webContents this module built, including allowed sign-in pop-ups. The deny-all backstop skips them. */
  owns(contents: object): boolean {
    return this.owned.has(contents);
  }

  adopt(contents: object): void {
    this.owned.add(contents);
  }

  onEvent(listener: (event: TabEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: TabEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  setActingProbe(probe: (leafId: string) => boolean): void {
    this.actingProbe = probe;
  }

  setRequestPolicy(policy: (leafId: string, url: string) => boolean): void {
    this.requestPolicy = policy;
  }

  private parkingWindow(): BaseWindow {
    this.parking ??= new BaseWindow({ show: false, width: 1280, height: 800, skipTaskbar: true });
    return this.parking;
  }

  private sessionFor(service: ServiceId): Session {
    let existing = this.sessions.get(service);
    if (existing) return existing;
    existing = electronSession.fromPartition(partitionName(service));
    setupPartition(existing, this.options.dataDir);
    existing.on('will-download', (event, _item, contents) => {
      const entry = [...this.entries.values()].find((candidate) => candidate.view.webContents === contents);
      if (entry && isAgentDownload({ acting: this.actingProbe(entry.leafId), lastActed: entry.lastActed, now: Date.now() })) {
        event.preventDefault();
        this.emit({ type: 'download_blocked', leafId: entry.leafId });
      }
    });
    existing.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
      const entry = [...this.entries.values()].find((candidate) => candidate.view.webContents.id === details.webContentsId);
      const verdict = this.extensionVerdict(service, details, entry !== undefined);
      if (verdict !== 'not_extension') callback({ cancel: verdict === 'block' });
      else callback({ cancel: entry !== undefined && !this.requestPolicy(entry.leafId, details.url) });
    });
    this.sessions.set(service, existing);
    this.prepared.set(service, this.prepare(service, existing));
    return existing;
  }

  /** What the extension host says about a request; without a host the request is not an extension's and nothing of it is read. */
  private extensionVerdict(service: ServiceId, details: OnBeforeRequestListenerDetails, fromTab: boolean): ReturnType<ExtensionSessionHooks['request']> {
    if (this.hooks === NO_EXTENSIONS) return 'not_extension';
    try {
      const facts: ExtensionRequestFacts = {
        url: details.url,
        fromTab,
        ...(details.initiatorOrigin === undefined ? {} : { initiatorOrigin: details.initiatorOrigin }),
        ...optionalFact('frameOrigin', frameOriginOf(details.frame)),
        ...optionalFact('contentsUrl', contentsUrlOf(details.webContents)),
      };
      return this.hooks.request(service, facts);
    } catch {
      // A host that cannot decide must not let a request through.
      return 'block';
    }
  }

  /**
   * A host that fails to prepare, or that is not done within `PREPARE_TIMEOUT_MS`, leaves the service without extensions; its
   * pages still load. Without a host there is nothing to wait for, so the views of the service start at once.
   */
  private prepare(service: ServiceId, session: Session): Preparation {
    const preparation: Preparation = { promise: Promise.resolve(), settled: this.hooks === NO_EXTENSIONS };
    if (preparation.settled) return preparation;
    const hooks = this.hooks;
    let timer: NodeJS.Timeout | undefined;
    const outOfTime = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PREPARE_TIMEOUT_MS);
      timer.unref?.();
    });
    const prepared = (async (): Promise<void> => {
      try {
        await hooks.prepare(service, session);
      } catch {
        // The service goes on without extensions.
      }
    })();
    preparation.promise = Promise.race([prepared, outOfTime]).finally(() => {
      clearTimeout(timer);
      preparation.settled = true;
    });
    return preparation;
  }

  ensure(leafId: string, state: BrowserTabState): void {
    if (this.entries.has(leafId)) return;
    this.evictIfNeeded();
    const service = state.service;
    const view = new WebContentsView({
      webPreferences: {
        session: this.sessionFor(service),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
      },
    });
    const entry: Entry = { leafId, service, view, transport: debuggerTransport(view.webContents.debugger), ready: Promise.resolve(), started: false, announced: false, placed: false, suspended: false, crashed: false, live: false, lastUsed: Date.now(), lastActed: 0 };
    this.entries.set(leafId, entry);
    const contents = view.webContents;
    this.owned.add(contents);
    attachGuards(contents, service, {
      openTab: (url) => this.emit({ type: 'open_tab', leafId, url }),
      extensionFrame: (url, redirect) => this.hooks.extensionFrame(service, url, redirect),
    });
    contents.on('did-create-window', (popup) => {
      this.owned.add(popup.webContents);
      attachGuards(popup.webContents, service, { openTab: (url) => this.emit({ type: 'open_tab', leafId, url }) });
      popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.once('destroyed', () => popup.destroy());
    });
    contents.on('did-navigate', () => this.navigated(entry));
    contents.on('did-navigate-in-page', () => this.navigated(entry));
    contents.on('page-title-updated', (_event, title) => this.emit({ type: 'title', leafId, title }));
    contents.on('render-process-gone', () => {
      entry.crashed = true;
      this.emit({ type: 'crashed', leafId });
    });
    contents.on('focus', () => {
      this.keyboardMoved(leafId);
      if (entry.announced) this.inHost(() => this.hooks.tabFocused(contents));
      this.emit({ type: 'focus', leafId, focused: true });
    });
    contents.on('blur', () => this.emit({ type: 'focus', leafId, focused: false }));
    contents.on('before-input-event', (event, input) => this.appShortcut(leafId, event, input));
    contents.on('context-menu', () => undefined);
    this.parkingWindow().contentView.addChildView(view);
    view.setBounds(PARKED_BOUNDS);
    const preparation = this.prepared.get(service);
    if (preparation === undefined || preparation.settled) this.start(entry, state);
    else entry.ready = preparation.promise.then(() => this.start(entry, state)).catch(() => undefined);
  }

  /**
   * Cmd+T belongs to the app, not to the page. The page never sees it. The app window's web contents take the keyboard before the
   * module hears of it, so the field the app focuses next receives the keys; the module then opens the quick command bar.
   */
  private appShortcut(leafId: string, event: { preventDefault(): void }, input: Input): void {
    if (input.type !== 'keyDown' || input.isAutoRepeat || !input.meta || input.control || input.alt || input.shift) return;
    if (input.key.toLowerCase() === 'r') { event.preventDefault(); this.history(leafId, 'reload'); return; }
    if (input.key !== 't' && input.key !== 'T') return;
    event.preventDefault();
    this.focusWindowContents();
    this.emit({ type: 'shortcut', leafId, shortcut: 'quickbar' });
  }

  private focusWindowContents(): void {
    try {
      this.options.mainWindow()?.webContents.focus();
    } catch {
      // The window is closing.
    }
  }

  /** Runs a call into the extension host; a failure there never stops the page. */
  private inHost(call: () => void): void {
    try {
      call();
    } catch {
      // The host reports its own failures.
    }
  }

  /** The session is prepared: the host learns of the tab, then the first address or the stored history loads. */
  private start(entry: Entry, state: BrowserTabState): void {
    const contents = entry.view.webContents;
    if (!this.isCurrent(entry)) return;
    entry.started = true;
    entry.announced = true;
    this.inHost(() => this.hooks.tabCreated(entry.service, entry.leafId, contents));
    const history = state.history;
    if (history && history.entries.length > 0) {
      void contents.navigationHistory.restore({ index: history.index, entries: history.entries.map((e) => ({ url: e.url, title: e.title })) }).catch(() => void contents.loadURL(state.url).catch(() => undefined));
    } else if (state.url !== 'about:blank') {
      void contents.loadURL(state.url).catch(() => undefined);
    }
    contents.setZoomFactor(entry.zoom ?? state.zoom);
  }

  /** The entry is the one recorded for its leaf and its contents are alive. */
  private isCurrent(entry: Entry): boolean {
    return this.entries.get(entry.leafId) === entry && !entry.view.webContents.isDestroyed();
  }

  private navigated(entry: Entry): void {
    const contents = entry.view.webContents;
    const entries = contents.navigationHistory.getAllEntries().map((e) => ({ url: e.url, title: e.title }));
    this.emit({ type: 'navigated', leafId: entry.leafId, url: contents.getURL(), title: contents.getTitle(), history: { entries, index: contents.navigationHistory.getActiveIndex() } });
  }

  private evictIfNeeded(): void {
    const victim = pickEvictionVictim([...this.entries.values()], MAX_LIVE);
    if (victim !== undefined) this.destroy(victim);
  }

  info(leafId: string): TabInfo | undefined {
    const entry = this.entries.get(leafId);
    if (!entry || entry.view.webContents.isDestroyed()) return undefined;
    const contents = entry.view.webContents;
    return {
      url: contents.getURL() || 'about:blank',
      title: contents.getTitle(),
      loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      crashed: entry.crashed,
      contentsId: contents.id,
      committed: contents.getURL() !== '',
    };
  }

  extensionFrames(leafId: string): number {
    const entry = this.entries.get(leafId);
    if (!entry || entry.view.webContents.isDestroyed()) return 0;
    return this.hooks.extensionFrames(entry.view.webContents);
  }

  private require(leafId: string): Entry {
    const entry = this.entries.get(leafId);
    if (entry) {
      entry.lastUsed = Date.now();
      return entry;
    }
    const state = this.stateOf(leafId);
    if (!state) throw new Error(`no browser tab ${leafId}`);
    this.ensure(leafId, state);
    const created = this.entries.get(leafId);
    if (!created) throw new Error(`could not create the view of ${leafId}`);
    return created;
  }

  async page(leafId: string): Promise<PageSession> {
    const entry = this.require(leafId);
    entry.lastActed = Date.now();
    if (!entry.page) {
      entry.transport.attach();
      const page = new PageSession({
        transport: entry.transport,
        cookies: async () => (await this.sessionFor(entry.service).cookies.get({})).map((cookie) => ({ value: cookie.value })),
      });
      entry.page = page;
      entry.stopEvents = entry.transport.onEvent((method) => {
        if (method === 'Page.javascriptDialogOpening') this.emit({ type: 'dialog', leafId, open: true });
        if (method === 'Page.javascriptDialogClosed') this.emit({ type: 'dialog', leafId, open: false });
      });
      entry.attaching = page.attach().catch((error: unknown) => {
        this.detach(leafId);
        throw error;
      });
    }
    try {
      await entry.attaching;
    } finally {
      if (entry.page !== undefined) entry.attaching = undefined;
    }
    const page = entry.page;
    if (page === undefined) throw new Error(`the debugger could not attach to ${leafId}`);
    this.armIdle(entry);
    return page;
  }

  private armIdle(entry: Entry): void {
    clearTimeout(entry.idleTimer);
    if (entry.live) return;
    entry.idleTimer = setTimeout(() => this.detach(entry.leafId), IDLE_DETACH_MS);
    entry.idleTimer.unref?.();
  }

  detach(leafId: string): void {
    const entry = this.entries.get(leafId);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    entry.page?.detach();
    entry.page = undefined;
    entry.attaching = undefined;
    entry.stopEvents?.();
    entry.stopEvents = undefined;
    try {
      entry.transport.detach();
    } catch {
      // The debugger detaches itself when the contents are gone.
    }
  }

  setLive(leafId: string, live: boolean): void {
    const entry = this.entries.get(leafId);
    if (!entry) return;
    entry.live = live;
    if (live) void this.page(leafId).catch(() => undefined);
    else this.armIdle(entry);
  }

  async load(leafId: string, url: string, beforeLoad?: () => void): Promise<void> {
    const entry = this.require(leafId);
    if (!entry.started) {
      await entry.ready;
      if (!this.isCurrent(entry)) throw new Error(`no browser tab ${leafId}`);
    }
    beforeLoad?.();
    entry.crashed = false;
    const contents = entry.view.webContents;
    let stop = (): void => undefined;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    contents.on('did-stop-loading', stop);
    let timer: NodeJS.Timeout | undefined;
    const outOfTime = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LOAD_TIMEOUT_MS);
      timer.unref?.();
    });
    const loaded = async (): Promise<void> => {
      try {
        await contents.loadURL(url);
      } catch (error) {
        // A load that fails (certificate, DNS) leaves the error page; the caller reads the state afterwards.
        if (!isAbortedLoad(error)) throw new Error(`could not load ${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
      await stopped;
    };
    try {
      await Promise.race([loaded(), outOfTime]);
    } finally {
      clearTimeout(timer);
      contents.removeListener('did-stop-loading', stop);
    }
  }

  /** A view whose first load has not started yet has no history to step in, and a stop would come before the load: the action waits for the start. */
  history(leafId: string, action: HistoryAction): void {
    const entry = this.require(leafId);
    const run = (): void => {
      const contents = entry.view.webContents;
      if (action === 'back') contents.navigationHistory.goBack();
      else if (action === 'forward') contents.navigationHistory.goForward();
      else if (action === 'reload') contents.reload();
      else contents.stop();
    };
    if (entry.started) run();
    else {
      // A queued action has no caller left to tell when it fails.
      void entry.ready.then(() => (this.isCurrent(entry) ? run() : undefined)).catch(() => undefined);
    }
  }

  place(leafId: string, bounds: Bounds, visible: boolean): void {
    this.watchKeyboard();
    const window = this.options.mainWindow();
    if (!visible || !window) {
      const existing = this.entries.get(leafId);
      if (existing) this.park(existing);
      return;
    }
    const entry = this.require(leafId);
    const factor = window.webContents.getZoomFactor();
    const arrives = !entry.placed;
    if (arrives) {
      window.contentView.addChildView(entry.view);
      entry.placed = true;
    }
    entry.bounds = bounds;
    entry.view.setBounds(nativeBounds(bounds, factor));
    if (this.allSuspended) {
      entry.suspended = true;
      entry.view.setVisible(false);
    } else if (!entry.suspended) entry.view.setVisible(true);
    if (arrives) this.giveKeyboard(entry);
  }

  /**
   * Focuses the view that `focus` named a short time ago. A view in the parking window cannot have the keyboard of the app window,
   * and a hidden one must not take it from the overlay: they get it in `place` and in `resume`. The focus of a view brings its
   * window to the front, so the view gets none while the user is in another window.
   */
  private giveKeyboard(entry: Entry): void {
    const window = this.options.mainWindow();
    const given = this.keyboardFor;
    if (!window || given?.leafId !== entry.leafId || Date.now() >= given.until) return;
    if (entry.placed && !this.allSuspended && isUserIn(window)) entry.view.webContents.focus();
  }

  /** The contents of the window tell of no focus when they have it already, so a press of a key or a mouse button there counts as well. */
  private watchKeyboard(): void {
    const window = this.options.mainWindow();
    if (!window || this.watchedWindow === window) return;
    this.watchedWindow = window;
    window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) this.resume(); });
    window.webContents.on('focus', () => this.keyboardMoved(undefined));
    window.webContents.on('devtools-focused', () => this.keyboardMoved(undefined));
    window.webContents.on('input-event', (_event, input) => {
      if (isPress(input)) this.keyboardMoved(undefined);
    });
  }

  /** The user is in a tab, or in the window's own contents: no other tab takes the keyboard from there. */
  private keyboardMoved(leafId: string | undefined): void {
    if (this.keyboardFor?.leafId !== leafId) this.keyboardFor = undefined;
  }

  private park(entry: Entry): void {
    if (!entry.placed) return;
    entry.placed = false;
    entry.view.setVisible(true);
    this.parkingWindow().contentView.addChildView(entry.view);
    entry.view.setBounds(PARKED_BOUNDS);
  }

  /**
   * PNG data URL of the view once it has a painted frame, or undefined when none arrives within `patienceMs`.
   * Without patience one call is made, cut at the call cap. With patience a call is cut at the time left, but at
   * least the floor, so a slow first frame of a painted view is not dropped. No call starts at or after the
   * deadline, so a capture returns after `patienceMs` plus the floor at most.
   */
  private async captureStill(entry: Entry, patienceMs: number): Promise<string | undefined> {
    const contents = entry.view.webContents;
    const deadline = Date.now() + patienceMs;
    for (;;) {
      try {
        const callMs = patienceMs === 0 ? CAPTURE_CALL_CAP_MS : Math.max(deadline - Date.now(), Math.min(CAPTURE_CALL_CAP_MS, CAPTURE_CALL_FLOOR_MS));
        const image = await capturePageWithin(contents, callMs);
        if (image !== undefined && !image.isEmpty() && image.toBitmap().some((byte) => byte !== 0)) return `data:image/png;base64,${image.toPNG().toString('base64')}`;
      } catch {
        // No display surface yet, or the contents are going away.
      }
      if (contents.isDestroyed() || Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, CAPTURE_RETRY_MS));
      if (Date.now() >= deadline) return undefined;
    }
  }

  async visibleViews(capture: boolean | ((leafId: string) => boolean), patienceMs = 0): Promise<ViewStill[]> {
    const wanted = typeof capture === 'function' ? capture : () => capture;
    const shown = [...this.entries.values()].filter((entry) => entry.placed && entry.bounds !== undefined);
    return Promise.all(
      shown.map(async (entry) => {
        const bounds = entry.bounds as Bounds;
        if (!wanted(entry.leafId)) return { leafId: entry.leafId, bounds };
        const dataUrl = await this.captureStill(entry, patienceMs);
        return dataUrl === undefined ? { leafId: entry.leafId, bounds } : { leafId: entry.leafId, bounds, dataUrl };
      }),
    );
  }

  async suspend(): Promise<ViewStill[]> {
    this.allSuspended = true;
    // A dialog or a menu that hides the views has the keyboard.
    this.keyboardFor = undefined;
    const stills = await this.visibleViews(true);
    for (const still of stills) {
      const entry = this.entries.get(still.leafId);
      if (!entry) continue;
      entry.suspended = true;
      entry.view.setVisible(false);
    }
    return stills;
  }

  resume(): void {
    this.allSuspended = false;
    for (const entry of this.entries.values()) {
      if (!entry.suspended) continue;
      entry.suspended = false;
      if (entry.placed) entry.view.setVisible(true);
      this.giveKeyboard(entry);
    }
  }

  async clearSiteData(service: ServiceId): Promise<void> {
    await this.sessionFor(service).clearStorageData();
  }

  openDevTools(leafId: string): void {
    this.require(leafId).view.webContents.openDevTools({ mode: 'detach' });
  }

  zoom(leafId: string, factor: number): void {
    const entry = this.require(leafId);
    entry.zoom = factor;
    entry.view.webContents.setZoomFactor(factor);
  }

  focus(leafId: string): void {
    const entry = this.require(leafId);
    this.watchKeyboard();
    this.keyboardFor = { leafId, until: Date.now() + KEYBOARD_KEPT_MS };
    this.giveKeyboard(entry);
  }

  destroy(leafId: string): void {
    const entry = this.entries.get(leafId);
    if (!entry) return;
    this.detach(leafId);
    this.entries.delete(leafId);
    const owner = entry.placed ? this.options.mainWindow() : this.parking;
    try {
      owner?.contentView.removeChildView(entry.view);
    } catch {
      // The window is closing.
    }
    const contents = entry.view.webContents;
    if (entry.announced && !contents.isDestroyed()) this.inHost(() => this.hooks.tabDestroyed(contents));
    if (!contents.isDestroyed()) contents.close();
  }

  dispose(): void {
    for (const leafId of [...this.entries.keys()]) {
      // A parking window that stays keeps the process alive, so an error at one view stops nothing.
      try {
        this.destroy(leafId);
      } catch (error) {
        console.error(`could not end the view of ${leafId}:`, error);
      }
    }
    this.parking?.destroy();
    this.parking = undefined;
  }

  openExternal(url: string): Promise<void> {
    return shell.openExternal(url);
  }
}
