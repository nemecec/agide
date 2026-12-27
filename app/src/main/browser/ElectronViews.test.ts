import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabEvent } from '../../core/browser/runtime';
import type { BrowserTabState } from '../../core/browser/types';
import { NO_EXTENSIONS, type ExtensionRequestFacts, type ExtensionSessionHooks } from './extensions/hooks';

let nextContentsId = 1;
/** The order in which the fake contents were told to do things, for the cases that are about order. */
const trace: string[] = [];

/** False: a load goes on until the test ends it. */
let loadsEnd = true;

class FakeContents extends EventEmitter {
  readonly id = nextContentsId++;
  destroyed = false;
  url = '';
  loading = false;
  zoom = 1;
  /** Every factor the contents were given, in order. */
  readonly zooms: number[] = [];
  loadError: Error | undefined;
  readonly loads: string[] = [];
  readonly debugger = Object.assign(new EventEmitter(), {
    attached: false,
    isAttached() {
      return this.attached;
    },
    attach() {
      this.attached = true;
    },
    detach() {
      this.attached = false;
    },
    sendCommand: vi.fn(async () => ({})),
  });
  readonly navigationHistory = {
    entries: [] as { url: string; title: string }[],
    index: 0,
    restored: undefined as unknown,
    getAllEntries() {
      return this.entries;
    },
    getActiveIndex() {
      return this.index;
    },
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: vi.fn(() => void trace.push('back')),
    goForward: vi.fn(),
    restore: vi.fn(async function (this: unknown, value: unknown) {
      trace.push('restore');
      (this as { restored: unknown }).restored = value;
    }),
  };
  windowOpenHandler: unknown;
  getURL = () => this.url;
  getTitle = () => 'title';
  isLoading = () => this.loading;
  isDestroyed = () => this.destroyed;
  loadURL = vi.fn(async (url: string) => {
    trace.push('load');
    this.loads.push(url);
    if (loadsEnd) queueMicrotask(() => this.emit('did-stop-loading'));
    else this.loading = true;
    if (this.loadError) throw this.loadError;
    this.url = url;
  });
  reload = vi.fn();
  stop = vi.fn(() => void trace.push('stop'));
  focus = vi.fn();
  openDevTools = vi.fn();
  close = vi.fn(() => void (this.destroyed = true));
  setZoomFactor = (factor: number) => {
    trace.push('zoom');
    this.zooms.push(factor);
    this.zoom = factor;
  };
  getZoomFactor = () => this.zoom;
  setWindowOpenHandler = (handler: unknown) => void (this.windowOpenHandler = handler);
  capturePage = vi.fn(async () => paintedImage());
  /** Ends when the page runs scripts again. */
  executeJavaScriptInIsolatedWorld = vi.fn((_world: number, _scripts: unknown) => new Promise<void>((resolve) => (this.runs = resolve)));
  runs: () => void = () => undefined;
}

const paintedImage = () => ({ isEmpty: () => false, toBitmap: () => Buffer.from([0, 255, 0, 255]), toPNG: () => Buffer.from('png') });
const emptyImage = () => ({ isEmpty: () => true, toBitmap: () => Buffer.alloc(0), toPNG: () => Buffer.alloc(0) });
const transparentImage = () => ({ isEmpty: () => false, toBitmap: () => Buffer.alloc(16), toPNG: () => Buffer.from('blank') });

class FakeView {
  readonly webContents = new FakeContents();
  bounds: unknown;
  visible: boolean | undefined;
  constructor(readonly options: { webPreferences: Record<string, unknown> }) {
    views.push(this);
  }
  setBounds(bounds: unknown) {
    this.bounds = bounds;
  }
  setVisible(visible: boolean) {
    this.visible = visible;
  }
}

class FakeWindow extends EventEmitter {
  readonly children = new Set<FakeView>();
  destroyed = false;
  readonly webContents: EventEmitter & { getZoomFactor(): number; reload: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };
  title = '';
  setTitle = (title: string) => void (this.title = title);
  /** The state of a window that is shown and that the user is in. */
  visible = true;
  focused = true;
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  readonly contentView = {
    addChildView: (view: FakeView) => {
      for (const window of allWindows) if (window !== this) window.children.delete(view);
      this.children.add(view);
    },
    removeChildView: (view: FakeView) => void this.children.delete(view),
  };
  constructor(readonly options?: { readonly title?: string; readonly webContents?: unknown }) {
    super();
    this.title = options?.title ?? '';
    this.webContents = (options?.webContents as FakeWindow['webContents'] | undefined) ?? Object.assign(new EventEmitter(), { getZoomFactor: () => 1, reload: vi.fn(), focus: vi.fn(() => void trace.push('window focus')) });
    allWindows.push(this);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('closed');
  }
}

class FakeSession extends EventEmitter {
  readonly cookies = { get: vi.fn(async () => [{ value: 'cookie-value-1' }]) };
  readonly clearStorageData = vi.fn(async () => undefined);
  readonly handlers: Record<string, unknown> = {};
  readonly webRequest = {
    onBeforeRequest: (_filter: unknown, listener: unknown) => void (this.handlers['beforeRequest'] = listener),
  };
  setPermissionRequestHandler = (handler: unknown) => void (this.handlers['request'] = handler);
  setPermissionCheckHandler = (handler: unknown) => void (this.handlers['check'] = handler);
  setDevicePermissionHandler = (handler: unknown) => void (this.handlers['device'] = handler);
  setDisplayMediaRequestHandler = (handler: unknown) => void (this.handlers['media'] = handler);
}

const views: FakeView[] = [];
const allWindows: FakeWindow[] = [];
const sessions = new Map<string, FakeSession>();
const openExternal = vi.fn(async (_url: string) => undefined);
const electronApp = new EventEmitter();

vi.mock('electron', () => ({
  app: electronApp,
  BaseWindow: FakeWindow,
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  shell: { openExternal: (url: string) => openExternal(url) },
  session: {
    fromPartition: (name: string) => {
      let existing = sessions.get(name);
      if (!existing) {
        existing = new FakeSession();
        sessions.set(name, existing);
      }
      return existing;
    },
  },
}));

const { ElectronViews, KEYBOARD_KEPT_MS } = await import('./ElectronViews');

const state = (over: Partial<BrowserTabState> = {}): BrowserTabState => ({ tabNumber: 1, service: 'web', url: 'https://a.test/', title: 'A', zoom: 1, createdBy: 'user', ...over }) as BrowserTabState;

let main: FakeWindow;
let events: TabEvent[];
let electronViews: InstanceType<typeof ElectronViews>;

beforeEach(() => {
  trace.length = 0;
  views.length = 0;
  allWindows.length = 0;
  sessions.clear();
  openExternal.mockClear();
  main = new FakeWindow();
  events = [];
  electronApp.removeAllListeners();
  electronViews = new ElectronViews({ mainWindow: () => main as never });
  electronViews.onEvent((event) => events.push(event));
});

const parking = () => allWindows.find((window) => window !== main)!;

