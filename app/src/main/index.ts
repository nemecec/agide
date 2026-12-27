import { REPORTED_START_FAILURE } from './startFailureCode';
import { startFailure as reportStartFailure, profileStartFailure } from './startFailure';
import { quitGate, relaunchArgs } from './quitGate';
import { disposeAll, MODULE_DISPOSAL_DEADLINE_MS, QUIT_DEADLINE_MS } from './disposeAll';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { CommandRegistry } from '../core/commands/index';
import { createAppEventBus } from '../core/events/index';
import { writeLastProfile } from '../core/profile/index';
import { openStore } from '../core/store/index';
import { ElectronViews } from './browser/ElectronViews';
import { wireAppearance, type AppearanceTestHook, type AppearanceWiring } from './appearanceIpc';
import { disableFeatures } from './chromiumFeatures';
import { logErrorsOfClosing } from './closingErrors';
import { createDesktop } from './desktop';
import { isFocusRequest } from './focusRequest';
import { registerIpc } from './ipc';
import { initModules, type InitializedModules } from './modules';
import { bootProfile, type BootResult } from './profileBoot';
import { installProfileHost } from './profileHost';
import { createProfileLauncher } from './profileLauncher';
import { startOrExit } from './startedModules';
import { APP_TITLE, appWindow, createMainWindow } from './window';
import { protectUnsavedText } from './unsavedText';
import { wireWindowTitle } from './windowTitle';

/**
 * Environment:
 * - `AGIDE_ROOT`: app root holding `profiles/` and `registry/`; tests pass a temporary one.
 * - `AGIDE_PROFILE`: profile to open when `--profile` is absent.
 * - `AGIDE_USER_DATA`: data directory of one unnamed profile (without `AGIDE_ROOT`); tests pass a temporary one.
 * - `AGIDE_HIDDEN=1`: never show the window (end-to-end tests).
 * - `AGIDE_TEST_HOOKS=1`: install the test hooks for a window that is shown (the visual check).
 */
const showWindow = process.env['AGIDE_HIDDEN'] !== '1';

/** Test hooks of hidden runs, read through `app.evaluate`. */
const HOOKS_KEY = '__agideTestHooks';
interface TestHooks {
  focusRequests: unknown[];
  appearance?: AppearanceTestHook;
}

disableFeatures(app.commandLine);

const startFailure = (error: unknown, file: string): void => reportStartFailure(error, file, showWindow);
const boot: BootResult | { kind: 'failed' } = (() => {
  try { return bootProfile({ argv: process.argv.slice(1), env: process.env, defaultRoot: join(app.getPath('appData'), 'agide') }); }
  catch (error) {
    startFailure(error, process.env['AGIDE_ROOT'] ?? join(app.getPath('appData'), 'agide'));
    return { kind: 'failed' as const };
  }
})();
if (boot.kind === 'profile') {
  app.setPath('userData', boot.dataDir);
  app.setPath('sessionData', boot.dataDir);
} else if (boot.kind === 'legacy') {
  app.setPath('userData', process.env['AGIDE_USER_DATA'] ?? app.getPath('userData'));
}

let modules: InitializedModules | undefined;
let disposeIpc: (() => void) | undefined;
let appearance: AppearanceWiring | undefined;
let disposeWindowTitle: (() => void) | undefined;
let closeDb: (() => void) | undefined;
let mainWindow: BrowserWindow | undefined;
let browserViews: ElectronViews | undefined;

function focusMainWindow(): void {
  const window = appWindow();
  if (!window) return;
  if (window.isMinimized()) window.restore();
  app.focus({ steal: true });
  window.focus();
}

let startFailurePath: string | undefined;

async function start(): Promise<void> {
  const dataDir = app.getPath('userData');
  startFailurePath = join(dataDir, 'app.db');
  const db = openStore(startFailurePath);
  startFailurePath = dataDir;
  closeDb = () => db.close();
  const events = createAppEventBus();
  const commands = new CommandRegistry();
  const profile = boot.kind === 'profile' ? boot.resolved : undefined;
  const desktop = createDesktop({ quiet: !showWindow });
  if (boot.kind === 'profile' && boot.notice) desktop.notify({ title: APP_TITLE, body: boot.notice });

  if (profile) {
    installProfileHost({
      open: createProfileLauncher({
        ownId: profile.id,
        focusOwnWindow: focusMainWindow,
        executable: process.execPath,
        appArgs: process.defaultApp ? [process.argv.slice(1).find((arg) => !arg.startsWith('-')) ?? ''] : [],
        env: process.env,
        onFailure: (id, error) => profileStartFailure(error, modules?.services.profile.store.list().find(item => item.id === id)?.name ?? id, desktop),
      }),
    });
  }

  browserViews = new ElectronViews({ mainWindow: () => mainWindow, dataDir: app.getPath('userData') });
  modules = await initModules({
    events,
    commands,
    db,
    dataDir,
    protectedReadDirs: [app.getPath('logs'), app.getPath('crashDumps')],
    desktop,
    browserViews,
    ...(profile ? { profile } : {}),
  });
  disposeIpc = registerIpc(commands, events);
  appearance = wireAppearance(modules.services.theme);
  const hooks = (globalThis as Record<string, unknown>)[HOOKS_KEY] as TestHooks | undefined;
  if (hooks) hooks.appearance = appearance.hook;

  const pageCleanup = [
    () => { void commands.invoke('inbox_set_viewing', {}, { kind: 'ui' }); },
    () => browserViews?.clearPlacements(),
    () => browserViews?.resume(),
  ];
  const baseTitle = boot.kind === 'profile' ? `${boot.definition.name} · ${APP_TITLE}` : APP_TITLE;
  // The latest title, so that a window made on `activate` starts with it.
  let windowTitle = baseTitle;
  mainWindow = createMainWindow({ show: showWindow, title: windowTitle, closing: () => shutdown.closing, pageCleanup });
  protectUnsavedText(mainWindow, !showWindow);
  // The hidden window that parks browser views must not keep the app alive after the app window closed.
  mainWindow.once('closed', () => browserViews?.dispose());
  if (profile) {
    const remember = (): void => writeLastProfile(profile.root, profile.id);
    mainWindow.on('focus', remember);
    remember();
  }

  disposeWindowTitle = wireWindowTitle({
    events,
    tree: modules.services.tree,
    base: baseTitle,
    setTitle: (title) => {
      windowTitle = title;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(title);
    },
  });

  app.on('activate', () => {
    if (shutdown.closing) { reopen = true; return; }
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow({ show: showWindow, title: windowTitle, closing: () => shutdown.closing, pageCleanup });
      protectUnsavedText(mainWindow, !showWindow);
    }
  });
}

