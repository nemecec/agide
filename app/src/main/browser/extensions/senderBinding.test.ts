import { describe, expect, it, vi } from 'vitest';
import { BINDING_REFUSAL, NATIVE_HANDLERS, SenderBinding, scaleAnchor, type Around, type BindingDeps, type CallGuard, type IpcLike, type RouterLike, type WorkerLike } from './senderBinding';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const extensionSession = { name: 'persist:web' };
const plainSession = { name: 'persist:slack' };

function frameEvent(origin: string, session: object = extensionSession, extra: Record<string, unknown> = {}) {
  const mainFrame = { origin, url: `${origin}/page.html` };
  return { type: 'frame' as const, sender: { session, mainFrame, getZoomFactor: () => 1 }, senderFrame: mainFrame, ...extra };
}
function workerEvent(scope: string, session: object = extensionSession) {
  return { type: 'service-worker' as const, session, serviceWorker: { scope } };
}

/** An ipcMain or a worker's ipc that keeps its handlers and listeners by channel, as Electron does. */
function fakeIpc() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const listeners = new Map<string, Set<(...args: any[]) => unknown>>();
  const ipc: IpcLike = {
    handle: (channel, handler) => {
      if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
      handlers.set(channel, handler);
    },
    removeHandler: (channel) => void handlers.delete(channel),
    on: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
      return ipc;
    },
    removeListener: (channel, listener) => {
      listeners.get(channel)?.delete(listener);
      return ipc;
    },
  };
  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler(...args);
  };
  const send = (channel: string, ...args: unknown[]) => {
    for (const listener of listeners.get(channel) ?? []) listener(...args);
  };
  return { ipc, invoke, send, handlers, listeners };
}

/** The library's routing delegate as far as the host uses it: four functions registered on ipcMain. */
function fakeDelegate(ipc: IpcLike) {
  const calls: string[] = [];
  const delegate = {
    onRouterMessage: vi.fn(async (_event: unknown, id: string, name: string) => {
      calls.push(`msg ${id} ${name}`);
      return 'routed';
    }),
    onRemoteMessage: vi.fn(async (_event: unknown, partition: string, name: string, ...args: unknown[]): Promise<unknown> => {
      calls.push(`remote ${partition} ${name}`);
      return args;
    }),
    onAddListener: vi.fn((_event: unknown, id: string, name: string) => void calls.push(`add ${id} ${name}`)),
    onRemoveListener: vi.fn((_event: unknown, id: string, name: string) => void calls.push(`remove ${id} ${name}`)),
  };
  ipc.handle('crx-msg', delegate.onRouterMessage);
  ipc.handle('crx-msg-remote', delegate.onRemoteMessage);
  ipc.on('crx-add-listener', delegate.onAddListener);
  ipc.on('crx-remove-listener', delegate.onRemoveListener);
  return { delegate, calls };
}

function setup(overrides: Partial<BindingDeps> = {}) {
  const main = fakeIpc();
  const { delegate, calls } = fakeDelegate(main.ipc);
  const deps: BindingDeps = {
    enabledIn: (session, id) => session === extensionSession && id === ID,
    remotePartitionAllowed: (partition) => partition === 'persist:web',
    isAppWindowMainFrame: (event) => event.senderFrame?.url?.startsWith('app://') === true && event.senderFrame === event.sender.mainFrame,
    ...overrides,
  };
  const binding = new SenderBinding(deps);
  binding.bindDelegate(delegate, main.ipc);
  return { main, delegate, calls, binding };
}

const appEvent = () => {
  const frame = { origin: 'app://agide', url: 'app://agide/index.html' };
  return { type: 'frame' as const, sender: { session: {}, mainFrame: frame, getZoomFactor: () => 1.25 }, senderFrame: frame };
};