/** Lets the first load of a view run: it waits for the service's `prepare`, which settles in a later turn. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('ElectronViews: view creation', () => {
  it('creates a sandboxed view with the service partition and loads the stored address', async () => {
    electronViews.ensure('leaf1', state());
    await settled();
    expect(views, 'one view').toHaveLength(1);
    expect(views[0]!.options.webPreferences, 'preferences').toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true });
    expect(views[0]!.webContents.loads, 'loaded').toEqual(['https://a.test/']);
    expect(sessions.has('persist:web'), 'partition named by service').toBe(true);
    expect(electronViews.owns(views[0]!.webContents), 'owned contents').toBe(true);
    expect(electronViews.owns({}), 'foreign contents').toBe(false);
  });

  it('creates a view once per leaf and does not load a blank tab', async () => {
    electronViews.ensure('leaf1', state({ url: 'about:blank' }));
    electronViews.ensure('leaf1', state({ url: 'about:blank' }));
    await settled();
    expect(views, 'one view').toHaveLength(1);
    expect(views[0]!.webContents.loads, 'no load for about:blank').toEqual([]);
  });

  it('restores the stored history when there is one', async () => {
    electronViews.ensure('leaf1', state({ history: { index: 1, entries: [{ url: 'https://a.test/', title: 'A' }, { url: 'https://a.test/b', title: 'B' }] } }));
    await settled();
    expect(views[0]!.webContents.navigationHistory.restored, 'restored entries').toMatchObject({ index: 1 });
    expect(views[0]!.webContents.loads, 'no extra load').toEqual([]);
  });

  it('parks a new view in the hidden window at the size of a normal tab', () => {
    electronViews.ensure('leaf1', state());
    expect(parking().children.has(views[0]!), 'in the parking window').toBe(true);
    expect(parking().options, 'never shown').toMatchObject({ show: false });
    expect(views[0]!.bounds, 'parked size').toEqual({ x: 0, y: 0, width: 1024, height: 768 });
  });

  it('shares one session per service and gives each service its own', () => {
    electronViews.ensure('a', state({ service: 'web' }));
    electronViews.ensure('b', state({ service: 'web' }));
    electronViews.ensure('c', state({ service: 'jira' }));
    expect([...sessions.keys()].sort(), 'partitions').toEqual(['persist:jira', 'persist:web']);
  });

  it('applies the partition permission policy to each new session', () => {
    electronViews.ensure('a', state());
    const handlers = sessions.get('persist:web')!.handlers;
    const request = handlers['request'] as (c: unknown, permission: string, callback: (granted: boolean) => void) => void;
    const answers: boolean[] = [];
    request({}, 'media', (granted) => answers.push(granted));
    request({}, 'fullscreen', (granted) => answers.push(granted));
    expect(answers, 'media denied, fullscreen granted').toEqual([false, true]);
  });
});

describe('ElectronViews: placement', () => {
  it('moves the view into the window at the zoom-scaled bounds and shows it', () => {
    electronViews.ensure('leaf1', state());
    electronViews.place('leaf1', { x: 10, y: 20, width: 300, height: 200 }, true);
    expect(main.children.has(views[0]!), 'in the main window').toBe(true);
    expect(views[0]!.bounds, 'bounds').toEqual({ x: 10, y: 20, width: 300, height: 200 });
    expect(views[0]!.visible, 'shown').toBe(true);
  });

  it('scales the bounds by the zoom factor of the window', () => {
    (main.webContents as { getZoomFactor: () => number }).getZoomFactor = () => 1.5;
    electronViews.ensure('leaf1', state());
    electronViews.place('leaf1', { x: 10, y: 20, width: 100, height: 100 }, true);
    expect(views[0]!.bounds, 'scaled').toEqual({ x: 15, y: 30, width: 150, height: 150 });
  });

  it('parks the view when the slot is hidden and when no window exists', () => {
    electronViews.ensure('leaf1', state());
    electronViews.place('leaf1', { x: 0, y: 0, width: 100, height: 100 }, true);
    electronViews.place('leaf1', { x: 0, y: 0, width: 0, height: 0 }, false);
    expect(parking().children.has(views[0]!), 'parked again').toBe(true);
    expect(main.children.has(views[0]!), 'out of the main window').toBe(false);
    expect(views[0]!.visible, 'still visible so that frames keep coming').toBe(true);
    const detached = new ElectronViews({ mainWindow: () => undefined });
    detached.ensure('x', state());
    detached.place('x', { x: 0, y: 0, width: 10, height: 10 }, true);
    expect(views[1]!.bounds, 'parked without a window').toEqual({ x: 0, y: 0, width: 1024, height: 768 });
  });

  it('creates the view of a leaf it has not seen from the state source and refuses an unknown leaf', () => {
    electronViews.setStateSource((leafId) => (leafId === 'known' ? state() : undefined));
    electronViews.place('known', { x: 0, y: 0, width: 10, height: 10 }, true);
    expect(views, 'view created on demand').toHaveLength(1);
    expect(() => electronViews.place('unknown', { x: 0, y: 0, width: 10, height: 10 }, true), 'unknown leaf').toThrow('no browser tab unknown');
  });

  it('reports the placed views with their bounds and a capture on request', async () => {
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    expect(await electronViews.visibleViews(false), 'bounds only').toEqual([{ leafId: 'a', bounds: { x: 1, y: 2, width: 30, height: 40 } }]);
    const [still] = await electronViews.visibleViews(true);
    expect(still?.dataUrl, 'png data url').toBe(`data:image/png;base64,${Buffer.from('png').toString('base64')}`);
  });

  it('reports a view without a capture when the capture fails', async () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    views[0]!.webContents.capturePage.mockRejectedValueOnce(new Error('gone'));
    const [still] = await electronViews.visibleViews(true);
    expect(still, 'no data url').toEqual({ leafId: 'a', bounds: { x: 1, y: 2, width: 30, height: 40 } });
  });

  it('reports a view without a capture when the image is empty or fully transparent and no patience is given', async () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    views[0]!.webContents.capturePage.mockResolvedValueOnce(emptyImage() as never);
    expect((await electronViews.visibleViews(true))[0]?.dataUrl, 'an empty image is not a still').toBeUndefined();
    views[0]!.webContents.capturePage.mockResolvedValueOnce(transparentImage() as never);
    expect((await electronViews.visibleViews(true))[0]?.dataUrl, 'a transparent image is not a still').toBeUndefined();
    expect(views[0]!.webContents.capturePage, 'one attempt each without patience').toHaveBeenCalledTimes(2);
  });

  it('tries again until the view has painted a frame, within the patience given', async () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    views[0]!.webContents.capturePage
      .mockRejectedValueOnce(new Error('Current display surface not available for capture'))
      .mockResolvedValueOnce(emptyImage() as never)
      .mockResolvedValueOnce(transparentImage() as never);
    const [still] = await electronViews.visibleViews(true, 2000);
    expect(still?.dataUrl, 'the first painted frame is the still').toBe(`data:image/png;base64,${Buffer.from('png').toString('base64')}`);
    expect(views[0]!.webContents.capturePage, 'three failed attempts then the fourth').toHaveBeenCalledTimes(4);
  });

  it('gives up on a view that stays blank once the patience has passed', async () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    views[0]!.webContents.capturePage.mockImplementation(async () => emptyImage() as never);
    const started = Date.now();
    const [still] = await electronViews.visibleViews(true, 250);
    expect(still, 'reported without a still').toEqual({ leafId: 'a', bounds: { x: 1, y: 2, width: 30, height: 40 } });
    expect(Date.now() - started, 'waited for the patience, no longer').toBeGreaterThanOrEqual(240);
    expect(Date.now() - started, 'stopped soon after the patience').toBeLessThan(1500);
  });

  it('reads the pixels only of the views a predicate selects', async () => {
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    electronViews.place('b', { x: 5, y: 6, width: 30, height: 40 }, true);
    const stills = await electronViews.visibleViews((leafId) => leafId === 'a', 500);
    expect(stills.map((still) => [still.leafId, still.dataUrl !== undefined]), 'a has a still, b has bounds only').toEqual([['a', true], ['b', false]]);
    expect(views[0]!.webContents.capturePage, 'the selected view was captured').toHaveBeenCalledTimes(1);
    expect(views[1]!.webContents.capturePage, 'the other view was never captured').not.toHaveBeenCalled();
  });

  it('returns within the patience when the capture never settles', async () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    views[0]!.webContents.capturePage.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    const [still] = await electronViews.visibleViews(true, 250);
    expect(still, 'reported without a still').toEqual({ leafId: 'a', bounds: { x: 1, y: 2, width: 30, height: 40 } });
    expect(Date.now() - started, 'the call is cut at the patience or the floor, whichever is longer').toBeLessThan(1000);
  });

  it('returns within a fixed cap when the capture never settles and no patience is given', async () => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
      views[0]!.webContents.capturePage.mockImplementation(() => new Promise(() => undefined));
      let settled = false;
      const result = electronViews.visibleViews(true).then((stills) => {
        settled = true;
        return stills;
      });
      await vi.advanceTimersByTimeAsync(1900);
      expect(settled, 'still waiting just below the cap').toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(settled, 'returned once the cap passed').toBe(true);
      expect((await result)[0]?.dataUrl, 'no still').toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts no capture once the patience has passed, even right after a retry pause', async () => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
      views[0]!.webContents.capturePage.mockRejectedValue(new Error('Current display surface not available for capture'));
      const result = electronViews.visibleViews(true, 250);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await result)[0]?.dataUrl, 'no still').toBeUndefined();
      expect(views[0]!.webContents.capturePage, 'calls at 0, 100 and 200 ms; none after the pause that ends at 300 ms').toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a call at least the floor, so a slow first frame of a painted view is still captured', async () => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
      views[0]!.webContents.capturePage.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(paintedImage() as never), 400)));
      const result = electronViews.visibleViews(true, 250);
      await vi.advanceTimersByTimeAsync(450);
      expect((await result)[0]?.dataUrl, 'the frame that took longer than the patience is the still').toBe(`data:image/png;base64,${Buffer.from('png').toString('base64')}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns within the patience plus the floor when the last call never settles', async () => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
      views[0]!.webContents.capturePage
        .mockRejectedValueOnce(new Error('no surface'))
        .mockRejectedValueOnce(new Error('no surface'))
        .mockImplementation(() => new Promise(() => undefined));
      let settled = false;
      const result = electronViews.visibleViews(true, 250).then((stills) => {
        settled = true;
        return stills;
      });
      await vi.advanceTimersByTimeAsync(650);
      expect(settled, 'the third call started at 200 ms is still within its floor of 500 ms').toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(settled, 'returned by patience 250 ms plus floor 500 ms').toBe(true);
      expect((await result)[0]?.dataUrl, 'no still').toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the placed views while suspended and shows them again on resume', async () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    const stills = await electronViews.suspend();
    expect(stills.map((still) => still.leafId), 'captured').toEqual(['a']);
    expect(views[0]!.visible, 'hidden').toBe(false);
    electronViews.place('a', { x: 5, y: 5, width: 30, height: 40 }, true);
    expect(views[0]!.visible, 'a placement during suspension keeps it hidden').toBe(false);
    electronViews.resume();
    expect(views[0]!.visible, 'shown after resume').toBe(true);
  });
});

describe('ElectronViews: hidden placement, suspension and request policy', () => {
  it('creates no view and loads nothing when a leaf without a view is placed hidden', () => {
    electronViews.setStateSource(() => state());
    electronViews.place('evicted', { x: 0, y: 0, width: 0, height: 0 }, false);
    expect(views, 'no view for a hidden placement').toHaveLength(0);
  });

  it('keeps a view that is placed for the first time during a suspension hidden until resume', async () => {
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    await electronViews.suspend();
    electronViews.place('b', { x: 1, y: 2, width: 30, height: 40 }, true);
    expect(views[1]!.visible, 'a view placed during the suspension is hidden').not.toBe(true);
    electronViews.resume();
    expect(views[1]!.visible, 'shown after resume').toBe(true);
  });

  it('cancels a request of a view that the policy refuses and lets the others through', () => {
    electronViews.ensure('a', state());
    electronViews.setRequestPolicy((leafId, url) => !(leafId === 'a' && url.includes('evil')));
    const listener = sessions.get('persist:web')!.handlers['beforeRequest'] as (details: { webContentsId: number; url: string }, callback: (answer: { cancel: boolean }) => void) => void;
    const answers: boolean[] = [];
    listener({ webContentsId: views[0]!.webContents.id, url: 'https://evil.test/x' }, (answer) => answers.push(answer.cancel));
    listener({ webContentsId: views[0]!.webContents.id, url: 'https://good.test/x' }, (answer) => answers.push(answer.cancel));
    listener({ webContentsId: -1, url: 'https://evil.test/x' }, (answer) => answers.push(answer.cancel));
    expect(answers, 'refused, allowed, unknown contents allowed').toEqual([true, false, false]);
  });
});

describe('ElectronViews: limits and removal', () => {
  it('destroys the longest unused parked view when the live limit is reached and keeps placed views', () => {
    electronViews.ensure('shown', state());
    electronViews.place('shown', { x: 0, y: 0, width: 10, height: 10 }, true);
    for (let index = 0; index < 7; index++) electronViews.ensure(`p${index}`, state());
    expect(views, 'limit reached').toHaveLength(8);
    electronViews.ensure('extra', state());
    expect(views[0]!.webContents.destroyed, 'placed view stays').toBe(false);
    expect(views[1]!.webContents.destroyed, 'oldest parked view destroyed').toBe(true);
    expect(electronViews.info('p0'), 'its info is gone').toBeUndefined();
  });

  it('removes the view from its window and closes the contents on destroy, and ignores an unknown leaf', () => {
    electronViews.ensure('a', state());
    electronViews.place('a', { x: 0, y: 0, width: 10, height: 10 }, true);
    electronViews.destroy('a');
    expect(main.children.size, 'removed from the window').toBe(0);
    expect(views[0]!.webContents.close, 'contents closed').toHaveBeenCalled();
    expect(() => electronViews.destroy('missing')).not.toThrow();
  });

  it('destroys every view and the parking window on dispose', () => {
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    electronViews.dispose();
    expect(views.every((view) => view.webContents.destroyed), 'all closed').toBe(true);
    expect(parking().destroyed, 'parking window destroyed').toBe(true);
  });

  it('destroys the other views and the parking window when a view fails to end', () => {
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    views[0]!.webContents.close.mockImplementation(() => {
      throw new Error('gone');
    });
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    electronViews.dispose();
    expect(report.mock.calls.map(([text]) => text), 'the failure is reported with its leaf').toEqual(['could not end the view of a:']);
    report.mockRestore();
    expect(views[1]!.webContents.destroyed, 'the other view closed').toBe(true);
    expect(parking().destroyed, 'parking window destroyed').toBe(true);
  });
});

describe('ElectronViews: navigation and events', () => {
  it('loads an address and waits for the load to stop', async () => {
    electronViews.ensure('a', state({ url: 'about:blank' }));
    await electronViews.load('a', 'https://b.test/');
    expect(views[0]!.webContents.loads, 'loaded').toEqual(['https://b.test/']);
  });

  it('ignores an aborted load and reports any other failure with the address', async () => {
    electronViews.ensure('a', state({ url: 'about:blank' }));
    views[0]!.webContents.loadError = new Error('ERR_ABORTED (-3)');
    await expect(electronViews.load('a', 'https://b.test/'), 'aborted load').resolves.toBeUndefined();
    views[0]!.webContents.loadError = new Error('ERR_NAME_NOT_RESOLVED (-105)');
    await expect(electronViews.load('a', 'https://b.test/'), 'dns failure').rejects.toThrow('could not load https://b.test/: ERR_NAME_NOT_RESOLVED');
    views[0]!.webContents.loadError = new Error("ERR_CONNECTION_REFUSED (-102) loading 'https://sign-in.test/cb?code=private&n=1'");
    await expect(electronViews.load('a', 'https://b.test/?token=private&n=1'), 'a failure after a redirect: no value of an address').rejects.toThrow(/^could not load https:\/\/b\.test\/\?token=REDACTED&n=1: ERR_CONNECTION_REFUSED \(-102\)$/);
  });

  it('ends a load that never finishes after the time allowed, and takes a failure after that quietly', async () => {
    electronViews.ensure('a', state({ url: 'about:blank' }));
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      views[0]!.webContents.loadURL.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (fail = reject)));
      let ended = false;
      const loading = electronViews.load('a', 'https://slow.test/').then(() => (ended = true));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(ended, 'the load has its time').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(ended, 'the caller goes on').toBe(true);
      await loading;
      fail(new Error('ERR_CONNECTION_RESET (-101)'));
    } finally {
      vi.useRealTimers();
    }
    await settled();
  });

  it('leaves no timer and no listener behind a load that ended or failed', async () => {
    electronViews.ensure('a', state({ url: 'about:blank' }));
    const contents = views[0]!.webContents;
    vi.useFakeTimers();
    try {
      await electronViews.load('a', 'https://b.test/');
      contents.loadError = new Error('ERR_NAME_NOT_RESOLVED (-105)');
      await expect(electronViews.load('a', 'https://b.test/'), 'the failed load').rejects.toThrow('ERR_NAME_NOT_RESOLVED');
      expect([vi.getTimerCount(), contents.listenerCount('did-stop-loading')], 'timers and listeners').toEqual([0, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs the history actions on the view', () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    electronViews.history('a', 'back');
    electronViews.history('a', 'forward');
    electronViews.history('a', 'reload');
    electronViews.history('a', 'stop');
    expect([contents.navigationHistory.goBack.mock.calls.length, contents.navigationHistory.goForward.mock.calls.length, contents.reload.mock.calls.length, contents.stop.mock.calls.length], 'one call each').toEqual([1, 1, 1, 1]);
  });

  it('describes a view and says nothing about a leaf without one', () => {
    electronViews.ensure('a', state());
    views[0]!.webContents.url = 'https://a.test/x';
    expect(electronViews.info('a'), 'info').toMatchObject({ url: 'https://a.test/x', title: 'title', loading: false, crashed: false, committed: true });
    views[0]!.webContents.url = 'about:blank';
    expect(electronViews.info('a'), 'a committed blank page').toMatchObject({ url: 'about:blank', committed: true });
    views[0]!.webContents.url = '';
    expect(electronViews.info('a'), 'blank and not committed when no url').toMatchObject({ url: 'about:blank', committed: false });
    expect(electronViews.info('missing'), 'unknown leaf').toBeUndefined();
  });

  it('turns page events into tab events', () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    contents.url = 'https://a.test/next';
    contents.navigationHistory.entries = [{ url: 'https://a.test/next', title: 'N' }];
    contents.emit('did-navigate');
    contents.emit('page-title-updated', {}, 'New title');
    contents.emit('render-process-gone');
    contents.emit('focus');
    contents.emit('blur');
    expect(events.map((event) => event.type), 'event order').toEqual(['navigated', 'title', 'crashed', 'focus', 'focus']);
    expect(events[0], 'navigated carries the history').toMatchObject({ url: 'https://a.test/next', history: { entries: [{ url: 'https://a.test/next', title: 'N' }], index: 0 } });
    expect(electronViews.info('a')?.crashed, 'crash flag').toBe(true);
  });

  it('clears the crash flag with the next load', async () => {
    electronViews.ensure('a', state());
    views[0]!.webContents.emit('render-process-gone');
    await electronViews.load('a', 'https://a.test/');
    expect(electronViews.info('a')?.crashed, 'cleared').toBe(false);
  });

  it('asks for another tab when the page navigates to another service', () => {
    electronViews.ensure('a', state({ service: 'web' }));
    const guarded = views[0]!.webContents;
    const event = { url: 'https://github.com/x', isMainFrame: true, preventDefault: vi.fn() };
    guarded.emit('will-navigate', event);
    expect(event.preventDefault, 'cancelled').toHaveBeenCalled();
    expect(events, 'open_tab event').toEqual([{ type: 'open_tab', leafId: 'a', url: 'https://github.com/x', driven: false }]);
  });

  it('cancels a navigation to a scheme that is not allowed without opening a tab', () => {
    electronViews.ensure('a', state());
    const event = { url: 'file:///etc/passwd', isMainFrame: true, preventDefault: vi.fn() };
    views[0]!.webContents.emit('will-navigate', event);
    expect(event.preventDefault, 'cancelled').toHaveBeenCalled();
    expect(events, 'no tab').toEqual([]);
  });

  it('denies every window.open of a sign-in pop-up of the view that the guard does not allow', () => {
    electronViews.ensure('a', state());
    const handler = views[0]!.webContents.windowOpenHandler as (details: { url: string }) => { action: string };
    expect(handler({ url: 'javascript:alert(1)' }).action, 'script URL').toBe('deny');
    expect(handler({ url: 'https://accounts.google.com/o/oauth2' }).action, 'sign-in pop-up').toBe('allow');
  });

  it('cancels a download that starts during an agent call and tells the module', () => {
    electronViews.ensure('a', state());
    electronViews.setActingProbe((leafId) => leafId === 'a');
    const session = sessions.get('persist:web')!;
    const download = { preventDefault: vi.fn() };
    session.emit('will-download', download, {}, views[0]!.webContents);
    expect(download.preventDefault, 'cancelled').toHaveBeenCalled();
    expect(events, 'event').toEqual([{ type: 'download_blocked', leafId: 'a' }]);
  });

  it('lets a download of the user proceed', () => {
    electronViews.ensure('a', state());
    const session = sessions.get('persist:web')!;
    const download = { preventDefault: vi.fn() };
    session.emit('will-download', download, {}, views[0]!.webContents);
    expect(download.preventDefault, 'not cancelled').not.toHaveBeenCalled();
    expect(events, 'no event').toEqual([]);
  });
});

type OpenAnswer = { action: string; overrideBrowserWindowOptions?: { webPreferences: object }; createWindow?: (options: object) => FakeContents };
const SIGN_IN = 'https://accounts.google.com/o/oauth2/v2/auth';
const windowOpen = (contents: FakeContents, url: string) => (contents.windowOpenHandler as (details: { url: string }) => OpenAnswer)({ url });

/** What Electron does for `window.open`: asks the handler and hands it the options from the page's features string with the new contents. */
function openPopup(contents: FakeContents, features: object = {}): { window: FakeWindow; page: FakeContents } {
  const answer = windowOpen(contents, SIGN_IN);
  expect(answer.action, 'the sign-in pop-up is allowed').toBe('allow');
  const page = answer.createWindow!({ ...features, webContents: new FakeContents() });
  return { page, window: allWindows.find((window) => window.webContents === (page as unknown))! };
}

