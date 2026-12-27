import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const state = vi.hoisted(() => ({
  options: undefined as Record<string, unknown> | undefined,
  openHandler: undefined as ((details: { url: string }) => { action: string }) | undefined,
  contentsListeners: new Map<string, (event: { preventDefault: () => void }) => void>(),
  windowListeners: new Map<string, (event: { preventDefault: () => void }) => void>(),
  permissionRequest: undefined as ((a: unknown, b: unknown, cb: (granted: boolean) => void) => void) | undefined,
  permissionCheck: undefined as (() => boolean) | undefined,
  loaded: [] as string[],
  /** What the next loads do; a load without an entry succeeds. */
  loads: [] as (() => Promise<void>)[],
  openExternal: vi.fn(),
  packaged: true,
  messageBox: vi.fn(async (_window: unknown, _options: { buttons: string[]; cancelId: number; detail: string }) => ({ response: 1 })),
  quit: vi.fn(),
}));

vi.mock('electron', () => ({
  dialog: { showMessageBox: state.messageBox, showErrorBox: vi.fn() },
  app: {
    quit: state.quit,
    get isPackaged() {
      return state.packaged;
    },
  },
  shell: { openExternal: state.openExternal },
  BrowserWindow: class {
    constructor(options: Record<string, unknown>) {
      state.options = options;
    }
    on(name: string, listener: (event: { preventDefault: () => void }) => void) {
      state.windowListeners.set(name, listener);
    }
    once(name: string, listener: () => void) { state.windowListeners.set(name, listener); }
    show() {}
    loadFile(path: string) {
      state.loaded.push(`file:${path}`);
      return state.loads.shift()?.();
    }
    loadURL(url: string) {
      state.loaded.push(`url:${url}`);
    }
    webContents = {
      session: {
        setPermissionRequestHandler: (handler: typeof state.permissionRequest) => (state.permissionRequest = handler),
        setPermissionCheckHandler: (handler: typeof state.permissionCheck) => (state.permissionCheck = handler),
      },
      setWindowOpenHandler: (handler: typeof state.openHandler) => (state.openHandler = handler),
      on: (name: string, listener: (event: { preventDefault: () => void }) => void) => state.contentsListeners.set(name, listener),
    };
  },
}));

const { createMainWindow, isAppFrameUrl } = await import('./window');

beforeEach(() => {
  state.options = undefined;
  state.openHandler = undefined;
  state.contentsListeners.clear();
  state.windowListeners.clear();
  state.loaded.length = 0;
  state.loads.length = 0;
  state.openExternal.mockClear();
  state.packaged = true;
  state.messageBox.mockClear();
  state.quit.mockClear();
  delete process.env['ELECTRON_RENDERER_URL'];
});

describe('createMainWindow: DevTools', () => {
  it('turns the DevTools of the app window off in a packaged build and on in development', () => {
    createMainWindow({ show: false });
    expect((state.options?.['webPreferences'] as { devTools: boolean }).devTools, 'packaged').toBe(false);
    state.packaged = false;
    createMainWindow({ show: false });
    expect((state.options?.['webPreferences'] as { devTools: boolean }).devTools, 'development').toBe(true);
  });
});

