import type { RendererApi } from '../shared/ipc';

declare global {
  interface Window {
    readonly api: RendererApi;
    /** Test seam: the preload's `api` cannot be redefined, so a test sets its own wrapper here. */
    __agideApi?: RendererApi;
  }
}

export const api = (): RendererApi => window.__agideApi ?? window.api;

export async function invokeWithSignal<O>(id: string, input: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  const bridge = api();
  const requestId = crypto.randomUUID();
  const cancel = () => { void bridge.cancel(requestId).catch(() => console.warn('Command cancellation failed.')); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await bridge.invoke<O>(id, input, requestId);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