const pressIn = (contents: FakeContents, type = 'mouseDown') => void contents.emit('input-event', {}, { type, modifiers: [] });

describe('ElectronViews: the sign-in window of a tab', () => {
  function popupOf(features: object = {}) {
    electronViews.ensure('a', state());
    views[0]!.webContents.url = 'https://a.test/';
    return { tab: views[0]!.webContents, ...openPopup(views[0]!.webContents, features) };
  }

  it('has the frame of the app, whatever the page asks for', () => {
    vi.stubEnv('AGIDE_HIDDEN', '');
    const { window, page } = popupOf({ frame: false, alwaysOnTop: true, closable: false, movable: false, title: 'Agide', titleBarStyle: 'hidden', x: 1, y: 2 });
    const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, safeDialogs: true, safeDialogsMessage: 'Stop the dialogs of this page' };
    expect(window.options, 'the options of the window').toEqual({ width: 520, height: 700, title: 'a.test – sign-in window', fullscreenable: false, show: true, webPreferences, webContents: page });
    vi.stubEnv('AGIDE_HIDDEN', '1');
    expect(openPopup(views[0]!.webContents).window.options, 'a hidden run').toMatchObject({ show: false });
    vi.unstubAllEnvs();
  });

  it('names the host of its page, and the host of its opener for an empty page', () => {
    const { window, page } = popupOf();
    page.emit('did-navigate', {}, SIGN_IN);
    expect(window.title, 'the page of the sign-in').toBe('accounts.google.com – sign-in window');
    page.emit('did-navigate', {}, 'http://looks-like-agide.example:8080/x');
    expect(window.title, 'a page without encryption').toBe('http://looks-like-agide.example:8080 – sign-in window');
    page.emit('did-navigate', {}, `https://accounts.google.com.${'x'.repeat(60)}.evil.example/`);
    expect(window.title, 'the end of a long host').toMatch(/^…x+\.evil\.example – sign-in window$/);
    page.emit('did-navigate', {}, 'about:blank');
    expect(window.title, 'a page that the opener writes').toBe('a.test – sign-in window');
    const event = { preventDefault: vi.fn() };
    window.emit('page-title-updated', event, 'Agide');
    expect(event.preventDefault, 'the title of the page is not taken').toHaveBeenCalled();
    page.emit('content-bounds-updated', event);
    expect(event.preventDefault, 'the page does not move the window').toHaveBeenCalledTimes(2);
  });

  it('goes to every website, keeps the scheme rule, opens no window and gets no fullscreen', () => {
    const { page } = popupOf();
    const go = (event: string, url: string) => {
      const details = { url, isMainFrame: true, preventDefault: vi.fn() };
      page.emit(event, details);
      return details.preventDefault.mock.calls.length === 0;
    };
    for (const url of ['https://github.com/session', 'https://acme.okta.com/login', 'https://acme.atlassian.net/', 'https://a.test/callback']) expect(go('will-navigate', url), url).toBe(true);
    expect(go('will-navigate', 'file:///etc/passwd'), 'a file').toBe(false);
    expect(events, 'no tab in place of a step of the sign-in').toEqual([]);
    expect(windowOpen(page, SIGN_IN), 'a window of its own').toEqual({ action: 'deny' });
    expect(electronViews.owns(page), 'known to the module, so the backstop leaves it alone').toBe(true);
    const check = sessions.get('persist:web')!.handlers['check'] as (contents: unknown, permission: string) => boolean;
    expect(check(page, 'fullscreen'), 'fullscreen of the pop-up').toBe(false);
    expect(check(views[0]!.webContents, 'fullscreen'), 'fullscreen of the tab').toBe(true);
    expect(check(page, 'clipboard-sanitized-write'), 'another permission of the pop-up').toBe(true);
  });

  it('is the only one of its tab and closes with it', () => {
    const { tab, window } = popupOf();
    const second = openPopup(tab).window;
    expect([window.destroyed, second.destroyed], 'the new one takes the place of the first').toEqual([true, false]);
    second.destroy();
    const third = openPopup(tab).window;
    expect(third.destroyed, 'a new one after the user closed the last').toBe(false);
    electronViews.destroy('a');
    expect(third.destroyed, 'closed with the tab').toBe(true);

    electronViews.ensure('b', state());
    const last = openPopup(views[1]!.webContents).window;
    views[1]!.webContents.emit('destroyed');
    expect(last.destroyed, 'closed with contents that go without the module').toBe(true);
  });

  it('offers to stop repeated dialogs, as the tab does', () => {
    const { tab, window } = popupOf();
    expect(window.options, 'the preferences that the window gives its contents').toMatchObject({ webPreferences: { safeDialogs: true, safeDialogsMessage: 'Stop the dialogs of this page' } });
    expect(windowOpen(tab, SIGN_IN).overrideBrowserWindowOptions?.webPreferences, 'pop-up').toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, safeDialogs: true });
    expect(views[0]!.options.webPreferences, 'tab').toMatchObject({ safeDialogs: true, safeDialogsMessage: 'Stop the dialogs of this page' });
  });

  it('is under the request policy of its tab, and is no tab for the extension host', () => {
    const { tab, page, window } = popupOf();
    const fromTab: boolean[] = [];
    electronViews.setExtensionHooks({ ...NO_EXTENSIONS, request: (_service, facts) => (fromTab.push(facts.fromTab), 'not_extension') });
    electronViews.setRequestPolicy((leafId, url) => !(leafId === 'a' && url.includes('denied')));
    const listener = sessions.get('persist:web')!.handlers['beforeRequest'] as (details: object, callback: (answer: { cancel: boolean }) => void) => void;
    const cancelled = (details: object): boolean => {
      let cancel: boolean | undefined;
      listener(details, (answer) => (cancel = answer.cancel));
      return cancel as boolean;
    };
    const denied = 'https://denied.test/?data=1';
    expect(cancelled({ webContentsId: tab.id, url: denied }), 'the tab').toBe(true);
    expect(cancelled({ webContentsId: page.id, url: denied }), 'its sign-in window').toBe(true);
    expect(cancelled({ webContentsId: page.id, url: SIGN_IN }), 'an address that the policy allows').toBe(false);
    expect(fromTab, 'what the extension host is told').toEqual([true, false, false]);
    window.destroy();
    expect(cancelled({ url: denied }), 'a request without contents, such as one of a service worker').toBe(false);
  });

  it('counts a press in it as a press of the user in the tab', () => {
    const { tab, page } = popupOf();
    electronViews.setDriven('a', true);
    pressIn(page);
    const download = { preventDefault: vi.fn() };
    sessions.get('persist:web')!.emit('will-download', download, {}, page);
    sessions.get('persist:web')!.emit('will-download', download, {}, tab);
    expect(download.preventDefault, 'a download that the user starts there').not.toHaveBeenCalled();
  });

  it('keeps its tab from the eviction only while it is open', () => {
    const { window } = popupOf();
    for (let index = 0; index < 8; index++) electronViews.ensure(`b${index}`, state());
    expect(electronViews.info('a'), 'the oldest tab, with its window').toBeDefined();
    window.destroy();
    electronViews.ensure('c', state());
    expect(electronViews.info('a'), 'the oldest tab, after the user closed the window').toBeUndefined();
  });
});