describe('the ipcMain channels of the library, bound to their sender', () => {
  it('passes a call from the extension\'s own page to the library', async () => {
    const { main, calls } = setup();
    await expect(main.invoke('crx-msg', frameEvent(`chrome-extension://${ID}`), ID, 'cookies.getAll'), 'the own page').resolves.toBe('routed');
    expect(calls, 'the library ran the call').toEqual([`msg ${ID} cookies.getAll`]);
  });

  it('refuses a web page that names the extension, before the library runs', async () => {
    const { main, calls, binding } = setup();
    await expect(main.invoke('crx-msg', frameEvent('http://127.0.0.1:4173'), ID, 'cookies.getAll'), 'an http page').rejects.toThrow(BINDING_REFUSAL);
    expect(calls, 'the library never saw the call').toEqual([]);
    expect(binding.refusals, 'one refusal counted').toBe(1);
  });

  it('refuses an extension page that names another extension, and an extension that is not enabled in the sender\'s session', async () => {
    const { main, calls } = setup();
    await expect(main.invoke('crx-msg', frameEvent(`chrome-extension://${OTHER}`), ID, 'tabs.query'), 'another extension\'s page').rejects.toThrow(BINDING_REFUSAL);
    await expect(main.invoke('crx-msg', frameEvent(`chrome-extension://${ID}`, plainSession), ID, 'tabs.query'), 'a session where it is not enabled').rejects.toThrow(BINDING_REFUSAL);
    await expect(main.invoke('crx-msg', frameEvent(`chrome-extension://${ID}`), 42, 'tabs.query'), 'an id that is not text').rejects.toThrow(BINDING_REFUSAL);
    expect(calls, 'none reached the library').toEqual([]);
  });

  it('refuses a sender whose frame is gone', async () => {
    const { main } = setup();
    const event = { type: 'frame' as const, sender: { session: extensionSession }, senderFrame: null };
    await expect(main.invoke('crx-msg', event, ID, 'tabs.query'), 'no frame').rejects.toThrow(BINDING_REFUSAL);
    const throwing = { type: 'frame' as const, sender: { session: extensionSession }, get senderFrame(): never { throw new Error('Render frame was disposed'); } };
    await expect(main.invoke('crx-msg', throwing, ID, 'tabs.query'), 'a frame that throws when read').rejects.toThrow(BINDING_REFUSAL);
  });

  it('adds and removes listeners only for the extension that the sender is', () => {
    const { main, calls, binding } = setup();
    main.send('crx-add-listener', frameEvent(`chrome-extension://${ID}`), ID, 'tabs.onUpdated');
    main.send('crx-add-listener', frameEvent('https://page.example'), ID, 'cookies.onChanged');
    main.send('crx-remove-listener', frameEvent('https://page.example'), ID, 'tabs.onUpdated');
    main.send('crx-remove-listener', frameEvent(`chrome-extension://${ID}`), ID, 'tabs.onUpdated');
    expect(calls, 'only the extension\'s own calls').toEqual([`add ${ID} tabs.onUpdated`, `remove ${ID} tabs.onUpdated`]);
    expect(binding.refusals, 'the page\'s two calls counted').toBe(2);
  });

  it('replaces the library\'s handlers and listeners, so no unchecked path stays registered', () => {
    const { main, delegate } = setup();
    expect(main.handlers.get('crx-msg'), 'crx-msg').not.toBe(delegate.onRouterMessage);
    expect(main.handlers.get('crx-msg-remote'), 'crx-msg-remote').not.toBe(delegate.onRemoteMessage);
    expect([...(main.listeners.get('crx-add-listener') ?? [])], 'one add listener, not the library\'s').toHaveLength(1);
    expect(main.listeners.get('crx-add-listener')?.has(delegate.onAddListener), 'the library\'s add listener is gone').toBe(false);
    expect(main.listeners.get('crx-remove-listener')?.has(delegate.onRemoveListener), 'the library\'s remove listener is gone').toBe(false);
  });

  it('binds one delegate once, so a second session does not register the wrappers twice', () => {
    const { main, delegate, binding } = setup();
    expect(() => binding.bindDelegate(delegate, main.ipc), 'a second bind of the same delegate').not.toThrow();
    expect(main.listeners.get('crx-add-listener')?.size, 'still one add listener').toBe(1);
  });
});

