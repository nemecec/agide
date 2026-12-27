import { app, dialog, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { plainText } from '../renderer/panes/review/plainText';
import { createLeaveGuard } from './leaveGuard';

export function protectUnsavedText(window: BrowserWindow, quiet: boolean): void {
  let leaving = false;
  let crashed = false;
  let terminating = false;
  let terminationTimer: ReturnType<typeof setTimeout> | undefined;
  let reloading = false;
  let endQuery = (): void => undefined;
  const request = createLeaveGuard(
    async () => quiet || crashed || window.isDestroyed() ? [] : Promise.race([
      window.webContents.executeJavaScript('Promise.race([Promise.allSettled([Promise.resolve().then(() => window.__agideFlushLayout?.()), Promise.resolve().then(() => window.__agideFlushText?.())]), new Promise(resolve => setTimeout(resolve, 1200))]).then(() => window.__agideUnsavedTexts?.() ?? [])') as Promise<string[]>,
      // The text of a page that crashed is lost, and the page that loads in its place has none.
      new Promise<string[]>((resolve) => { endQuery = () => resolve([]); }),
    ]),
    async (texts) => {
      if (window.isDestroyed()) return true;
      const result = await dialog.showMessageBox(window, {
        type: 'warning', buttons: ['Keep editing', 'Leave without saving'], defaultId: 0, cancelId: 0,
        message: 'Leave without saving your text?',
        detail: texts === undefined ? 'The window did not answer. It may contain unsaved text.' : texts.map(text => plainText(text)).join('\n'),
      });
      if (terminating && result.response !== 1) { clearTimeout(terminationTimer); terminationTimer = undefined; terminating = false; }
      return result.response === 1;
    },
    (action) => {
      clearTimeout(terminationTimer);
      if (window.isDestroyed()) { if (action === 'quit') app.quit(); return; }
      if (action === 'reload' || action === 'forceReload') {
        reloading = true;
        if (action === 'reload') window.webContents.reload();
        else window.webContents.reloadIgnoringCache();
      }
      else { leaving = true; if (action === 'quit') app.quit(); else window.close(); }
    },
  );
  window.webContents.on('render-process-gone', () => { crashed = true; endQuery(); });
  window.webContents.on('did-finish-load', () => { reloading = false; crashed = false; });
  window.webContents.on('will-prevent-unload', event => {
    if (leaving || reloading || quiet) event.preventDefault();
    else void request('reload');
  });
  window.on('close', event => { if (!leaving && !quiet) { event.preventDefault(); void request('close'); } });
  const beforeQuit = (event: Electron.Event): void => { if (!leaving && !quiet) { event.preventDefault(); void request('quit'); } };
  app.on('before-quit', beforeQuit);
  const terminate = (): void => {
    if (leaving || window.isDestroyed()) return;
    terminating = true;
    if (terminationTimer === undefined) terminationTimer = setTimeout(() => { leaving = true; app.quit(); }, 5000);
    void request('quit');
  };
  process.on('SIGTERM', terminate);
  window.once('closed', () => { clearTimeout(terminationTimer); app.removeListener('before-quit', beforeQuit); });
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => { void request('reload'); } },
      { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => { void request('forceReload'); } },
      { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