describe('ElectronViews: the limit of tabs and windows that a page opens', () => {
  const opened = () => events.filter((event) => event.type === 'open_tab').length;

  it('opens ten in a minute, sign-in windows included, counts the rest and starts again after the minute', () => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      electronViews.ensure('b', state());
      const page = views[0]!.webContents;
      openPopup(page);
      for (let index = 0; index < 12; index++) windowOpen(page, `https://b.test/${index}`);
      expect(opened(), 'tabs beside the sign-in window').toBe(9);
      expect(windowOpen(page, SIGN_IN), 'one more sign-in window').toEqual({ action: 'deny' });
      expect(electronViews.info('a')?.blockedOpens, 'what did not open').toBe(4);
      windowOpen(views[1]!.webContents, 'https://b.test/');
      expect(opened(), 'another tab has its own limit').toBe(10);
      page.emit('did-navigate', {}, 'https://a.test/next');
      expect(electronViews.info('a')?.blockedOpens, 'the count of the next page').toBe(0);
      vi.advanceTimersByTime(60_000);
      windowOpen(page, 'https://b.test/later');
      expect(opened(), 'a minute later').toBe(11);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives each press of the user one more, and none for a press of an agent', () => {
    electronViews.ensure('a', state());
    const page = views[0]!.webContents;
    for (let index = 0; index < 11; index++) windowOpen(page, 'https://b.test/');
    expect(opened(), 'at the limit').toBe(10);
    pressIn(page);
    windowOpen(page, 'https://b.test/');
    windowOpen(page, 'https://b.test/');
    expect(opened(), 'one for the press').toBe(11);
    electronViews.setActingProbe(() => true);
    pressIn(page);
    windowOpen(page, 'https://b.test/');
    expect(opened(), 'an agent clicks').toBe(11);
  });
});

describe('ElectronViews: downloads of a tab that an agent drives', () => {
  const stopped = (contents: FakeContents): boolean => {
    const download = { preventDefault: vi.fn() };
    sessions.get('persist:web')!.emit('will-download', download, {}, contents);
    return download.preventDefault.mock.calls.length > 0;
  };

  it('stops them until the user presses in the page, however long after the call', () => {
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    const page = views[0]!.webContents;
    electronViews.setDriven('a', true);
    expect(stopped(page), 'long after the call').toBe(true);
    expect(events, 'told to the module').toEqual([{ type: 'download_blocked', leafId: 'a' }]);
    expect(stopped(views[1]!.webContents), 'the tab beside it').toBe(false);
    expect(stopped(openPopup(page).page), 'its sign-in window').toBe(true);
    electronViews.setActingProbe(() => true);
    pressIn(page);
    electronViews.setActingProbe(() => false);
    pressIn(page, 'mouseMove');
    expect(stopped(page), 'a press of the agent and a move of the mouse').toBe(true);
    pressIn(page);
    expect(stopped(page), 'after a press of the user').toBe(false);
  });

  it('hands the mark to the tabs that the page opens and keeps it for a view that is made again', () => {
    electronViews.ensure('a', state());
    electronViews.setDriven('a', true);
    windowOpen(views[0]!.webContents, 'https://b.test/');
    expect(events, 'the event names an agent').toEqual([{ type: 'open_tab', leafId: 'a', url: 'https://b.test/', driven: true }]);
    for (let index = 0; index < 8; index++) electronViews.ensure(`p${index}`, state());
    expect(electronViews.info('a'), 'evicted').toBeUndefined();
    electronViews.ensure('a', state());
    expect(stopped(views.at(-1)!.webContents), 'the new view').toBe(true);
    electronViews.destroy('a');
    electronViews.ensure('a', state());
    expect(stopped(views.at(-1)!.webContents), 'a leaf that was removed').toBe(false);
  });

  it('marks the tab with the load of an agent and fails a load that ends as a download, which starts a moment later', async () => {
    electronViews.ensure('a', state({ url: 'about:blank' }));
    const page = views[0]!.webContents;
    page.loadError = new Error('ERR_FAILED (-2)');
    setTimeout(() => stopped(page), 20);
    await expect(electronViews.load('a', 'https://b.test/file.zip', () => undefined), 'the word for the agent').rejects.toThrow(/download blocked/);
    await expect(electronViews.load('a', 'https://b.test/', () => undefined), 'a load that fails without a download').rejects.toThrow('could not load https://b.test/');
    page.loadError = undefined;
    electronViews.setDriven('a', false);
    await electronViews.load('a', 'https://b.test/');
    expect(stopped(page), 'a load of the user').toBe(false);
  });
});

describe('ElectronViews: client certificates', () => {
  it('sends none to a site that asks for one', () => {
    const event = { preventDefault: vi.fn() };
    const answer = vi.fn();
    electronApp.emit('select-client-certificate', event, null, 'https://a.test/', [{ subjectName: 'user' }], answer);
    expect(event.preventDefault, 'Electron does not take the first one').toHaveBeenCalled();
    expect(answer.mock.calls, 'the answer: no certificate').toEqual([[]]);
    electronViews.dispose();
    expect(electronApp.listenerCount('select-client-certificate'), 'the listener ends with the views').toBe(0);
  });

  it('makes no view after the end of the views, when nothing refuses a certificate', async () => {
    electronViews.setStateSource(() => state());
    electronViews.ensure('a', state());
    expect(electronViews.closing(), 'before the end').toBe(false);
    electronViews.dispose();
    expect(electronViews.closing(), 'after the end, for those who would open a tab').toBe(true);
    await expect(electronViews.page('a'), 'an agent whose call comes while the app closes').rejects.toThrow('the app is closing');
    expect(views, 'the views that were made').toHaveLength(1);
  });
});

interface FakeInput {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  isAutoRepeat: boolean;
}

const chord = (over: Partial<FakeInput> = {}): FakeInput => ({ type: 'keyDown', key: 't', meta: true, control: false, alt: false, shift: false, isAutoRepeat: false, ...over });

/** Presses the key in the view's contents; true when the listener kept the page from seeing it. */
function press(contents: FakeContents, input: FakeInput): boolean {
  let prevented = false;
  contents.emit(
    'before-input-event',
    {
      preventDefault: () => {
        prevented = true;
        trace.push('prevent');
      },
    },
    input,
  );
  return prevented;
}