describe('the remote channel', () => {
  it('passes a browserAction call from the main frame of the app window for a service with an enabled extension', async () => {
    const { main, calls } = setup();
    await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:web', 'browserAction.getState'), 'the toolbar of the app window').resolves.toEqual([]);
    expect(calls, 'the library ran it').toEqual(['remote persist:web browserAction.getState']);
  });

  it('refuses a page, a sub-frame of the app window, another handler and a partition without extensions, before the library resolves the partition', async () => {
    const { main, calls } = setup();
    const subFrame = { ...appEvent(), senderFrame: { origin: 'app://agide', url: 'app://agide/frame.html' } };
    const cases: [string, unknown, unknown, unknown][] = [
      ['a web page', frameEvent('http://127.0.0.1:4173'), 'persist:web', 'browserAction.getState'],
      ['a sub-frame of the app window', subFrame, 'persist:web', 'browserAction.getState'],
      ['a handler outside browserAction', appEvent(), 'persist:web', 'cookies.getAll'],
      ['a partition without an enabled extension', appEvent(), 'persist:unknown-folder', 'browserAction.getState'],
      ['the sender\'s own session', appEvent(), '_self', 'browserAction.getState'],
      ['a partition that is not text', appEvent(), { toString: () => 'persist:web' }, 'browserAction.getState'],
      ['a handler name that is not text', appEvent(), 'persist:web', ['browserAction.getState']],
    ];
    for (const [what, event, partition, name] of cases) await expect(main.invoke('crx-msg-remote', event, partition, name), what).rejects.toThrow(BINDING_REFUSAL);
    expect(calls, 'the library resolved no partition').toEqual([]);
  });

  it('refuses a worker on the remote channel even when the app-window check would pass it', async () => {
    const { main, calls } = setup({ isAppWindowMainFrame: () => true });
    await expect(main.invoke('crx-msg-remote', workerEvent(`chrome-extension://${ID}/`), 'persist:web', 'browserAction.getState'), 'a worker').rejects.toThrow(BINDING_REFUSAL);
    expect(calls, 'the library resolved no partition').toEqual([]);
  });

  it('passes only a click to browserAction.activate, so the library\'s menu of a right-click never opens', async () => {
    const { main, calls } = setup();
    for (const eventType of ['contextmenu', undefined, 'CLICK']) {
      const details = { eventType, extensionId: ID, tabId: 7, anchorRect: { x: 0, y: 0, width: 1, height: 1 } };
      await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:web', 'browserAction.activate', details), `eventType ${String(eventType)}`).rejects.toThrow(BINDING_REFUSAL);
    }
    await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:web', 'browserAction.activate', null), 'no details').rejects.toThrow(BINDING_REFUSAL);
    expect(calls, 'none reached the library').toEqual([]);
  });

  it('lets the host prepare an activation: the anchor is scaled and the host selects the tab first', async () => {
    const selected: number[] = [];
    const { main } = setup({ beforeActivate: (details) => void selected.push(details.tabId as number) });
    const details = { eventType: 'click', extensionId: ID, tabId: 7, anchorRect: { x: 10, y: 20, width: 30, height: 40 } };
    const passed = (await main.invoke('crx-msg-remote', appEvent(), 'persist:web', 'browserAction.activate', details)) as unknown[];
    expect(selected, 'the host selected the named tab').toEqual([7]);
    expect(passed[0], 'the anchor in native pixels of the zoomed app window').toEqual({ ...details, anchorRect: { x: 12.5, y: 25, width: 37.5, height: 50 } });
  });

  it('refuses an activation once the host is closed, before the host selects a tab', async () => {
    const selected: number[] = [];
    let closed = false;
    const { main, calls, binding } = setup({ beforeActivate: (details) => void selected.push(details.tabId as number), closed: () => closed });
    closed = true;
    const details = { eventType: 'click', extensionId: ID, tabId: 7, anchorRect: { x: 10, y: 20, width: 30, height: 40 } };
    await expect(main.invoke('crx-msg-remote', appEvent(), 'persist:web', 'browserAction.activate', details), 'after the host closed').rejects.toThrow(BINDING_REFUSAL);
    expect(selected, 'no tab selected').toEqual([]);
    expect(calls, 'the library never saw the call').toEqual([]);
    expect(binding.refusals, 'counted').toBe(1);
  });
});