describe('createMainWindow', () => {
  it('creates a sandboxed, isolated window with the preload and no Node', () => {
    createMainWindow({ show: false });
    expect(state.options?.['webPreferences'], 'web preferences').toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false });
    expect(String((state.options?.['webPreferences'] as { preload: string }).preload), 'preload path').toMatch(/preload[\\/]index\.cjs$/);
  });

  it('denies window.open and opens web links in the browser only', () => {
    createMainWindow({ show: false });
    expect(state.openHandler?.({ url: 'https://example.com/x' }), 'web link').toEqual({ action: 'deny' });
    expect(state.openExternal, 'web link goes to the browser').toHaveBeenCalledWith('https://example.com/x');
    state.openExternal.mockClear();
    expect(state.openHandler?.({ url: 'file:///etc/passwd' }), 'file url').toEqual({ action: 'deny' });
    expect(state.openExternal, 'file url is not opened').not.toHaveBeenCalled();
  });

  it('cancels every navigation of the window', () => {
    createMainWindow({ show: false });
    const event = { preventDefault: vi.fn() };
    state.contentsListeners.get('will-navigate')?.(event);
    expect(event.preventDefault, 'navigation cancelled').toHaveBeenCalled();
  });

  it('denies every web permission', () => {
    createMainWindow({ show: false });
    const callback = vi.fn();
    state.permissionRequest?.({}, 'notifications', callback);
    expect(callback, 'request answer').toHaveBeenCalledWith(false);
    expect(state.permissionCheck?.(), 'check answer').toBe(false);
  });

  it('opens with the title it is given and keeps it against the page title', () => {
    createMainWindow({ show: false, title: 'Work · Agide' });
    const event = { preventDefault: vi.fn() };
    state.windowListeners.get('page-title-updated')?.(event);
    expect(state.options?.['title'], 'the window opens with the given title').toBe('Work · Agide');
    expect(event.preventDefault, 'page title does not replace it').toHaveBeenCalled();
  });

  it('opens with the app name and keeps it against the page title when no title is given', () => {
    createMainWindow({ show: false });
    const event = { preventDefault: vi.fn() };
    state.windowListeners.get('page-title-updated')?.(event);
    expect(state.options?.['title'], 'the window opens with the app name when no title is given').toBe('Agide');
    expect(event.preventDefault, 'page title does not replace it').toHaveBeenCalled();
  });

  it('loads the built page, or the dev server when unpackaged', () => {
    createMainWindow({ show: false });
    expect(state.loaded[0], 'built page').toMatch(/^file:.*renderer[\\/]index\.html$/);
    state.packaged = false;
    process.env['ELECTRON_RENDERER_URL'] = 'http://localhost:5173';
    createMainWindow({ show: false });
    expect(state.loaded[1], 'dev server').toBe('url:http://localhost:5173');
  });
});

describe('isAppFrameUrl', () => {
  it('trusts the dev server only in an unpackaged app', () => {
    process.env['ELECTRON_RENDERER_URL'] = 'http://localhost:5173';
    state.packaged = true;
    expect(isAppFrameUrl('http://localhost:5173/'), 'packaged app ignores the dev server').toBe(false);
    state.packaged = false;
    expect(isAppFrameUrl('http://localhost:5173/'), 'unpackaged app trusts it').toBe(true);
    expect(isAppFrameUrl('http://localhost:9999/'), 'other origin').toBe(false);
  });
});

it('reloads the app page after its renderer ends unexpectedly', async () => {
  createMainWindow({ show: false });
  const listener = state.contentsListeners.get('render-process-gone') as unknown as ((event: object, details: { reason: string }) => void) | undefined;
  listener?.({}, { reason: 'crashed' });
  await Promise.resolve();
  expect(state.loaded.length, 'crashed renderer loads the app page again').toBe(2);
});

it('ignores a clean renderer exit and a crash during shutdown', () => {
  for (const closing of [false, true]) {
    createMainWindow({ show: false, closing: () => closing });
    const count = state.loaded.length;
    const listener = state.contentsListeners.get('render-process-gone') as unknown as (event: object, details: { reason: string }) => void;
    listener({}, { reason: closing ? 'crashed' : 'clean-exit' });
    expect(state.loaded.length, 'intentional shutdown never reloads').toBe(count);
  }
});

it('offers a choice once for repeated crashes and honors Quit', async () => {
  createMainWindow({ show: true });
  const listener = state.contentsListeners.get('render-process-gone') as unknown as (event: object, details: { reason: string }) => void;
  listener({}, { reason: 'crashed' });
  listener({}, { reason: 'crashed' });
  listener({}, { reason: 'crashed' });
  await Promise.resolve();
  expect(state.messageBox, 'one dialog while the choice is pending').toHaveBeenCalledOnce();
  expect(state.quit, 'Quit closes the application').toHaveBeenCalledOnce();
});