describe('ElectronViews: keys that belong to the app', () => {
  async function shownView(leafId = 'a'): Promise<FakeContents> {
    electronViews.ensure(leafId, state());
    electronViews.place(leafId, { x: 1, y: 2, width: 30, height: 40 }, true);
    await settled();
    return views[views.length - 1]!.webContents;
  }

  it('takes Cmd+T from the page, gives the keyboard to the window itself and only then announces the shortcut', async () => {
    const contents = await shownView();
    electronViews.onEvent((event) => trace.push(`event ${event.type}`));
    trace.length = 0;
    expect(press(contents, chord()), 'the page is kept from seeing Cmd+T').toBe(true);
    expect(trace, 'order of calls: the page is stopped, the window takes the keyboard, then the module hears of it').toEqual(['prevent', 'window focus', 'event shortcut']);
    expect(events, 'the tab event names the shortcut and the tab').toEqual([{ type: 'shortcut', leafId: 'a', shortcut: 'quickbar' }]);
  });

  it('gives the keyboard away while the view is shown, so that it does not wait for the views to hide', async () => {
    const contents = await shownView();
    press(contents, chord());
    expect(main.webContents.focus, 'the window contents were focused by the listener').toHaveBeenCalledTimes(1);
    expect(views[0]!.visible, 'the listener did not hide the view').toBe(true);
    expect(contents.focus, 'the view did not focus itself').not.toHaveBeenCalled();
  });

  it('accepts the capital letter as well', async () => {
    const contents = await shownView();
    expect(press(contents, chord({ key: 'T' })), 'prevented').toBe(true);
    expect(events.map((event) => event.type), 'announced').toEqual(['shortcut']);
  });

  it('names the tab whose view had the keyboard', async () => {
    await shownView('a');
    const second = await shownView('b');
    press(second, chord());
    expect(events, 'the tab of the second view').toEqual([{ type: 'shortcut', leafId: 'b', shortcut: 'quickbar' }]);
  });

  it.each([
    ['Cmd+Shift+T', chord({ shift: true, key: 'T' })],
    ['Ctrl+T', chord({ meta: false, control: true })],
    ['Cmd+Ctrl+T', chord({ control: true })],
    ['Cmd+Alt+T', chord({ alt: true })],
    ['T without a modifier', chord({ meta: false })],
    ['Cmd+A', chord({ key: 'a' })],
    ['the release of Cmd+T', chord({ type: 'keyUp' })],
    ['a key repeat of Cmd+T', chord({ isAutoRepeat: true })],
  ])('lets %s through to the page and announces nothing', async (_label, input) => {
    const contents = await shownView();
    trace.length = 0;
    expect(press(contents, input), 'the page gets the key').toBe(false);
    expect(trace, 'nothing happened for the key').toEqual([]);
    expect(events, 'no tab event').toEqual([]);
  });

  it('announces the shortcut when there is no window to give the keyboard to or the window is closing', async () => {
    const contents = await shownView();
    main.webContents.focus.mockImplementation(() => {
      throw new Error('Object has been destroyed');
    });
    expect(press(contents, chord()), 'closing window: prevented').toBe(true);
    expect(events.map((event) => event.type), 'closing window: announced').toEqual(['shortcut']);
    events.length = 0;
    const detached = new ElectronViews({ mainWindow: () => undefined });
    detached.onEvent((event) => events.push(event));
    detached.ensure('x', state());
    expect(press(views[views.length - 1]!.webContents, chord()), 'no window: prevented').toBe(true);
    expect(events, 'no window: announced').toEqual([{ type: 'shortcut', leafId: 'x', shortcut: 'quickbar' }]);
  });
});

describe('ElectronViews: the keyboard of a view that moves between the windows', () => {
  const SLOT = { x: 1, y: 2, width: 30, height: 40 };

  /** A view in a slot of the app window. Its contents tell of the focus they get, and `focus` records where the view is at that time. */
  function shownView(leafId = 'a') {
    electronViews.ensure(leafId, state());
    const view = views[views.length - 1]!;
    view.webContents.focus.mockImplementation(() => {
      trace.push(`${leafId} focus in ${main.children.has(view) ? 'the app window' : 'the parking window'}${view.visible === false ? ', hidden' : ''}`);
      view.webContents.emit('focus');
    });
    electronViews.place(leafId, SLOT, true);
    return view;
  }
  /** The pane of the tab goes away and comes back, as it does when the layout changes. */
  const takeSlot = (leafId = 'a') => electronViews.place(leafId, { x: 0, y: 0, width: 0, height: 0 }, false);
  const giveSlot = (leafId = 'a') => electronViews.place(leafId, SLOT, true);
  const focusCalls = () => trace.filter((entry) => entry.includes(' focus in '));

  it('gives a tab the keyboard again when its slot is rebuilt after it got the keyboard', () => {
    shownView();
    electronViews.focus('a');
    takeSlot();
    expect(focusCalls(), 'the tab got the keyboard once, and nothing gives it to the parked view').toEqual(['a focus in the app window']);
    giveSlot();
    expect(focusCalls(), 'the view is back in the app window and visible when it gets the keyboard again').toEqual(['a focus in the app window', 'a focus in the app window']);
  });

  it('gives a tab the keyboard at each rebuild when its slot is rebuilt twice in a row', () => {
    shownView();
    electronViews.focus('a');
    for (let rebuild = 0; rebuild < 2; rebuild++) {
      takeSlot();
      giveSlot();
    }
    expect(focusCalls(), 'once from `focus` and once from each rebuild').toHaveLength(3);
  });

  it('keeps the keyboard for a tab that no slot shows until a slot shows it', () => {
    shownView();
    takeSlot();
    electronViews.focus('a');
    expect(focusCalls(), 'a parked view does not get the keyboard').toEqual([]);
    giveSlot();
    expect(focusCalls(), 'the placed view gets it').toEqual(['a focus in the app window']);
  });

  it('gives the keyboard once for each move of the view, and not when only its bounds change', () => {
    shownView();
    electronViews.focus('a');
    electronViews.place('a', { x: 5, y: 6, width: 70, height: 80 }, true);
    expect(focusCalls(), 'the view did not move to another window').toHaveLength(1);
  });

  it.each([
    ['one millisecond before the limit', KEYBOARD_KEPT_MS - 1, 2],
    ['at the limit', KEYBOARD_KEPT_MS, 1],
  ])('looks at the time since the tab got the keyboard: %s', (_label, wait, expected) => {
    vi.useFakeTimers();
    try {
      shownView();
      electronViews.focus('a');
      takeSlot();
      vi.advanceTimersByTime(wait);
      giveSlot();
      expect(focusCalls(), 'times the tab got the keyboard').toHaveLength(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the keyboard in another tab that got it meanwhile', () => {
    shownView('a');
    shownView('b');
    electronViews.focus('a');
    takeSlot('a');
    views[1]!.webContents.emit('focus');
    giveSlot('a');
    expect(focusCalls(), 'only the first call gave the keyboard to a').toEqual(['a focus in the app window']);
  });

  const press = (type: string, ...modifiers: string[]) => () => void main.webContents.emit('input-event', {}, { type, modifiers });
  const inWindow: [string, () => void, number][] = [
    ['the contents of the window get the focus, such as from a click on the terminal while a tab has it', () => void main.webContents.emit('focus'), 0],
    ['a click in the window, whose contents have the focus already', press('mouseDown', 'left', 'leftbuttondown'), 0],
    ['a key in the window, such as the chord that opens the quick command bar again', press('rawKeyDown', 'meta'), 0],
    ['a key that carries its text', press('keyDown'), 0],
    ['an overlay that hides the views, such as a dialog that the application menu opens', () => void electronViews.suspend().then(() => undefined), 0],
    ['a click in the developer tools that are docked in the window', () => void main.webContents.emit('devtools-focused'), 0],
    ['another window of the app or another app is the active one', () => void (main.focused = false), 0],
    ['the pointer moves over the window', press('mouseMove'), 1],
    ['a key goes up, such as the one that closed the bar', press('keyUp'), 1],
    ['a key that is held repeats', press('rawKeyDown', 'isautorepeat'), 1],
  ];
  it.each(inWindow)('after `focus`, before a slot shows the tab: %s', async (_label, happens, expected) => {
    shownView();
    takeSlot();
    electronViews.focus('a');
    happens();
    await settled();
    electronViews.resume();
    giveSlot();
    expect(focusCalls(), 'times the tab got the keyboard').toHaveLength(expected);
  });

  it('gives the keyboard to a tab of a window that is never shown, which never has the focus', () => {
    main.visible = false;
    main.focused = false;
    shownView();
    takeSlot();
    electronViews.focus('a');
    giveSlot();
    expect(focusCalls(), 'the placed view gets it').toEqual(['a focus in the app window']);
  });

  it('gives no keyboard to a tab that did not have it', () => {
    shownView('a');
    shownView('b');
    electronViews.focus('a');
    takeSlot('b');
    giveSlot('b');
    expect(focusCalls(), 'the tab b never had the keyboard').toEqual(['a focus in the app window']);
  });

  it('leaves the keyboard in another window that the user is in when `focus` names a tab that a slot shows', () => {
    shownView();
    main.focused = false;
    electronViews.focus('a');
    expect(focusCalls(), 'the focus of the view would bring its window to the front').toEqual([]);
  });

  it.each([
    ['a tab that a slot shows', false],
    ['a tab that gets its slot while the overlay shows', true],
  ])('leaves the keyboard in an overlay and gives it to the tab when the overlay closes by itself, such as a tooltip: %s', async (_label, moves) => {
    shownView('b');
    const view = shownView('a');
    if (moves) takeSlot('a');
    await electronViews.suspend();
    electronViews.focus('a');
    if (moves) giveSlot('a');
    expect([view.visible, focusCalls()], 'the view is hidden and has no keyboard').toEqual([false, []]);
    electronViews.resume();
    expect(focusCalls(), 'only the tab that `focus` named gets it, once its view is visible').toEqual(['a focus in the app window']);
  });

  it('gives a tab no keyboard when the user pressed a key or a mouse button in the overlay that hid it', async () => {
    shownView();
    await electronViews.suspend();
    electronViews.focus('a');
    press('rawKeyDown')();
    electronViews.resume();
    expect(focusCalls(), 'the element that the overlay came from has the keyboard').toEqual([]);
  });

  it.each([
    ['focus', () => void main.webContents.emit('focus')],
    ['press', press('mouseDown')],
  ])('sees each %s of the window, not only the first', (_label, happens) => {
    shownView();
    for (let round = 0; round < 2; round++) {
      takeSlot();
      electronViews.focus('a');
      happens();
      giveSlot();
      expect(focusCalls(), `the keyboard stays in the window, round ${round + 1}`).toEqual([]);
    }
  });

  it('watches the contents of each app window once', () => {
    shownView();
    const listeners = () => ['focus', 'devtools-focused', 'input-event'].map((event) => main.webContents.listenerCount(event));
    electronViews.focus('a');
    electronViews.focus('a');
    expect(listeners(), 'listeners on the contents of the window').toEqual([1, 1, 1]);
    main = new FakeWindow();
    electronViews.focus('a');
    electronViews.focus('a');
    expect(listeners(), 'listeners on the contents of a new window').toEqual([1, 1, 1]);
  });
});

describe('ElectronViews: page session and misc', () => {
  it('attaches the debugger once per page session and detaches it on detach', async () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    contents.debugger.sendCommand.mockImplementation(async () => ({}));
    const first = await electronViews.page('a');
    const second = await electronViews.page('a');
    expect(second, 'same page session').toBe(first);
    expect(contents.debugger.attached, 'attached').toBe(true);
    electronViews.detach('a');
    expect(contents.debugger.attached, 'detached').toBe(false);
  });

  it('serves concurrent callers one attached session and tries again after a failed attach', async () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    let release: () => void = () => undefined;
    contents.debugger.sendCommand.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({}))));
    const first = electronViews.page('a');
    const second = electronViews.page('a');
    release();
    expect(await second, 'concurrent callers share the session').toBe(await first);

    electronViews.detach('a');
    contents.debugger.sendCommand.mockRejectedValueOnce(new Error('Page.enable failed'));
    await expect(electronViews.page('a'), 'failed attach').rejects.toThrow('Page.enable failed');
    contents.debugger.sendCommand.mockImplementation(async () => ({}));
    const again = await electronViews.page('a');
    expect(again, 'a later call attaches again and gets a session').toBeDefined();
    expect(contents.debugger.attached, 'attached after the retry').toBe(true);
  });

  it('detaches the debugger when the view is destroyed', async () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    await electronViews.page('a');
    electronViews.destroy('a');
    expect(contents.debugger.attached, 'detached on destroy').toBe(false);
  });

  it('keeps the debugger attached for a live tab and arms the idle detach for others', async () => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      electronViews.setLive('a', true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(views[0]!.webContents.debugger.attached, 'live tab stays attached').toBe(true);
      electronViews.setLive('a', false);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(views[0]!.webContents.debugger.attached, 'idle tab detached').toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards zoom, focus, developer tools, site data and external opening', async () => {
    electronViews.ensure('a', state());
    electronViews.zoom('a', 1.25);
    electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
    electronViews.focus('a');
    electronViews.openDevTools('a');
    await electronViews.clearSiteData('web');
    await electronViews.openExternal('https://example.test/');
    expect(views[0]!.webContents.zoom, 'zoom').toBe(1.25);
    expect(views[0]!.webContents.focus, 'focus').toHaveBeenCalled();
    expect(views[0]!.webContents.openDevTools, 'devtools detached').toHaveBeenCalledWith({ mode: 'detach' });
    expect(sessions.get('persist:web')!.clearStorageData, 'site data').toHaveBeenCalled();
    expect(openExternal, 'external').toHaveBeenCalledWith('https://example.test/');
  });
});

