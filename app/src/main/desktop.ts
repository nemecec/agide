import { app, BrowserWindow, dialog, Notification, powerMonitor, shell } from 'electron';
import { createDialogMethods, type DialogApi } from '../core/mounts/desktopDialogs';
import type { Desktop, DesktopNotification } from './context';
import { createQuietDialogs, QUIET_DIALOGS_KEY } from './dialogHook';

/** Notifications a quiet desktop recorded, read by the end-to-end tests through `app.evaluate`. */
export const QUIET_NOTIFICATIONS_KEY = '__agideNotifications';

/** The save and open dialogs of Electron, sheets on the window when there is one. */
const electronDialogs: DialogApi<BrowserWindow> = {
  showSaveDialog: (window, options) => {
    const shaped = { title: options.title, defaultPath: options.defaultPath, buttonLabel: options.buttonLabel, properties: [...options.properties] };
    return window === undefined ? dialog.showSaveDialog(shaped) : dialog.showSaveDialog(window, shaped);
  },
  showOpenDialog: (window, options) => {
    const shaped = { title: options.title, buttonLabel: options.buttonLabel, properties: [...options.properties] };
    return window === undefined ? dialog.showOpenDialog(shaped) : dialog.showOpenDialog(window, shaped);
  },
};

const focusedWindow = (): BrowserWindow | undefined => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];

/**
 * Electron's notifications, dock badge, wake and focus events, and the dialogs and Finder of notes and mounts. A quiet
 * desktop (hidden end-to-end runs) records notifications in a global list and shows nothing; its dialogs answer what the
 * test queued under `__agideDialogs` and record the calls and the paths Finder was asked to show.
 */
export function createDesktop(options: { readonly quiet: boolean }): Desktop {
  const recorded: DesktopNotification[] = [];
  const globals = globalThis as Record<string, unknown>;
  if (options.quiet) globals[QUIET_NOTIFICATIONS_KEY] = recorded;
  const quietDialogs = options.quiet ? createQuietDialogs() : undefined;
  if (quietDialogs !== undefined) globals[QUIET_DIALOGS_KEY] = quietDialogs.state;
  const dialogs = quietDialogs?.desktop ?? createDialogMethods(electronDialogs, shell, focusedWindow);
  return {
    notify(notification) {
      if (options.quiet || !Notification.isSupported()) {
        recorded.push(notification);
        return;
      }
      const shown = new Notification({ title: notification.title, body: notification.body, silent: false });
      shown.on('click', () => {
        const [window] = BrowserWindow.getAllWindows();
        if (window?.isMinimized()) window.restore();
        app.focus({ steal: true });
        window?.focus();
        notification.onClick?.();
      });
      shown.show();
    },
    setBadgeCount(count) {
      app.setBadgeCount(count);
    },
    onResume(listener) {
      powerMonitor.on('resume', listener);
      return () => void powerMonitor.off('resume', listener);
    },
    onFocus(listener) {
      app.on('browser-window-focus', listener);
      return () => void app.off('browser-window-focus', listener);
    },
    chooseSavePath: dialogs.chooseSavePath,
    chooseMountPath: dialogs.chooseMountPath,
    chooseOpenFile: dialogs.chooseOpenFile,
    revealInFinder: dialogs.revealInFinder,
  };
}