describe('the page process ends again after Reload', () => {
  const crash = (): void => (state.contentsListeners.get('render-process-gone') as unknown as (event: object, details: { reason: string }) => void)({}, { reason: 'crashed' });
  const settle = async (): Promise<void> => { for (let n = 0; n < 20; n++) await Promise.resolve(); };

  /** A window whose page crashed twice, so that the dialog asks; the user answers with `answers` and then with Quit. */
  const crashedTwice = async (answers: number[], loads: (() => Promise<void>)[]): Promise<void> => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    for (const response of answers) state.messageBox.mockResolvedValueOnce({ response });
    createMainWindow({ show: true });
    crash();
    await settle();
    state.loads.push(...loads);
    crash();
    await settle();
  };

  it.each([
    ['the load succeeds', async () => { crash(); }, /The page stopped again/],
    ['the load fails', async () => { crash(); throw new Error('ERR_FAILED (-2)'); }, /The page stopped again/],
    ['the load never ends', () => { queueMicrotask(crash); return new Promise<void>(() => {}); }, /The page stopped again/],
    ['the page cannot be loaded', async () => { throw new Error('ERR_FILE_NOT_FOUND (-6)'); }, /ERR_FILE_NOT_FOUND/],
  ])('asks again when %s', async (_name, load, reason) => {
    await crashedTwice([0], [load]);
    expect(state.messageBox, 'one more dialog, and none without an answer').toHaveBeenCalledTimes(2);
    expect(state.messageBox.mock.calls[1]?.[1].detail, 'the dialog gives the reason').toMatch(reason);
    expect(state.loaded, 'the start, the first reload and the answer load the page').toHaveLength(3);
    expect(state.quit, 'Quit ends the dialogs').toHaveBeenCalledOnce();
  });

  it('asks at the next crash soon after a reload that worked', async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    state.messageBox.mockImplementationOnce(async () => { vi.advanceTimersByTime(120_000); return { response: 0 }; });
    await crashedTwice([], []);
    expect(state.messageBox, 'the answer Reload shows the page').toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    crash();
    await settle();
    expect(state.messageBox, 'the page does not load by itself again and again').toHaveBeenCalledTimes(2);
  });

  it('gives Escape the answer that ends no session', async () => {
    await crashedTwice([], []);
    const options = state.messageBox.mock.calls[0]?.[1];
    expect(options?.buttons[options.cancelId], 'Escape reloads the page').toBe('Reload');
  });
});

const crash = (): void => (state.contentsListeners.get('render-process-gone') as unknown as (event: object, details: { reason: string }) => void)({}, { reason: 'crashed' });
const settle = async (): Promise<void> => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
it('ends each page lease before reloading, including repeated crashes', async () => {
  const cleanup = vi.fn(() => { expect(state.loaded.length, 'cleanup precedes recovery').toBeGreaterThan(0); });
  createMainWindow({ show: false, pageCleanup: [cleanup] });
  crash(); crash(); await settle();
  expect(cleanup, 'each dead page releases its leases').toHaveBeenCalledTimes(2);
});

