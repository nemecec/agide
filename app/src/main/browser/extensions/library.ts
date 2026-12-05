import { fileURLToPath } from 'node:url';
import type { PopupLike } from './extensionPages';
import type { DelegateLike, RouterLike } from './senderBinding';

/**
 * electron-chrome-extensions 4.10.0, as far as the host uses it. Its registration of the `crx` scheme runs only while the app is
 * not ready, so the library is imported while the main bundle is evaluated, by a top-level await before `app.whenReady`; a load at
 * the first `prepare` would leave the action icons blocked by the app window's CSP. The import happens only in Electron: a unit
 * run in plain Node, where the library cannot import Electron, never loads it. The imports name their modules literally, so the
 * scan of process starts (`hostToolsGuard.test.ts`) reads them.
 *
 * The library writes through the `debug` package, a direct dependency of the app at the version the library resolves, so
 * `import('debug')` here and the library's own import load the same file and share one instance. Right after the library's
 * import, before any of its code runs a call, the host calls `disable()` on that instance. That switches off every namespace of
 * the instance in the main process, the library's and those of any other package that writes through the same `debug`, so a
 * `DEBUG` variable in the app's environment prints nothing through it. A package with a copy of `debug` of its own is not
 * reached. The library writes no line while it is imported. `disable()` also deletes `DEBUG` from the environment; the host
 * sets it again, so the processes the app starts later get the environment they had before.
 *
 * A library that does not load (a missing file or dependency, a packaged layout without the preload) leaves the app running
 * without extensions: the failure is logged in one line and the module gets no library.
 */

/** The callbacks the host gives the library (`ChromeExtensionImpl`) and the session. */
export interface LibraryOptions {
  readonly session: object;
  createTab(details: { readonly url?: string }): Promise<[object, object]>;
  selectTab(tab: object, window: object): void;
  removeTab(tab: object, window: object): void;
  createWindow(details: { readonly url?: string | string[]; readonly width?: number; readonly height?: number }): Promise<object>;
  removeWindow(window: object): void;
  requestPermissions(): Promise<boolean>;
}

/** Internal: the session's tab and window store of the library, as the host's call rules read it. */
export interface LibraryStore {
  getTabById(tabId: number): object | undefined;
  getActiveTabOfCurrentWindow(): object | undefined;
}

/** One library instance: one per session, created at most once (its constructor throws for a second one). */
export interface LibraryInstance {
  addTab(tab: object, window: object): void;
  removeTab(tab: object): void;
  selectTab(tab: object): void;
  /** Internal: the router of the session with the shared routing delegate and the event sender, and the store. */
  readonly ctx: {
    readonly router: RouterLike & { readonly delegate: DelegateLike; sendEvent: (target: string | undefined, eventName: string, ...args: unknown[]) => unknown };
    readonly store: LibraryStore;
  };
  on(event: 'browser-action-popup-created', listener: (popup: PopupLike) => void): unknown;
}

export interface LoadedLibrary {
  readonly ElectronChromeExtensions: (new (options: LibraryOptions) => LibraryInstance) & {
    /** Answers `crx://extension-icon/...` in the session, for the toolbar's icons. */
    handleCRXProtocol(session: object): void;
  };
  /** How the library turns a partition name of the remote channel or of a `crx:` address into a session. */
  readonly setSessionPartitionResolver: (resolver: (partition: string) => object) => void;
  /** The library's preload, registered by the library under `crx-mv2-preload` and `crx-mv3-preload`. */
  readonly preloadPath: string;
}

export interface LoadOptions {
  readonly inElectron: boolean;
  readonly env: Record<string, string | undefined>;
  /** `import('electron-chrome-extensions')`. */
  readonly importLibrary: () => Promise<unknown>;
  /** `import('debug')`: the instance the library writes through. */
  readonly importDebug: () => Promise<{ readonly default: { disable(): string } }>;
  /** The file of the package's `preload` export. */
  readonly preloadPath: () => string;
}

export async function loadLibrary(options: LoadOptions): Promise<LoadedLibrary | undefined> {
  if (!options.inElectron) return undefined;
  try {
    const module = (await options.importLibrary()) as Pick<LoadedLibrary, 'ElectronChromeExtensions' | 'setSessionPartitionResolver'>;
    const variable = options.env['DEBUG'];
    (await options.importDebug()).default.disable();
    if (variable !== undefined) options.env['DEBUG'] = variable;
    return { ElectronChromeExtensions: module.ElectronChromeExtensions, setSessionPartitionResolver: module.setSessionPartitionResolver, preloadPath: options.preloadPath() };
  } catch {
    console.error('extensions: the extension library did not load; the app runs without extensions');
    return undefined;
  }
}

/** The library in the Electron main process; undefined in plain Node. */
export const LIBRARY: LoadedLibrary | undefined = await loadLibrary({
  inElectron: process.versions['electron'] !== undefined,
  env: process.env,
  importLibrary: () => import('electron-chrome-extensions'),
  importDebug: () => import('debug'),
  preloadPath: () => fileURLToPath(import.meta.resolve('electron-chrome-extensions/preload')),
});
