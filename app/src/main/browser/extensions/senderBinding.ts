/**
 * The sender binding of the extension library (probe P81). The library's router takes the extension id from the renderer, so a
 * page of an extension's session that calls the library's IPC could act as the extension. Every entry point is wrapped here:
 * the ipcMain channels, the channels of each extension worker, and the router of each session. A call passes only when its
 * sender is the extension it names and that extension is enabled in the sender's session; remote calls pass only from the main
 * frame of an app window, for `browserAction.*` and for a partition with an enabled extension, before the library resolves the
 * partition. Native messaging is refused whatever the manifest says.
 */

export const BINDING_REFUSAL = 'the caller is not the extension it names';

export const NATIVE_HANDLERS: readonly string[] = ['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.disconnectNative'];

const ID = /^[a-p]{32}$/;
const REMOTE_PREFIX = 'browserAction.';

/** The parts of an IPC event of a frame that the checks read. */
export interface FrameEventLike {
  readonly type?: 'frame';
  readonly sender: { readonly session: object; readonly mainFrame?: object; getZoomFactor?(): number };
  readonly senderFrame: { readonly origin: string; readonly url?: string } | null;
}

/** The parts of an IPC event of a service worker that the checks read. */
export interface WorkerEventLike {
  readonly type: 'service-worker';
  readonly session: object;
  readonly serviceWorker: { readonly scope: string };
}

/** `ipcMain` or `ServiceWorkerMain.ipc`. */
export interface IpcLike {
  handle(channel: string, handler: (...args: any[]) => unknown): void;
  removeHandler(channel: string): void;
  on(channel: string, listener: (...args: any[]) => unknown): unknown;
  removeListener(channel: string, listener: (...args: any[]) => unknown): unknown;
}

/** The library's routing delegate: the four functions it registers on ipcMain and on each extension worker. */
export interface DelegateLike {
  readonly onRouterMessage: (...args: any[]) => unknown;
  readonly onRemoteMessage: (...args: any[]) => unknown;
  readonly onAddListener: (...args: any[]) => unknown;
  readonly onRemoveListener: (...args: any[]) => unknown;
}

export interface WorkerLike {
  readonly scope: string;
  readonly ipc: IpcLike;
}

/** The router of one session; its `onExtensionMessage` is replaced by the checked wrapper. */
export interface RouterLike {
  onExtensionMessage: (...args: any[]) => Promise<unknown>;
}

export interface BindingDeps {
  /** The extension is loaded in the session and enabled for its service. */
  enabledIn(session: object, extensionId: string): boolean;
  /** The partition is `persist:<service>` of a service with an enabled extension. */
  remotePartitionAllowed(partition: string): boolean;
  /** The sender is the main frame of an app window that shows an app page (`isTrustedSource`). */
  isAppWindowMainFrame(event: FrameEventLike): boolean;
  /** Before `browserAction.activate` runs: the host selects the tab it names. */
  beforeActivate?(details: Record<string, unknown>): void;
  /** True once the host is disposed: from then on every call is refused. */
  closed?(): boolean;
}

/** Runs a passed router call inside the host's context of the calling extension (undefined for a remote call). */
export type Around = (extensionId: string | undefined, call: () => Promise<unknown>) => Promise<unknown>;

/** The host's verdict on a call of a named extension (`callRules.ts`): refused, or passed with its arguments and a filter of its result. */
export type CallGuard = (extensionId: string, handlerName: string, args: readonly unknown[]) => { readonly allow: false } | { readonly allow: true; readonly args: readonly unknown[]; readonly result?: (value: unknown) => unknown };

type Sender = { readonly kind: 'frame'; readonly session: object; readonly origin: string } | { readonly kind: 'worker'; readonly session: object; readonly scope: string };

function senderOf(event: unknown): Sender | undefined {
  try {
    const candidate = event as Partial<WorkerEventLike> & Partial<FrameEventLike>;
    if (candidate.type === 'service-worker') {
      const scope = candidate.serviceWorker?.scope;
      return typeof scope === 'string' && candidate.session !== undefined ? { kind: 'worker', session: candidate.session, scope } : undefined;
    }
    const origin = candidate.senderFrame?.origin;
    const session = candidate.sender?.session;
    return typeof origin === 'string' && session !== undefined ? { kind: 'frame', session, origin } : undefined;
  } catch {
    // A frame that is gone throws when it is read.
    return undefined;
  }
}