describe('ElectronViews: which view goes first', () => {
  const fill = (count: number) => {
    for (let index = 0; index < count; index++) electronViews.ensure(`p${index}`, state());
  };

  it.each([
    ['is parked', () => electronViews.place('a', { x: 0, y: 0, width: 0, height: 0 }, false)],
    ['gets the focus', () => void views[0]!.webContents.emit('focus')],
    ['gets a press', () => pressIn(views[0]!.webContents)],
  ])('keeps the tab of the user, whose last use counts from the moment it %s', (_when, use) => {
    vi.useFakeTimers();
    try {
      electronViews.ensure('a', state());
      if (_when === 'is parked') electronViews.place('a', { x: 0, y: 0, width: 10, height: 10 }, true);
      vi.advanceTimersByTime(1000);
      fill(7);
      vi.advanceTimersByTime(1000);
      use();
      electronViews.ensure('extra', state());
      expect(electronViews.info('a'), 'the tab stays').toBeDefined();
      expect(electronViews.info('p0'), 'a tab that nobody used goes').toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes over a tab with an open sign-in window', () => {
    electronViews.ensure('a', state());
    openPopup(views[0]!.webContents);
    fill(8);
    expect(electronViews.info('a'), 'the tab with the sign-in stays').toBeDefined();
  });
});

describe('ElectronViews: a crash and an open dialog of the page', () => {
  const dialogEvents = () => events.flatMap((event) => (event.type === 'dialog' ? [event.open] : []));
  async function dialogOpen(): Promise<FakeContents> {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    await electronViews.page('a');
    contents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' });
    return contents;
  }

  it('clears the crash when a page is there again, the error page included, and not for a frame', () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    const crashed = () => electronViews.info('a')?.crashed;
    contents.emit('render-process-gone');
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://x.test/', false);
    expect(crashed(), 'a frame that fails').toBe(true);
    contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://a.test/file.zip', true);
    expect(crashed(), 'an address that turns into a download').toBe(true);
    electronViews.onEvent((event) => event.type === 'navigated' && expect(crashed(), 'when the module hears of the page').toBe(false));
    contents.emit('did-navigate', {}, 'https://a.test/');
    expect(crashed(), 'after Reload').toBe(false);
    contents.emit('render-process-gone');
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://a.test/', true);
    expect(crashed(), 'after a Reload that fails').toBe(false);
  });

  it('knows a dialog after the debugger has gone, until the user answers it', async () => {
    const contents = await dialogOpen();
    electronViews.detach('a');
    await settled();
    expect(dialogEvents(), 'the dialog is still there').toEqual([true]);
    await expect(electronViews.page('a'), 'an agent that comes meanwhile').rejects.toThrow('a confirm dialog is open; the user must answer it');
    expect(contents.executeJavaScriptInIsolatedWorld, 'the question to the page').toHaveBeenCalledWith(1_001, [{ code: '0' }]);
    contents.runs();
    await settled();
    expect(dialogEvents(), 'the page runs again').toEqual([true, false]);
    await expect(electronViews.page('a'), 'the page is open to agents').resolves.toBeDefined();
  });

  it('does not take an earlier answer for the answer of a later dialog', async () => {
    const contents = await dialogOpen();
    electronViews.detach('a');
    const first = contents.runs;
    contents.emit('did-navigate', {}, 'https://a.test/next');
    await electronViews.page('a');
    contents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Next' });
    first();
    await settled();
    expect(dialogEvents(), 'the second dialog is open').toEqual([true, false, true]);
  });

  it.each([
    ['the debugger tells of the answer', (contents: FakeContents) => void contents.debugger.emit('message', {}, 'Page.javascriptDialogClosed', {})],
    ['the page crashes', (contents: FakeContents) => void contents.emit('render-process-gone')],
    ['the tab goes elsewhere', (contents: FakeContents) => void contents.emit('did-navigate', {}, 'https://a.test/')],
    ['the view is removed', () => electronViews.destroy('a')],
  ])('ends the dialog once when %s', async (_when, end) => {
    const contents = await dialogOpen();
    end(contents);
    contents.emit('did-navigate', {}, 'https://a.test/');
    expect(dialogEvents(), 'one end').toEqual([true, false]);
    expect(contents.executeJavaScriptInIsolatedWorld, 'nothing left to ask the page').not.toHaveBeenCalled();
  });
});

describe('ElectronViews: the start of a view', () => {
  it('attaches the debugger to a live tab before its first load, and not to the others', () => {
    electronViews.ensure('a', state({ observe: 'live' }));
    const contents = views[0]!.webContents;
    expect(contents.debugger.sendCommand.mock.invocationCallOrder[0], 'the first command goes out before the load').toBeLessThan(contents.loadURL.mock.invocationCallOrder[0]!);
    electronViews.ensure('b', state({ observe: 'on-demand' }));
    electronViews.ensure('c', state({ observe: 'off' }));
    expect(views.map((view) => view.webContents.debugger.attached), 'attached').toEqual([true, false, false]);
  });

  it('lets the call that makes a view, and the ones after it, wait for the first load, but not without end', async () => {
    vi.useFakeTimers();
    loadsEnd = false;
    try {
      electronViews.setStateSource(() => state());
      let answered = 0;
      const read = (leafId: string) => void electronViews.page(leafId).then(() => answered++);
      read('a');
      read('a');
      await vi.advanceTimersByTimeAsync(9_000);
      expect(answered, 'while the page loads').toBe(0);
      views[0]!.webContents.emit('did-stop-loading');
      await vi.advanceTimersByTimeAsync(0);
      expect(answered, 'the page is there').toBe(2);
      read('a');
      await vi.advanceTimersByTimeAsync(0);
      expect(answered, 'a later load of the page holds no call').toBe(3);
      read('b');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(answered, 'a page that never stops loading').toBe(4);
      const gone = expect(electronViews.page('c'), 'a tab that is removed meanwhile').rejects.toThrow('no browser tab c');
      electronViews.destroy('c');
      views[2]!.webContents.emit('destroyed');
      await gone;
    } finally {
      loadsEnd = true;
      vi.useRealTimers();
    }
  });
});

