import { join } from 'node:path';
import { app, BrowserWindow, dialog, shell } from 'electron';
import { decideWindowOpen, devServerUrl, findAppWindow, isPageOf, mainWindowWebPreferences } from './windowPolicy';

export const APP_TITLE = 'Agide';

/** Centres the traffic lights in the 38 px title bar of the renderer. */
export const TRAFFIC_LIGHT_POSITION = { x: 14, y: 13 } as const;

/** True for a frame URL that belongs to the app: its own built page, or the dev server. */
export const isAppFrameUrl = (url: string): boolean => isPageOf(app, url);

/** The app window, or undefined when there is none. */
export const appWindow = (): BrowserWindow | undefined => findAppWindow(BrowserWindow.getAllWindows(), isAppFrameUrl);

export function createMainWindow(options: { show: boolean; title?: string; closing?: () => boolean; pageCleanup?: readonly (() => void)[] }): BrowserWindow {
  const window = new BrowserWindow({
    title: options.title ?? APP_TITLE,
    width: 1280,
    height: 800,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: TRAFFIC_LIGHT_POSITION,
    webPreferences: mainWindowWebPreferences(join(import.meta.dirname, '../preload/index.cjs'), { devTools: !app.isPackaged }),
  });

  // The window title is set by the main process; a page title would replace it.
  window.on('page-title-updated', (event) => event.preventDefault());

  // The app window needs no web permission (camera, notifications and the like).
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);

  if (options.show) window.once('ready-to-show', () => window.show());

  // Links open in the default browser; the app window never navigates away from the app.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const decision = decideWindowOpen(url);
    if (decision.openExternal) void shell.openExternal(decision.openExternal);
    return { action: decision.action };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());

  const devUrl = devServerUrl(app);
  let generation = 0;
  const load = (): Promise<void> => {
    const current = ++generation;
    return Promise.resolve(devUrl ? window.loadURL(devUrl) : window.loadFile(join(import.meta.dirname, '../renderer/index.html')))
      .catch(error => { if (current === generation) throw error; });
  };
  let lastCrash = -Infinity;
  let prompting = false;
  let closed = false;
  let pageGone = (): void => undefined;
  window.once('closed', () => { closed = true; });
  const stopped = (): boolean => closed || options.closing?.() === true;
  /** Loads the page and fails when its process ends before that is done. */
  const reload = (): Promise<void> =>
    new Promise((resolve, reject) => {
      pageGone = () => reject(new Error('The page stopped again.'));
      lastCrash = Date.now();
      load().then(resolve, reject);
    });
  const offerReload = async (): Promise<void> => {
    if (!options.show || prompting || stopped()) return;
    prompting = true;
    try {
      for (let detail = 'Reload the page or quit Agide.'; ; ) {
        // Escape gives Reload: Quit ends the sessions.
        const answer = await dialog.showMessageBox(window, { type: 'error', message: 'The app page stopped.', detail, buttons: ['Reload', 'Quit'], defaultId: 0, cancelId: 0 });
        if (stopped()) return;
        if (answer.response === 1) return app.quit();
        try {
          return await reload();
        } catch (error) {
          if (stopped()) return;
          console.error(error);
          detail = `The page could not be reloaded: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
    } catch (error) {
      console.error(error);
    } finally { prompting = false; }
  };
  window.webContents.on('render-process-gone', (_event, details) => {
    for (const cleanup of options.pageCleanup ?? []) {
      try { cleanup(); } catch (error) { console.error(error); }
    }
    if (details.reason === 'clean-exit' || stopped()) return;
    if (prompting) return pageGone();
    const repeated = Date.now() - lastCrash < 60_000;
    lastCrash = Date.now();
    if (repeated) void offerReload();
    else void load().catch(() => offerReload());
  });
  void load().catch(error => { console.error(error); if (lastCrash === -Infinity) void offerReload(); });
  return window;
}