describe('the router of a session', () => {
  function routed(overrides: Partial<BindingDeps> = {}, around?: Around, guard?: CallGuard) {
    const { binding, main } = setup(overrides);
    const seen: unknown[][] = [];
    const router: RouterLike = {
      onExtensionMessage: async (...args: unknown[]) => {
        seen.push(args);
        return args[2] === 'cookies.getAll' ? ['kept', 'dropped'] : 'ok';
      },
    };
    binding.bindRouter(router, around, guard);
    return { binding, router, seen, main };
  }

  it('runs a call whose sender is the extension it names, in a frame or in its worker', async () => {
    const { router, seen } = routed();
    await router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'tabs.query', {});
    await router.onExtensionMessage(workerEvent(`chrome-extension://${ID}/`), ID, 'tabs.query', {});
    expect(seen.map((args) => args[2]), 'both ran').toEqual(['tabs.query', 'tabs.query']);
  });

  it('refuses a worker of another scope and a page\'s own worker that names the extension', async () => {
    const { router, seen } = routed();
    await expect(router.onExtensionMessage(workerEvent(`chrome-extension://${OTHER}/`), ID, 'tabs.query'), 'another extension\'s worker').rejects.toThrow(BINDING_REFUSAL);
    await expect(router.onExtensionMessage(workerEvent('https://page.example/'), ID, 'cookies.getAll'), 'a page\'s worker').rejects.toThrow(BINDING_REFUSAL);
    await expect(router.onExtensionMessage(workerEvent(`chrome-extension://${ID}/`, plainSession), ID, 'tabs.query'), 'a worker of a session where it is not enabled').rejects.toThrow(BINDING_REFUSAL);
    await expect(router.onExtensionMessage(workerEvent(`chrome-extension://${ID}/sub/`), ID, 'tabs.query'), 'a worker scope below the root').rejects.toThrow(BINDING_REFUSAL);
    expect(seen, 'none ran').toEqual([]);
  });

  it('refuses a page frame that names the extension, even past the ipc wrapper', async () => {
    const { router, seen } = routed();
    await expect(router.onExtensionMessage(frameEvent('http://127.0.0.1:4173'), ID, 'cookies.getAll'), 'a page').rejects.toThrow(BINDING_REFUSAL);
    expect(seen, 'not run').toEqual([]);
  });

  it('passes a call without an extension id only when it came through the checked remote wrapper', async () => {
    const { router, seen, main, binding } = routed();
    await expect(router.onExtensionMessage(appEvent(), undefined, 'browserAction.getState'), 'a call that did not come through the remote wrapper').rejects.toThrow(BINDING_REFUSAL);
    const event = appEvent();
    const { delegate } = fakeDelegate(fakeIpc().ipc);
    delegate.onRemoteMessage.mockImplementation(async (ev: unknown, _partition: string, name: string) => router.onExtensionMessage(ev, undefined, name));
    const fresh = fakeIpc();
    binding.bindDelegate(delegate, fresh.ipc);
    await fresh.invoke('crx-msg-remote', event, 'persist:web', 'browserAction.getState');
    expect(seen.map((args) => args[2]), 'the checked remote call ran').toEqual(['browserAction.getState']);
    expect(main, 'the first ipc stays bound').toBeDefined();
  });

  it('refuses the native messaging handlers whatever the sender and the manifest', async () => {
    const { router, seen } = routed();
    for (const name of NATIVE_HANDLERS) {
      await expect(router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, name, 'com.example.host'), `${name} from the own page`).rejects.toThrow(BINDING_REFUSAL);
      await expect(router.onExtensionMessage(workerEvent(`chrome-extension://${ID}/`), ID, name, 'com.example.host'), `${name} from the own worker`).rejects.toThrow(BINDING_REFUSAL);
    }
    expect(NATIVE_HANDLERS, 'the three native handlers').toEqual(['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.disconnectNative']);
    expect(seen, 'none ran').toEqual([]);
  });

  it('refuses every call of an extension once the host is closed, and counts it', async () => {
    let closed = false;
    const { router, seen, binding } = routed({ closed: () => closed });
    await router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'tabs.create', {});
    closed = true;
    for (const name of ['tabs.create', 'windows.create', 'browserAction.activate']) {
      await expect(router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, name, {}), name).rejects.toThrow(BINDING_REFUSAL);
    }
    expect(seen, 'only the call before the close reached the library').toHaveLength(1);
    expect(binding.refusals, 'each refusal counted').toBe(3);
  });

  it('runs each passed call inside the host\'s context of the calling extension', async () => {
    const contexts: (string | undefined)[] = [];
    const { router } = routed({}, (extensionId, call) => {
      contexts.push(extensionId);
      return call();
    });
    await router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'tabs.create', {});
    expect(contexts, 'the context names the caller').toEqual([ID]);
  });

  it('asks the host\'s guard about a named extension\'s call: a refusal never reaches the library, a pass may change the arguments and filter the result', async () => {
    const guard: CallGuard = (_id, name, args) => {
      if (name === 'tabs.remove') return { allow: false };
      if (name === 'tabs.update') return { allow: true, args: [args[0], { url: 'https://vault.example/' }] };
      if (name === 'cookies.getAll') return { allow: true, args, result: (value) => (value as string[]).filter((entry) => entry === 'kept') };
      if (name === 'tabs.reload') throw new Error('the guard failed');
      return { allow: true, args };
    };
    const { router, seen, binding } = routed({}, undefined, guard);
    await expect(router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'tabs.remove', 4), 'a refused call').rejects.toThrow(BINDING_REFUSAL);
    await expect(router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'tabs.reload', 4), 'a guard that throws').rejects.toThrow(BINDING_REFUSAL);
    expect(seen, 'the library ran neither').toEqual([]);
    expect(binding.refusals, 'both counted').toBe(2);
    await router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'tabs.update', 4, { url: 'https://VAULT.example' });
    expect(seen[0], 'the library got the guard\'s arguments').toEqual([expect.anything(), ID, 'tabs.update', 4, { url: 'https://vault.example/' }]);
    await expect(router.onExtensionMessage(frameEvent(`chrome-extension://${ID}`), ID, 'cookies.getAll', {}), 'the filtered result').resolves.toEqual(['kept']);
  });

  it('counts each refusal without keeping its arguments', async () => {
    const { router, binding } = routed();
    await expect(router.onExtensionMessage(frameEvent('https://page.example'), ID, 'cookies.getAll', { url: 'https://secret.example' })).rejects.toThrow(BINDING_REFUSAL);
    expect(binding.refusals, 'one refusal').toBe(1);
    expect(JSON.stringify(binding), 'no argument kept').not.toContain('secret.example');
  });
});