describe('ElectronViews: extension hooks', () => {
  interface Recorded {
    readonly hooks: ExtensionSessionHooks;
    readonly calls: string[];
    readonly requests: { service: string; facts: ExtensionRequestFacts }[];
    readonly frames: { service: string; url: string; redirect: boolean }[];
    prepared: { service: string; session: unknown }[];
    releasePrepare(): void;
    verdict: 'allow' | 'block' | 'not_extension' | 'throw';
    frameAnswer: boolean;
    frameCount: number;
  }

  /** Hooks that record every call; `prepare` stays pending until `releasePrepare` when `hold` is set. */
  function recordingHooks(hold = false): Recorded {
    let release: () => void = () => undefined;
    const gate = hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
    const recorded: Recorded = {
      calls: [],
      requests: [],
      frames: [],
      prepared: [],
      releasePrepare: () => release(),
      verdict: 'not_extension',
      frameAnswer: false,
      frameCount: 0,
      hooks: {
        prepare: async (service, session) => {
          recorded.calls.push(`prepare ${service}`);
          recorded.prepared.push({ service, session });
          await gate;
        },
        tabCreated: (service, leafId, contents) => void recorded.calls.push(`created ${service} ${leafId} ${(contents as unknown as FakeContents).id}`),
        tabFocused: (contents) => void recorded.calls.push(`focused ${(contents as unknown as FakeContents).id}`),
        tabDestroyed: (contents) => void recorded.calls.push(`destroyed ${(contents as unknown as FakeContents).id}`),
        extensionFrame: (service, url, redirect) => {
          recorded.frames.push({ service, url, redirect });
          return recorded.frameAnswer;
        },
        request: (service, facts) => {
          recorded.requests.push({ service, facts });
          if (recorded.verdict === 'throw') throw new Error('the host failed');
          return recorded.verdict;
        },
        extensionFrames: () => recorded.frameCount,
      },
    };
    return recorded;
  }

  const beforeRequest = (service = 'persist:web') => sessions.get(service)!.handlers['beforeRequest'] as (details: object, callback: (answer: { cancel: boolean }) => void) => void;
  const requestCancelled = (details: object, service?: string): boolean => {
    let cancelled: boolean | undefined;
    beforeRequest(service)(details, (answer) => (cancelled = answer.cancel));
    return cancelled as boolean;
  };

  it('prepares each service once, when its session is created, and passes the service and the session', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ service: 'web' }));
    electronViews.ensure('b', state({ service: 'web' }));
    electronViews.ensure('c', state({ service: 'jira' }));
    expect(recorded.prepared.map((call) => call.service), 'one prepare per service').toEqual(['web', 'jira']);
    expect(recorded.prepared[0]!.session, 'the session of the partition').toBe(sessions.get('persist:web'));
  });

  it('loads the first address and announces the tab only after prepare has resolved, the announcement first', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    contents.loadURL.mockImplementationOnce(async (url: string) => {
      recorded.calls.push(`load ${url}`);
    });
    await settled();
    expect(contents.loads, 'nothing loads while prepare is pending').toEqual([]);
    expect(recorded.calls, 'the tab is not announced yet').toEqual(['prepare web']);
    recorded.releasePrepare();
    await settled();
    expect(recorded.calls, 'announced, then loaded').toEqual(['prepare web', `created web a ${contents.id}`, 'load https://a.test/']);
  });

  it('restores the history after prepare has resolved, not before', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ history: { index: 0, entries: [{ url: 'https://a.test/', title: 'A' }] } }));
    await settled();
    expect(views[0]!.webContents.navigationHistory.restore, 'not restored while pending').not.toHaveBeenCalled();
    recorded.releasePrepare();
    await settled();
    expect(views[0]!.webContents.navigationHistory.restore, 'restored after').toHaveBeenCalledTimes(1);
  });

  it('announces a blank tab too, without loading it', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ url: 'about:blank' }));
    await settled();
    expect(recorded.calls, 'announced').toEqual(['prepare web', `created web a ${views[0]!.webContents.id}`]);
    expect(views[0]!.webContents.loads, 'not loaded').toEqual([]);
  });

  it('makes an explicit load wait for prepare, so the first page never loads without the extensions', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ url: 'about:blank' }));
    const loading = electronViews.load('a', 'https://b.test/');
    await settled();
    expect(views[0]!.webContents.loads, 'waiting').toEqual([]);
    recorded.releasePrepare();
    await loading;
    expect(views[0]!.webContents.loads, 'loaded after').toEqual(['https://b.test/']);
  });

  it('checks a waiting call at the load boundary before sending its URL', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ url: 'about:blank' }));
    let allowed = true;
    const check = vi.fn(() => { if (!allowed) throw new Error('call ended'); });
    const loading = electronViews.load('a', 'https://b.test/', check).catch((error: Error) => error.message);
    await settled();
    expect(check, 'permission is not written during preparation').not.toHaveBeenCalled();
    allowed = false;
    recorded.releasePrepare();
    expect(await loading).toBe('call ended');
    expect(views[0]!.webContents.loads, 'the cancelled address never loads').toEqual([]);
    await electronViews.load('a', 'https://user.test/');
    expect(views[0]!.webContents.loads, 'a user load needs no call check').toEqual(['https://user.test/']);
  });

  it('still loads when prepare fails, and when announcing the tab fails', async () => {
    const failing: ExtensionSessionHooks = { ...recordingHooks().hooks, prepare: () => Promise.reject(new Error('no extensions')), tabCreated: () => { throw new Error('no bridge'); } };
    electronViews.setExtensionHooks(failing);
    electronViews.ensure('a', state());
    await settled();
    expect(views[0]!.webContents.loads, 'the page loads without extensions').toEqual(['https://a.test/']);
    const throwing: ExtensionSessionHooks = { ...failing, prepare: () => { throw new Error('synchronous failure'); } };
    electronViews.setExtensionHooks(throwing);
    electronViews.ensure('b', state({ service: 'jira', url: 'https://acme.atlassian.net/' }));
    await settled();
    expect(views[1]!.webContents.loads, 'also after a synchronous failure').toEqual(['https://acme.atlassian.net/']);
  });

  it('does not reject an explicit load when the start of a view that waited for prepare throws', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    views[0]!.webContents.loadURL.mockImplementationOnce(() => {
      throw new Error('the contents went away');
    });
    recorded.releasePrepare();
    await expect(electronViews.load('a', 'https://b.test/'), 'the load that waited for the start').resolves.toBeUndefined();
    expect(views[0]!.webContents.loads, 'the explicit load went through').toEqual(['https://b.test/']);
  });

  it('steps back after the stored history was restored when the first load had to wait for prepare', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ history: { index: 1, entries: [{ url: 'https://a.test/', title: 'A' }, { url: 'https://a.test/b', title: 'B' }] } }));
    electronViews.history('a', 'back');
    await settled();
    expect(trace, 'neither the restore nor the step ran while prepare is pending').toEqual([]);
    recorded.releasePrepare();
    await settled();
    expect(trace, 'the history is restored, then the step is made once').toEqual(['restore', 'zoom', 'back']);
  });

  it('stops after the first load has started and not before it', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    electronViews.history('a', 'stop');
    recorded.releasePrepare();
    await settled();
    expect(trace, 'the load first, then the stop').toEqual(['load', 'zoom', 'stop']);
  });

  it('does not turn the failure of a queued history action into an unhandled rejection', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    const goBack = views[0]!.webContents.navigationHistory.goBack;
    goBack.mockImplementationOnce(() => {
      throw new Error('the contents went away');
    });
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      electronViews.history('a', 'back');
      recorded.releasePrepare();
      await settled();
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(goBack, 'the queued step was tried').toHaveBeenCalledTimes(1);
    expect(unhandled, 'no unhandled rejection').toEqual([]);
  });

  it('runs a history action of a started view at once', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    await settled();
    trace.length = 0;
    electronViews.history('a', 'stop');
    expect(trace, 'no waiting for a view that started').toEqual(['stop']);
  });

  it('drops a history action of a view that was destroyed or replaced before its start', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    views[0]!.webContents.close = vi.fn();
    electronViews.history('a', 'stop');
    electronViews.destroy('a');
    electronViews.ensure('a', state());
    electronViews.history('a', 'reload');
    views[1]!.webContents.destroyed = true;
    recorded.releasePrepare();
    await settled();
    expect(views[0]!.webContents.destroyed, 'the first contents were not marked destroyed, so only the replacement tells them apart').toBe(false);
    expect(views[0]!.webContents.stop, 'the stop of the replaced view').not.toHaveBeenCalled();
    expect(views[1]!.webContents.reload, 'the reload of contents that are gone').not.toHaveBeenCalled();
  });

  it('starts at once, in one turn, when the service is prepared already or no host is set', async () => {
    electronViews.ensure('a', state());
    expect(trace, 'without a host the first load and the zoom come straight away, the load first').toEqual(['load', 'zoom']);
    trace.length = 0;
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('b', state({ service: 'jira', url: 'https://acme.atlassian.net/' }));
    expect(trace, 'the first view of a service with a host waits').toEqual([]);
    await settled();
    trace.length = 0;
    electronViews.ensure('c', state({ service: 'jira', url: 'https://acme.atlassian.net/c' }));
    expect(trace, 'the next view of the prepared service starts at once').toEqual(['load', 'zoom']);
    expect(recorded.calls.filter((call) => call.startsWith('created')), 'both were announced').toHaveLength(2);
  });

  it('applies the stored zoom after the first address or the history was handed to the contents', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ zoom: 1.5 }));
    expect(views[0]!.webContents.zoom, 'not applied while prepare is pending').toBe(1);
    recorded.releasePrepare();
    await settled();
    expect(trace, 'load, then zoom').toEqual(['load', 'zoom']);
    expect(views[0]!.webContents.zoom, 'the stored zoom').toBe(1.5);
  });

  it('applies a zoom that was set while prepare was pending, not the zoom of the stored state', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ zoom: 1 }));
    electronViews.zoom('a', 1.5);
    recorded.releasePrepare();
    await settled();
    expect(views[0]!.webContents.zooms.at(-1), 'the last factor given to the contents').toBe(1.5);
    expect(trace.at(-1), 'the zoom came after the first load').toBe('zoom');
    expect(trace, 'the load is in between').toContain('load');
  });

  it('starts the load of a view that started in the same turn, without a wait', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ url: 'about:blank' }));
    await settled();
    const loading = electronViews.load('a', 'https://b.test/');
    expect(views[0]!.webContents.loadURL, 'called before the first await of the caller').toHaveBeenCalledTimes(1);
    await loading;
    expect(views[0]!.webContents.loads, 'the explicit load').toEqual(['https://b.test/']);
  });

  it('refuses an explicit load of a view that is gone when prepare settles, and calls nothing on its contents', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('removed', state({ url: 'about:blank' }));
    electronViews.ensure('replaced', state({ url: 'about:blank' }));
    electronViews.ensure('closed', state({ url: 'about:blank' }));
    const [removed, replaced, closed] = views.map((view) => view.webContents);
    const results = Promise.allSettled([electronViews.load('removed', 'https://b.test/'), electronViews.load('replaced', 'https://b.test/'), electronViews.load('closed', 'https://b.test/')]);
    electronViews.destroy('removed');
    replaced!.close = vi.fn();
    electronViews.destroy('replaced');
    electronViews.ensure('replaced', state({ url: 'about:blank' }));
    closed!.destroyed = true;
    recorded.releasePrepare();
    const settledLoads = await results;
    expect(
      settledLoads.map((result) => (result.status === 'rejected' ? (result.reason as Error).message : 'loaded')),
      'the view was removed, replaced by another one, or its contents are gone',
    ).toEqual(['no browser tab removed', 'no browser tab replaced', 'no browser tab closed']);
    for (const contents of [removed!, replaced!, closed!]) {
      expect(contents.loadURL, 'no load on the old contents').not.toHaveBeenCalled();
      expect(contents.listenerCount('did-stop-loading'), 'no wait for a load that never started').toBe(0);
    }
  });

  describe('when the host never finishes preparing', () => {
    it('goes on without extensions after the time allowed, announcing the tab and loading the first address', async () => {
      vi.useFakeTimers();
      try {
        const recorded = recordingHooks(true);
        electronViews.setExtensionHooks(recorded.hooks);
        electronViews.ensure('a', state());
        const loading = electronViews.load('a', 'https://b.test/');
        await vi.advanceTimersByTimeAsync(9_999);
        expect(views[0]!.webContents.loads, 'still waiting 1 ms before 10 s have passed').toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await loading;
        expect(views[0]!.webContents.loads, 'the stored address, then the explicit load').toEqual(['https://a.test/', 'https://b.test/']);
        expect(recorded.calls, 'the tab was announced').toContain(`created web a ${views[0]!.webContents.id}`);
        electronViews.ensure('b', state());
        expect(views[1]!.webContents.loads, 'a view of the service after the limit starts at once').toEqual(['https://a.test/']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves no timer behind when the host prepares in time, and when it fails', async () => {
      vi.useFakeTimers();
      try {
        const recorded = recordingHooks();
        electronViews.setExtensionHooks(recorded.hooks);
        electronViews.ensure('a', state());
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount(), 'no timer after a host that prepared').toBe(0);
        electronViews.setExtensionHooks({ ...recorded.hooks, prepare: () => Promise.reject(new Error('no extensions')) });
        electronViews.ensure('b', state({ service: 'jira', url: 'https://acme.atlassian.net/' }));
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount(), 'no timer after a host that failed').toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('does nothing for a view that was destroyed before prepare resolved', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    electronViews.destroy('a');
    recorded.releasePrepare();
    await settled();
    expect(recorded.calls, 'no announcement and no removal for a tab never announced').toEqual(['prepare web']);
    expect(views[0]!.webContents.loads, 'never loaded').toEqual([]);
  });

  it('does not announce or load a view that a new view for the same leaf replaced while its contents were still closing', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    views[0]!.webContents.close = vi.fn();
    electronViews.destroy('a');
    electronViews.ensure('a', state({ url: 'https://b.test/' }));
    recorded.releasePrepare();
    await settled();
    expect(recorded.calls, 'only the new view is announced').toEqual(['prepare web', `created web a ${views[1]!.webContents.id}`]);
    expect(views[0]!.webContents.loads, 'the replaced view never loaded').toEqual([]);
    expect(views[1]!.webContents.loads, 'the new view loaded its address').toEqual(['https://b.test/']);
  });

  it('does not announce or load a view whose contents are gone before prepare resolves, although the view is still recorded', async () => {
    const recorded = recordingHooks(true);
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    views[0]!.webContents.destroyed = true;
    recorded.releasePrepare();
    await settled();
    expect(recorded.calls, 'no announcement').toEqual(['prepare web']);
    expect(views[0]!.webContents.loads, 'never loaded').toEqual([]);
  });

  it('tells the host about focus of an announced tab, and about no blur', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents;
    contents.emit('focus');
    expect(recorded.calls.filter((call) => call.startsWith('focused')), 'no focus call before the announcement').toEqual([]);
    await settled();
    contents.emit('focus');
    contents.emit('blur');
    expect(recorded.calls.filter((call) => call.startsWith('focused')), 'one focus call').toEqual([`focused ${contents.id}`]);
    expect(events.filter((event) => event.type === 'focus'), 'the tab events are unchanged').toHaveLength(3);
  });

  it('tells the host about the view that the live limit evicts', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    for (let index = 0; index < 8; index++) electronViews.ensure(`p${index}`, state());
    await settled();
    electronViews.ensure('extra', state());
    expect(recorded.calls.filter((call) => call.startsWith('destroyed')), 'the oldest view was removed').toEqual([`destroyed ${views[0]!.webContents.id}`]);
  });

  it('tells the host before the contents close, and not twice', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    await settled();
    const contents = views[0]!.webContents;
    contents.close.mockImplementationOnce(() => {
      recorded.calls.push('close');
      contents.destroyed = true;
    });
    electronViews.destroy('a');
    electronViews.destroy('a');
    expect(recorded.calls.slice(-2), 'removed, then closed').toEqual([`destroyed ${contents.id}`, 'close']);
    expect(recorded.calls.filter((call) => call.startsWith('destroyed')), 'once').toHaveLength(1);
  });

  it('removes announced tabs on dispose and skips contents that are gone already', async () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    electronViews.ensure('b', state());
    await settled();
    views[1]!.webContents.destroyed = true;
    electronViews.dispose();
    expect(recorded.calls.filter((call) => call.startsWith('destroyed')), 'only the live contents').toEqual([`destroyed ${views[0]!.webContents.id}`]);
  });

  it('lets the hook decide a request: allow overrides a refusing tab policy and block overrides an allowing one', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    electronViews.setRequestPolicy((_leafId, url) => !url.includes('policy-refused'));
    const id = views[0]!.webContents.id;
    recorded.verdict = 'allow';
    expect(requestCancelled({ webContentsId: id, url: 'https://policy-refused.test/x' }), 'allowed by the hook').toBe(false);
    recorded.verdict = 'block';
    expect(requestCancelled({ webContentsId: id, url: 'https://good.test/x' }), 'blocked by the hook').toBe(true);
    recorded.verdict = 'not_extension';
    expect(requestCancelled({ webContentsId: id, url: 'https://policy-refused.test/x' }), 'policy refuses').toBe(true);
    expect(requestCancelled({ webContentsId: id, url: 'https://good.test/x' }), 'policy allows').toBe(false);
  });

  it('blocks a request when the hook throws', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    recorded.verdict = 'throw';
    expect(requestCancelled({ webContentsId: views[0]!.webContents.id, url: 'https://good.test/x' }), 'a failing host blocks').toBe(true);
    expect(requestCancelled({ webContentsId: -1, url: 'https://good.test/x' }), 'also a request of no tab').toBe(true);
  });

  it('gives the hook the service and the facts of the request, leaving out what the request does not have', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ service: 'jira', url: 'https://acme.atlassian.net/' }));
    const contents = views[0]!.webContents;
    contents.url = 'https://acme.atlassian.net/browse/A-1';
    requestCancelled(
      { webContentsId: contents.id, url: 'https://api.test/x', initiatorOrigin: 'chrome-extension://abc', frame: { origin: 'chrome-extension://abc' }, webContents: contents },
      'persist:jira',
    );
    requestCancelled({ webContentsId: 999, url: 'https://worker.test/x' }, 'persist:jira');
    expect(recorded.requests[0], 'a tab request with every fact').toEqual({
      service: 'jira',
      facts: { url: 'https://api.test/x', initiatorOrigin: 'chrome-extension://abc', frameOrigin: 'chrome-extension://abc', contentsUrl: 'https://acme.atlassian.net/browse/A-1', fromTab: true },
    });
    expect(recorded.requests[1], 'a request of no known tab with only what it has').toEqual({ service: 'jira', facts: { url: 'https://worker.test/x', fromTab: false } });
  });

  it('reads nothing of the frame or the contents of a request while no host is set', () => {
    electronViews.ensure('a', state());
    const reads: string[] = [];
    const details = {
      webContentsId: views[0]!.webContents.id,
      url: 'https://good.test/x',
      get initiatorOrigin() {
        reads.push('initiatorOrigin');
        return 'https://good.test';
      },
      get frame() {
        reads.push('frame');
        return { origin: 'https://good.test' };
      },
      get webContents() {
        reads.push('webContents');
        return views[0]!.webContents;
      },
    };
    expect(requestCancelled(details), 'the tab policy decides').toBe(false);
    expect(reads, 'nothing was read').toEqual([]);
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    requestCancelled(details);
    expect([...new Set(reads)].sort(), 'a host gets the frame, the contents and the initiator').toEqual(['frame', 'initiatorOrigin', 'webContents']);
  });

  it('reads the facts of a request whose frame or contents are gone as absent', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    const frame = {
      get origin(): string {
        throw new Error('Render frame was disposed');
      },
    };
    const goneContents = { isDestroyed: () => true, getURL: () => 'https://stale.test/' };
    requestCancelled({ webContentsId: views[0]!.webContents.id, url: 'https://x.test/', frame, webContents: goneContents });
    requestCancelled({ webContentsId: views[0]!.webContents.id, url: 'https://y.test/', frame: null });
    expect(recorded.requests.map((request) => request.facts), 'no frame origin, no contents URL').toEqual([
      { url: 'https://x.test/', fromTab: true },
      { url: 'https://y.test/', fromTab: true },
    ]);
  });

  it('asks the hook about sub-frames of extension pages in a tab, with the service of the tab', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state({ service: 'web' }));
    const contents = views[0]!.webContents;
    const navigation = { url: 'chrome-extension://0f0e0d0c/menu.html', isMainFrame: false, preventDefault: vi.fn() };
    contents.emit('will-frame-navigate', navigation);
    expect(navigation.preventDefault, 'refused while the hook says no').toHaveBeenCalled();
    recorded.frameAnswer = true;
    const allowed = { url: 'chrome-extension://0f0e0d0c/menu.html', isMainFrame: false, preventDefault: vi.fn() };
    contents.emit('will-redirect', allowed);
    expect(allowed.preventDefault, 'allowed when the hook says yes').not.toHaveBeenCalled();
    expect(recorded.frames, 'service and step').toEqual([
      { service: 'web', url: 'chrome-extension://0f0e0d0c/menu.html', redirect: false },
      { service: 'web', url: 'chrome-extension://0f0e0d0c/menu.html', redirect: true },
    ]);
  });

  it('refuses a sub-frame of an extension page with the default hooks', () => {
    electronViews.ensure('a', state());
    const navigation = { url: 'chrome-extension://0f0e0d0c/menu.html', isMainFrame: false, preventDefault: vi.fn() };
    views[0]!.webContents.emit('will-frame-navigate', navigation);
    expect(navigation.preventDefault, 'no extension frame without a host').toHaveBeenCalled();
  });

  it('counts the extension frames of a tab through the hook, and 0 for a leaf without a view', () => {
    const recorded = recordingHooks();
    electronViews.setExtensionHooks(recorded.hooks);
    electronViews.ensure('a', state());
    recorded.frameCount = 3;
    expect(electronViews.extensionFrames('a'), 'the hook count').toBe(3);
    expect(electronViews.extensionFrames('missing'), 'no view').toBe(0);
    views[0]!.webContents.destroyed = true;
    expect(electronViews.extensionFrames('a'), 'contents that are destroyed, the view still listed').toBe(0);
    electronViews.destroy('a');
    expect(electronViews.extensionFrames('a'), 'destroyed view').toBe(0);
  });

  it('counts the extension frames of the frame tree with the default hooks', () => {
    electronViews.ensure('a', state());
    const contents = views[0]!.webContents as unknown as { mainFrame?: unknown };
    contents.mainFrame = { framesInSubtree: [{ origin: 'https://a.test', url: 'https://a.test/' }, { origin: 'chrome-extension://abc', url: 'chrome-extension://abc/menu.html' }] };
    expect(electronViews.extensionFrames('a'), 'one extension frame').toBe(1);
  });

  it('reports the id of the web contents with the tab info', () => {
    electronViews.ensure('a', state());
    expect(electronViews.info('a')?.contentsId, 'the contents id').toBe(views[0]!.webContents.id);
  });

  it('owns the contents that the host adopts, and nothing else', () => {
    const adopted = new FakeContents();
    expect(electronViews.owns(adopted), 'before').toBe(false);
    electronViews.adopt(adopted);
    expect(electronViews.owns(adopted), 'after').toBe(true);
    expect(electronViews.owns(new FakeContents()), 'another contents').toBe(false);
  });
});