it('does not ask when the first load is aborted by crash recovery', async () => {
  let fail = (_: Error): void => {};
  state.loads.push(() => new Promise((_resolve, reject) => { fail = reject; }));
  createMainWindow({ show: true }); crash();
  fail(new Error('ERR_ABORTED')); await settle();
  expect(state.loaded, 'recovery loads the page').toHaveLength(2);
  expect(state.messageBox, 'successful recovery needs no answer').not.toHaveBeenCalled();
});
it('never asks in a hidden run', async () => {
  state.loads.push(async () => { throw new Error('ERR_FILE_NOT_FOUND'); });
  createMainWindow({ show: false }); await settle();
  for (let n = 0; n < 4; n++) { crash(); await settle(); }
  expect(state.messageBox, 'dialog respects window lifecycle').not.toHaveBeenCalled();
});
it('loads nothing when the answer Reload comes after a quit', async () => {
  let closing = false; let answer = (_: { response: number }): void => {};
  state.messageBox.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  createMainWindow({ show: true, closing: () => closing }); await settle();
  crash(); await settle(); crash(); await settle();
  const before = state.loaded.length;
  closing = true; answer({ response: 0 }); await settle();
  expect(state.loaded.length, 'quit prevents reload').toBe(before);
});
it('asks nothing when a load fails in a quit or after the window closed', async () => {
  for (const end of ['quit', 'closed']) {
    let closing = false; let fail = (_: Error): void => {};
    state.loads.push(() => new Promise((_resolve, reject) => (fail = reject)));
    createMainWindow({ show: true, closing: () => closing });
    if (end === 'quit') closing = true; else state.windowListeners.get('closed')?.({ preventDefault() {} });
    fail(new Error('ERR_FAILED')); await settle();
  }
  expect(state.messageBox, 'dialog respects window lifecycle').not.toHaveBeenCalled();
});
it('asks no second time when the reload of the dialog fails in a quit', async () => {
  let closing = false; let fail = (_: Error): void => {};
  createMainWindow({ show: true, closing: () => closing }); await settle();
  state.messageBox.mockImplementationOnce(async () => ({ response: 0 }));
  crash(); await settle();
  state.loads.push(() => new Promise((_resolve, reject) => (fail = reject)));
  crash(); await settle();
  closing = true; fail(new Error('ERR_FAILED')); await settle();
  expect(state.messageBox, 'dialog respects window lifecycle').toHaveBeenCalledTimes(1);
});

it.each(['first', 'automatic'])('offers recovery after the %s load fails', async kind => {
  const failure = async (): Promise<void> => { throw new Error('ERR_FAILED'); };
  if (kind === 'first') state.loads.push(failure);
  createMainWindow({ show: true }); await settle();
  if (kind === 'automatic') { state.loads.push(failure); crash(); await settle(); }
  expect(state.messageBox, 'a failed load offers recovery').toHaveBeenCalledOnce();
});


it('ignores a failed automatic load after a successful newer reload', async () => {
  const old = Promise.withResolvers<void>();
  createMainWindow({ show: true });
  state.loads.push(() => old.promise);
  crash();
  state.messageBox.mockResolvedValueOnce({ response: 0 });
  crash();
  await settle();
  expect(state.loaded, 'the user reload completed').toHaveLength(3);
  old.reject(new Error('obsolete load'));
  await settle();
  expect(state.messageBox, 'obsolete rejection adds no dialog').toHaveBeenCalledOnce();
});


it('ignores the first load failure when crash recovery starts between rejection handlers', async () => {
  const first = Promise.withResolvers<void>();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  state.loads.push(() => first.promise);
  createMainWindow({ show: true });
  first.reject(new Error('ERR_ABORTED'));
  // The generation check runs before the crash, the initial failure handler after it.
  await Promise.resolve();
  crash();
  await settle();
  expect(state.loaded, 'the crash starts recovery').toHaveLength(2);
  expect(state.messageBox, 'the initial failure adds no recovery dialog').not.toHaveBeenCalled();
});

it('loads no file on demand that finds the built page by its own place', () => {
  // The bundler moves a file that is loaded on demand to `chunks/`, where the paths beside it lead nowhere.
  const root = join(import.meta.dirname);
  const sources = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts')).map((file) => join(root, file));
  const byPlace = sources.filter((file) => readFileSync(file, 'utf8').includes("join(import.meta.dirname, '../"));
  const onDemand = sources.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/await import\('(\.[^']+)'\)/g)].map((match) => `${resolve(dirname(file), match[1] ?? '')}.ts`));
  expect(byPlace, 'the window is among the files that go by their place').toContain(join(root, 'window.ts'));
  expect(byPlace.filter((file) => onDemand.includes(file)), 'files that go by their place and load on demand').toEqual([]);
});