/** Multiplies `anchorRect` by the app window's zoom factor, as the views' bounds are; other details stay as they are. */
export function scaleAnchor(details: unknown, factor: number): unknown {
  if (typeof details !== 'object' || details === null) return details;
  const anchor = (details as { anchorRect?: unknown }).anchorRect;
  if (typeof anchor !== 'object' || anchor === null) return details;
  const scale = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const rect = anchor as { x: number; y: number; width: number; height: number };
  return { ...details, anchorRect: { x: rect.x * scale, y: rect.y * scale, width: rect.width * scale, height: rect.height * scale } };
}

export class SenderBinding {
  /** Calls refused since start; the arguments of a refused call are not kept. */
  refusals = 0;
  private readonly boundDelegates = new WeakSet<object>();
  private readonly boundWorkers = new WeakSet<object>();
  private readonly boundRouters = new WeakSet<object>();
  /** Events that passed the remote wrapper: the router lets their call without an extension id through. */
  private readonly checkedRemote = new WeakSet<object>();

  constructor(private readonly deps: BindingDeps) {}

  private refuse(): Error {
    this.refusals += 1;
    return new Error(BINDING_REFUSAL);
  }

  /** The sender is the extension `extensionId`, in a frame of its origin or in its worker, and it is enabled in the sender's session. */
  namesSender(event: unknown, extensionId: unknown): boolean {
    if (typeof extensionId !== 'string' || !ID.test(extensionId)) return false;
    const sender = senderOf(event);
    if (sender === undefined) return false;
    const own = sender.kind === 'frame' ? sender.origin === `chrome-extension://${extensionId}` : sender.scope === `chrome-extension://${extensionId}/`;
    return own && this.deps.enabledIn(sender.session, extensionId);
  }

  private remoteAllowed(event: unknown, partition: unknown, handlerName: unknown): boolean {
    if (this.deps.closed?.() === true) return false;
    if (typeof event !== 'object' || event === null || (event as { type?: unknown }).type === 'service-worker') return false;
    if (typeof handlerName !== 'string' || !handlerName.startsWith(REMOTE_PREFIX)) return false;
    if (typeof partition !== 'string' || !this.deps.remotePartitionAllowed(partition)) return false;
    try {
      return this.deps.isAppWindowMainFrame(event as FrameEventLike);
    } catch {
      return false;
    }
  }

  private zoomOf(event: unknown): number {
    try {
      return (event as FrameEventLike).sender.getZoomFactor?.() ?? 1;
    } catch {
      return 1;
    }
  }

  private wrappers(delegate: DelegateLike) {
    const routerMessage = async (event: unknown, extensionId: unknown, ...rest: unknown[]): Promise<unknown> => {
      if (!this.namesSender(event, extensionId)) throw this.refuse();
      return delegate.onRouterMessage(event, extensionId, ...rest);
    };
    const remoteMessage = async (event: unknown, partition: unknown, handlerName: unknown, ...args: unknown[]): Promise<unknown> => {
      if (!this.remoteAllowed(event, partition, handlerName)) throw this.refuse();
      this.checkedRemote.add(event as object);
      if (handlerName === 'browserAction.activate') {
        // A right-click opens the library's menu, whose items open tabs outside any extension call; only a click passes.
        if ((args[0] as { eventType?: unknown } | undefined)?.eventType !== 'click') throw this.refuse();
        const details = scaleAnchor(args[0], this.zoomOf(event));
        if (typeof details === 'object' && details !== null) this.deps.beforeActivate?.(details as Record<string, unknown>);
        args = [details, ...args.slice(1)];
      }
      return delegate.onRemoteMessage(event, partition, handlerName, ...args);
    };
    const listener = (forward: (...args: any[]) => unknown) => (event: unknown, extensionId: unknown, ...rest: unknown[]): unknown => {
      if (!this.namesSender(event, extensionId)) {
        this.refuse();
        return undefined;
      }
      return forward(event, extensionId, ...rest);
    };
    return { routerMessage, remoteMessage, addListener: listener(delegate.onAddListener), removeListener: listener(delegate.onRemoveListener) };
  }