it('reloads the focused browser tab for Cmd+R', async () => {
  electronViews.ensure('a', state());
  electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
  await settled();
  const contents = views[0]!.webContents;
  expect(press(contents, chord({ key: 'r' })), 'the app reload accelerator is consumed').toBe(true);
  expect(contents.reload, 'the focused page reloads').toHaveBeenCalledTimes(1);
  expect(main.webContents.reload, 'the app window retains its drafts').not.toHaveBeenCalled();
});

it('releases browser suspension when the app frame navigates', async () => {
  electronViews.ensure('a', state());
  electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
  await electronViews.suspend();
  main.webContents.emit('did-start-navigation', {}, 'app://window', false, false);
  expect(views[0]!.visible, 'subframe navigation preserves the overlay suspension').toBe(false);
  main.webContents.emit('did-start-navigation', {}, 'app://window', false, true);
  expect(views[0]!.visible, 'the replacement app frame can show its browser view').toBe(true);
});

it('parks the old page placements before resuming after a crash', async () => {
  electronViews.ensure('a', state());
  electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
  await electronViews.suspend();
  electronViews.clearPlacements();
  electronViews.resume();
  expect(main.children.has(views[0]!), 'old page has no visible slot').toBe(false);
  electronViews.place('a', { x: 1, y: 2, width: 30, height: 40 }, true);
  expect(views[0]!.visible, 'new page places a visible tab').toBe(true);
});

it('discards a suspension capture that finishes after page recovery', async () => {
  electronViews.ensure('a', state());
  const bounds = { x: 1, y: 2, width: 30, height: 40 };
  electronViews.place('a', bounds, true);
  let finish = (): void => {};
  const capture = vi.spyOn(electronViews, 'visibleViews').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([{ leafId: 'a', bounds }]); }));
  try {
    const pending = electronViews.suspend();
    electronViews.clearPlacements(); electronViews.resume();
    electronViews.place('a', bounds, true);
    finish(); await pending;
    expect(views[0]!.visible, 'old capture cannot hide the recovered page').toBe(true);
  } finally { capture.mockRestore(); }
});
