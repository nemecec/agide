import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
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

  ipcMain.handle(IPC.invoke, (event, commandId: unknown, input: unknown) => invokeFromRenderer(commands, trusted(event), commandId, input));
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
    ipcMain.removeHandler(IPC.invoke);
    ipcMain.removeHandler(IPC.list);
  };
}