describe('the channels of an extension worker', () => {
  function worker(scope: string) {
    const channels = fakeIpc();
    const { delegate } = fakeDelegate(fakeIpc().ipc);
    channels.ipc.handle('crx-msg', delegate.onRouterMessage);
    channels.ipc.handle('crx-msg-remote', delegate.onRemoteMessage);
    channels.ipc.on('crx-add-listener', delegate.onAddListener);
    channels.ipc.on('crx-remove-listener', delegate.onRemoveListener);
    const serviceWorker: WorkerLike = { scope, ipc: channels.ipc };
    return { serviceWorker, channels, delegate };
  }

  it('replaces the library\'s worker channels with the checked wrappers and refuses a worker\'s remote call', async () => {
    const { binding } = setup();
    const { serviceWorker, channels, delegate } = worker(`chrome-extension://${ID}/`);
    binding.bindWorker(serviceWorker, delegate);
    await expect(channels.invoke('crx-msg', workerEvent(`chrome-extension://${ID}/`), ID, 'tabs.query'), 'its own call').resolves.toBe('routed');
    await expect(channels.invoke('crx-msg', workerEvent(`chrome-extension://${ID}/`), OTHER, 'tabs.query'), 'naming another extension').rejects.toThrow(BINDING_REFUSAL);
    await expect(channels.invoke('crx-msg-remote', workerEvent(`chrome-extension://${ID}/`), 'persist:web', 'browserAction.getState'), 'a remote call from a worker').rejects.toThrow(BINDING_REFUSAL);
    expect(delegate.onRemoteMessage, 'the library never resolved a partition for a worker').not.toHaveBeenCalled();
    channels.send('crx-add-listener', workerEvent(`chrome-extension://${ID}/`), OTHER, 'tabs.onUpdated');
    expect(delegate.onAddListener, 'a listener for another extension').not.toHaveBeenCalled();
    channels.send('crx-add-listener', workerEvent(`chrome-extension://${ID}/`), ID, 'tabs.onUpdated');
    channels.send('crx-remove-listener', workerEvent(`chrome-extension://${ID}/`), ID, 'tabs.onUpdated');
    expect(delegate.onAddListener, 'its own listener').toHaveBeenCalledTimes(1);
    expect(delegate.onRemoveListener, 'its own removal').toHaveBeenCalledTimes(1);
  });

  it('binds a worker once and leaves a page\'s worker alone', () => {
    const { binding } = setup();
    const own = worker(`chrome-extension://${ID}/`);
    binding.bindWorker(own.serviceWorker, own.delegate);
    expect(() => binding.bindWorker(own.serviceWorker, own.delegate), 'a second running-status event for the worker').not.toThrow();
    expect(own.channels.listeners.get('crx-add-listener')?.size, 'one add listener').toBe(1);
    const page = worker('https://page.example/');
    const before = page.channels.handlers.get('crx-msg');
    binding.bindWorker(page.serviceWorker, page.delegate);
    expect(page.channels.handlers.get('crx-msg'), 'a page worker is not touched').toBe(before);
  });
});

describe('scaleAnchor', () => {
  it('multiplies the anchor by the zoom factor and leaves other details as they are', () => {
    expect(scaleAnchor({ tabId: 3, anchorRect: { x: 1, y: 2, width: 3, height: 4 } }, 2), 'doubled').toEqual({ tabId: 3, anchorRect: { x: 2, y: 4, width: 6, height: 8 } });
    expect(scaleAnchor({ tabId: 3 }, 2), 'no anchor').toEqual({ tabId: 3 });
    expect(scaleAnchor({ tabId: 3, anchorRect: { x: 1, y: 2, width: 3, height: 4 } }, Number.NaN), 'an unusable factor counts as 1').toEqual({ tabId: 3, anchorRect: { x: 1, y: 2, width: 3, height: 4 } });
    expect(scaleAnchor('not an object', 2), 'details that are not an object').toBe('not an object');
  });
});
