import { BrowserWindow, ipcMain, type WebContents, type IpcMainInvokeEvent } from 'electron';
import type { CommandRegistry } from '../core/commands/index';
import type { AppEventBus } from '../core/events/index';
import { importJobsChangedSchema, sessionRefsChangedSchema } from '../core/import/schemas';
import { IPC } from '../shared/ipc';
import { invokeFromRenderer, isTrustedSource, listFromRenderer } from './ipcPolicy';
import { isAppFrameUrl } from './window';

/**
 * Generic IPC: command invocation and event broadcast. Events go to windows that show an app page; a sign-in pop-up that shows a third-party page gets none. Only the main frame of an app window may invoke;
 * browser surfaces (`WebContentsView`) get no preload and no IPC.
 */
export function registerIpc(commands: CommandRegistry, events: AppEventBus): () => void {
  const trusted = (event: IpcMainInvokeEvent): boolean =>
    isTrustedSource(
      {
        inAppWindow: BrowserWindow.fromWebContents(event.sender) !== null,
        isMainFrame: event.senderFrame === event.sender.mainFrame,
        frameUrl: event.senderFrame?.url ?? '',
      },
      isAppFrameUrl,
    );

  const requests = new Map<WebContents, { active: Map<string, AbortController>; destroy: () => void }>();
  function trackSender(sender: WebContents) {
    const active = new Map<string, AbortController>();
    const destroy = () => {
      requests.delete(sender);
      sender.removeListener('destroyed', destroy);
      sender.removeListener('render-process-gone', destroy);
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
    sender.once('destroyed', destroy);
    sender.once('render-process-gone', destroy);
    const group = { active, destroy };
    requests.set(sender, group);
    return group;
  }
  const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128;
  ipcMain.handle(IPC.invoke, async (event, commandId: unknown, input: unknown, requestId?: unknown) => {
    const allowed = trusted(event);
    if (!allowed || requestId === undefined) return invokeFromRenderer(commands, allowed, commandId, input);
    if (!validId(requestId)) return { ok: false, error: { code: 'invalid_input', message: 'Invalid request id.' } };
    const group = requests.get(event.sender) ?? trackSender(event.sender);
    if (group.active.size >= 256) return { ok: false, error: { code: 'invalid_input', message: 'Too many active requests.' } };
    if (group.active.has(requestId)) return { ok: false, error: { code: 'invalid_input', message: 'Request id is in use.' } };
    const controller = new AbortController();
    group.active.set(requestId, controller);
    try {
      return await invokeFromRenderer(commands, allowed, commandId, input, controller.signal);
    } finally {
      if (group.active.delete(requestId) && !group.active.size) group.destroy();
    }
  });
  ipcMain.handle(IPC.cancel, (event, requestId: unknown) => {
    if (trusted(event) && validId(requestId)) requests.get(event.sender)?.active.get(requestId)?.abort();
  });
  ipcMain.handle(IPC.list, (event) => listFromRenderer(commands, trusted(event)));

  const unsubscribe = events.onAny((appEvent) => {
    if (appEvent.type === 'import.jobs_changed' || appEvent.type === 'sessionrefs.changed') {
      const schema = appEvent.type === 'import.jobs_changed' ? importJobsChangedSchema : sessionRefsChangedSchema;
      const parsed = schema.safeParse(appEvent);
      if (!parsed.success) {
        console.warn(`Dropped invalid ${appEvent.type} event`);
        return;
      }
      appEvent = parsed.data;
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && isAppFrameUrl(window.webContents.getURL())) window.webContents.send(IPC.event, appEvent);
    }
  });

  return () => {
    unsubscribe();
    for (const group of requests.values()) group.destroy();
    ipcMain.removeHandler(IPC.cancel);
    ipcMain.removeHandler(IPC.invoke);
    ipcMain.removeHandler(IPC.list);
  };
}