let disposing: Promise<void> | undefined;

/** Disposes what the start has made, the modules before the views and the database that they use. A second call waits for the first. */
function disposeApp(): Promise<void> {
  disposing ??= disposeAll([
    { dispose: () => closeDb?.() },
    { dispose: () => browserViews?.dispose() },
    { name: 'modules', timeoutMs: MODULE_DISPOSAL_DEADLINE_MS, dispose: () => modules?.dispose() },
    { dispose: () => disposeWindowTitle?.() },
    { dispose: () => appearance?.dispose() },
    { dispose: () => disposeIpc?.() },
  ]);
  return disposing;
}

app.on('window-all-closed', () => app.quit());
logErrorsOfClosing(app, { add: (log) => process.on('uncaughtException', log), remove: (log) => process.off('uncaughtException', log) });

// Backstop for every webContents that is neither the app window nor one the browser module built (0026 section
// 5). Electron emits the event while a view is still being constructed, before the module can record it, so the
// check runs one turn later.
app.on('web-contents-created', (_event, contents) => {
  setImmediate(() => {
    if (contents.isDestroyed() || contents.getType() !== 'window') return;
    if (contents === mainWindow?.webContents || browserViews?.owns(contents)) return;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
});

let reopen = false;
// Disposal is asynchronous, so a quit is held and the app exits once the modules are disposed.
// `app.exit` follows in place of a second `app.quit`: under Playwright a second `app.quit` does not quit.
const shutdown = quitGate({
  deadlineMs: QUIT_DEADLINE_MS,
  report: error => console.error(error),
  dispose: disposeApp,
  exit: () => {
    if (reopen && boot.kind === 'profile') app.relaunch({ args: relaunchArgs(process.defaultApp ? [process.argv.slice(1).find(arg => !arg.startsWith('-')) ?? ''] : [], boot.resolved.id) });
    else if (reopen) app.relaunch();
    app.exit(0);
  },
});
app.on('will-quit', event => shutdown.quit(event));

function onSecondInstance(additionalData: unknown): void {
  if (shutdown.closing) { reopen = true; return; }
  const hooks = (globalThis as Record<string, unknown>)[HOOKS_KEY] as TestHooks | undefined;
  hooks?.focusRequests.push(additionalData);
  focusMainWindow();
}

if (!showWindow || process.env['AGIDE_TEST_HOOKS'] === '1') (globalThis as Record<string, unknown>)[HOOKS_KEY] = { focusRequests: [] } satisfies TestHooks;

if (boot.kind === 'failed') {
  app.exit(showWindow ? REPORTED_START_FAILURE : 1);
} else if (boot.kind === 'busy') {
  startFailure('Another Agide instance is running. Quit it and start again.', process.env['AGIDE_ROOT'] ?? join(app.getPath('appData'), 'agide'));
  app.exit(showWindow ? REPORTED_START_FAILURE : 1);
} else {
  // The lock is keyed to `userData`, so each profile has its own; a second start of one profile exits here
  // and the running process gets `second-instance` with the request.
  const lockData = boot.kind === 'profile' ? { profileId: boot.resolved.id, action: 'focus' } : undefined;
  const gotLock = lockData ? app.requestSingleInstanceLock(lockData) : app.requestSingleInstanceLock();
  if (!gotLock) {
    app.exit(0);
  } else {
    app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
      if (boot.kind === 'profile' && !isFocusRequest(additionalData, boot.resolved.id)) return;
      onSecondInstance(additionalData);
    });
    void app.whenReady().then(() => startOrExit({
      start,
      dispose: disposeApp,
      failed: (error) => startFailure(error, startFailurePath ?? app.getPath('userData')),
      report: (error) => console.error(error),
      exit: (code) => app.exit(showWindow ? REPORTED_START_FAILURE : code),
    }));
  }
}
