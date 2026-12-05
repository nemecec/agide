import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkUrl } from '../../../core/browser/addressPolicy';
import { SERVICE_IDS } from '../../../core/browser/extensions/schemas';
import type { ExtensionId } from '../../../core/browser/extensions/types';
import { serviceForHost } from '../../../core/browser/services';
import type { ServiceId } from '../../../core/browser/types';
import { partitionName } from '../../../core/profile/partition';
import { isTrustedSource } from '../../ipcPolicy';
import { isAppFrameUrl } from '../../windowPolicy';
import type { WindowLike } from './extensionPages';
import type { HostDeps } from './ExtensionHost';
import type { FrameEventLike, IpcLike } from './senderBinding';

/**
 * The Electron side of the host's dependencies: the app window, the trusted-sender check, extension windows and the tab catalog.
 * The parts of Electron come in as a parameter, so the module imports Electron only inside Electron, as `library.ts` does.
 */

interface AppWindowLike {
  isDestroyed(): boolean;
  once(event: 'closed', listener: () => void): unknown;
  readonly webContents: { getURL(): string };
}

export interface ElectronParts {
  readonly ipcMain: IpcLike;
  readonly app: {
    readonly isPackaged: boolean;
    getPath(name: 'appData'): string;
    on(event: 'browser-window-created', listener: (event: unknown, window: AppWindowLike) => void): unknown;
    removeListener(event: 'browser-window-created', listener: (event: unknown, window: AppWindowLike) => void): unknown;
  };
  readonly session: {
    readonly defaultSession: object;
    fromPartition(partition: string): { clearStorageData(options: { readonly origin: string }): Promise<void> };
  };
  readonly BrowserWindow: {
    getAllWindows(): AppWindowLike[];
    fromWebContents(contents: never): object | null;
    new (options: Record<string, unknown>): WindowLike;
  };
  readonly BaseWindow: new (options: Record<string, unknown>) => { isDestroyed(): boolean; close(): void };
}

/** Electron in the main process; undefined in plain Node, where the package only names the binary. */
export const ELECTRON: ElectronParts | undefined = process.versions['electron'] === undefined ? undefined : ((await import('electron')) as unknown as ElectronParts);

/** The built renderer next to the main bundle, as `window.ts` has it. */
const RENDERER_DIR_URL = pathToFileURL(join(import.meta.dirname, '../renderer')).href;

/** True for a frame of the app's own page or, in a build that is not packaged, of the dev server. */
export function appFrameCheck(isPackaged: boolean, rendererDirUrl: string = RENDERER_DIR_URL): (url: string) => boolean {
  return (url) => isAppFrameUrl(url, { rendererDirUrl, devServerUrl: isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'] });
}

/**
 * Clears what the extension stored in each service's session, whether or not it is loaded there. A service whose partition
 * folder does not exist has nothing stored and is left alone, so no folder is created for it.
 */
export async function clearExtensionData(electron: { readonly session: Pick<ElectronParts['session'], 'fromPartition'> }, dataDir: string, extensionId: ExtensionId): Promise<void> {
  const services = SERVICE_IDS.filter((service) => existsSync(join(dataDir, 'Partitions', service)));
  await Promise.all(services.map((service) => electron.session.fromPartition(partitionName(service)).clearStorageData({ origin: `chrome-extension://${extensionId}` })));
}

export type ElectronHostOptions = Pick<HostDeps, 'library' | 'hidden' | 'enabledFor' | 'ready' | 'stubPreloads' | 'recordBlocked' | 'emit' | 'adopt' | 'openTab' | 'revealLeaf' | 'removeLeaf' | 'folderOf'> & {
  readonly electron: ElectronParts;
  readonly isAppFrame: (url: string) => boolean;
};

/** An http or https address that the address policy lets the user open, in its normal form. */
export function userAddress(url: string): string | undefined {
  const verdict = checkUrl(url, 'user');
  return verdict.allow && /^https?:/.test(verdict.url) ? verdict.url : undefined;
}

/** The service of the address's host; a sign-in host or an address that does not parse is `web`. */
export function serviceForUrl(url: string): ServiceId {
  try {
    return serviceForHost(new URL(url).hostname) ?? 'web';
  } catch {
    return 'web';
  }
}

export function electronHostDeps(options: ElectronHostOptions): HostDeps {
  const { electron, isAppFrame } = options;
  let parking: { isDestroyed(): boolean; close(): void } | undefined;
  const appWindow = (): AppWindowLike | undefined => electron.BrowserWindow.getAllWindows().find((window) => !window.isDestroyed() && isAppFrame(window.webContents.getURL()));
  return {
    ...options,
    ipcMain: electron.ipcMain,
    tabWindow: () => {
      const window = appWindow();
      if (window !== undefined) return window;
      if (parking === undefined || parking.isDestroyed()) parking = new electron.BaseWindow({ show: false, width: 1280, height: 800, skipTaskbar: true });
      return parking;
    },
    closeParking: () => {
      if (parking !== undefined && !parking.isDestroyed()) parking.close();
      parking = undefined;
    },
    // Each window that closes is checked: once no window shows the app page, the app window is gone.
    watchAppWindow: (gone) => {
      let watching = true;
      const check = (): void => {
        if (watching && appWindow() === undefined) gone();
      };
      const watch = (_event: unknown, window: AppWindowLike): void => void window.once('closed', check);
      for (const window of electron.BrowserWindow.getAllWindows()) watch(undefined, window);
      electron.app.on('browser-window-created', watch);
      return () => {
        watching = false;
        electron.app.removeListener('browser-window-created', watch);
      };
    },
    appSession: electron.session.defaultSession,
    isAppWindowMainFrame: (event: FrameEventLike) =>
      isTrustedSource(
        {
          inAppWindow: electron.BrowserWindow.fromWebContents(event.sender as never) !== null,
          isMainFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
          frameUrl: event.senderFrame?.url ?? '',
        },
        isAppFrame,
      ),
    createWindow: (windowOptions) => new electron.BrowserWindow(windowOptions),
    userAddress,
    serviceForUrl,
    now: () => Date.now(),
  };
}
