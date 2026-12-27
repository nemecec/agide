import { app, dialog, Notification, powerMonitor, shell, type BrowserWindow } from 'electron';
import { createDialogMethods, type DialogApi, type DialogMethods } from '../core/mounts/desktopDialogs';
import type { Desktop, DesktopNotification } from './context';
import { createQuietDialogs, QUIET_DIALOGS_KEY } from './dialogHook';
import { appWindow } from './window';

/** Notifications a quiet desktop recorded, read by the end-to-end tests through `app.evaluate`. */
export const QUIET_NOTIFICATIONS_KEY = '__agideNotifications';

/** The save and open dialogs of Electron, sheets on the app window when there is one. */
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

/**
 * Shown notifications stay referenced until they are clicked or closed, so a collected object cannot lose its click
 * handler. Electron does not promise a close event in every case (a macOS banner that times out into Notification
 * Center emits none), so the set keeps the newest notifications only; an older one may lose its click.
 */
const held = new Set<Notification>();

export const HELD_NOTIFICATION_LIMIT = 50;

export const heldNotificationCount = (): number => held.size;

/**
 * Electron's notifications, dock badge, wake and focus events, and the dialogs and Finder of notes and mounts. A quiet
 * desktop (hidden end-to-end runs) records notifications in a global list and shows nothing; its dialogs answer what the
 * test queued under `__agideDialogs` and record the calls and the paths Finder was asked to show.
 */
export function createDesktop(options: { readonly quiet: boolean }): Desktop & Pick<DialogMethods, 'chooseDirectory'> {
  const recorded: DesktopNotification[] = [];
  const globals = globalThis as Record<string, unknown>;
  if (options.quiet) globals[QUIET_NOTIFICATIONS_KEY] = recorded;
  const quietDialogs = options.quiet ? createQuietDialogs() : undefined;
  if (quietDialogs !== undefined) globals[QUIET_DIALOGS_KEY] = quietDialogs.state;
  const dialogs = quietDialogs?.desktop ?? createDialogMethods(electronDialogs, shell, appWindow);
  return {
    notify(notification) {
      if (options.quiet) {
        recorded.push(notification);
        return;
      }
      if (!Notification.isSupported()) {
        void dialog.showMessageBox({ type: 'error', message: notification.title, detail: notification.body, buttons: ['OK'] }).catch(console.error);
        return;
      }
      const shown = new Notification({ title: notification.title, body: notification.body, silent: false });
      held.add(shown);
      for (const oldest of held) {
        if (held.size <= HELD_NOTIFICATION_LIMIT) break;
        held.delete(oldest);
      }
      shown.on('close', () => held.delete(shown));
      shown.on('click', () => {
        held.delete(shown);
        const window = appWindow();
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
    chooseDirectory: dialogs.chooseDirectory,
    chooseMountPath: dialogs.chooseMountPath,
    chooseOpenFile: dialogs.chooseOpenFile,
    revealInFinder: dialogs.revealInFinder,
  };
}