  /** Replaces the library's ipcMain handlers and listeners with checked wrappers around the same functions. Once per delegate. */
  bindDelegate(delegate: DelegateLike, ipc: IpcLike): void {
    if (this.boundDelegates.has(delegate)) return;
    this.boundDelegates.add(delegate);
    const wrapped = this.wrappers(delegate);
    ipc.removeHandler('crx-msg');
    ipc.handle('crx-msg', wrapped.routerMessage);
    ipc.removeHandler('crx-msg-remote');
    ipc.handle('crx-msg-remote', wrapped.remoteMessage);
    ipc.removeListener('crx-add-listener', delegate.onAddListener);
    ipc.on('crx-add-listener', wrapped.addListener);
    ipc.removeListener('crx-remove-listener', delegate.onRemoveListener);
    ipc.on('crx-remove-listener', wrapped.removeListener);
  }

  /**
   * The library registers its four channels on each worker whose scope is `chrome-extension:` when it starts; the host's
   * listener, which runs after the library's, replaces them with the same wrappers. A worker's remote call is refused.
   */
  bindWorker(worker: WorkerLike, delegate: DelegateLike): void {
    if (this.boundWorkers.has(worker) || !worker.scope.startsWith('chrome-extension://')) return;
    this.boundWorkers.add(worker);
    const wrapped = this.wrappers(delegate);
    worker.ipc.removeHandler('crx-msg');
    worker.ipc.handle('crx-msg', wrapped.routerMessage);
    worker.ipc.removeHandler('crx-msg-remote');
    worker.ipc.handle('crx-msg-remote', async () => {
      throw this.refuse();
    });
    worker.ipc.removeListener('crx-add-listener', delegate.onAddListener);
    worker.ipc.on('crx-add-listener', wrapped.addListener);
    worker.ipc.removeListener('crx-remove-listener', delegate.onRemoveListener);
    worker.ipc.on('crx-remove-listener', wrapped.removeListener);
  }

  /**
   * Wraps `router.onExtensionMessage`, which every call reaches, workers included. A call without an extension id passes only
   * when it came through the checked remote wrapper; the native messaging handlers are refused; a call of a named extension
   * then goes through the host's `guard`, which may refuse it, change its arguments or filter its result.
   */
  bindRouter(router: RouterLike, around?: Around, guard?: CallGuard): void {
    if (this.boundRouters.has(router)) return;
    this.boundRouters.add(router);
    const original = router.onExtensionMessage.bind(router);
    router.onExtensionMessage = async (event: unknown, extensionId: unknown, handlerName: unknown, ...args: unknown[]): Promise<unknown> => {
      if (this.deps.closed?.() === true) throw this.refuse();
      if (typeof handlerName !== 'string' || NATIVE_HANDLERS.includes(handlerName)) throw this.refuse();
      let filter: ((value: unknown) => unknown) | undefined;
      if (extensionId === undefined) {
        if (typeof event !== 'object' || event === null || !this.checkedRemote.has(event)) throw this.refuse();
      } else {
        if (!this.namesSender(event, extensionId)) throw this.refuse();
        if (guard !== undefined) {
          const verdict = this.judge(guard, extensionId as string, handlerName, args);
          if (!verdict.allow) throw this.refuse();
          args = [...verdict.args];
          filter = verdict.result;
        }
      }
      const run = (): Promise<unknown> => original(event, extensionId, handlerName, ...args);
      const result = await (around === undefined ? run() : around(extensionId as string | undefined, run));
      return filter === undefined ? result : filter(result);
    };
  }

  private judge(guard: CallGuard, extensionId: string, handlerName: string, args: readonly unknown[]): ReturnType<CallGuard> {
    try {
      return guard(extensionId, handlerName, args);
    } catch {
      return { allow: false };
    }
  }
}
