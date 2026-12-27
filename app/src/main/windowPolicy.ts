import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface FrameOrigins {
  /** `file:` URL of the directory that holds the built renderer. */
  readonly rendererDirUrl: string;
  /** The dev server of `pnpm dev`; absent in a packaged app, so the privileged preload loads only the app's own page. */
  readonly devServerUrl?: string | undefined;
}

/** True for a frame URL that belongs to the app: its own built page, or the dev server. A URL that does not parse is foreign. */
export function isAppFrameUrl(url: string, origins: FrameOrigins): boolean {
  if (url.startsWith(`${origins.rendererDirUrl}/`)) return true;
  if (origins.devServerUrl === undefined) return false;
  try {
    return new URL(url).origin === new URL(origins.devServerUrl).origin;
  } catch {
    return false;
  }
}

/** The dev server of `pnpm dev`. A packaged app ignores it, so the privileged preload loads only the app's own page. */
export function devServerUrl(app: { readonly isPackaged: boolean }): string | undefined {
  return app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL'];
}

const RENDERER_DIR_URL = pathToFileURL(join(import.meta.dirname, '../renderer')).href;

/** True for a frame URL of the app that runs. */
export const isPageOf = (app: { readonly isPackaged: boolean }, url: string): boolean => isAppFrameUrl(url, { rendererDirUrl: RENDERER_DIR_URL, devServerUrl: devServerUrl(app) });

/**
 * The window that shows the app's own page. The windows of a web page's sign-in and of extensions are in the same list, in an
 * order that Electron does not promise, so no other window may stand in for the app window.
 */
export function findAppWindow<W extends { isDestroyed(): boolean; readonly webContents: { getURL(): string } }>(windows: readonly W[], isAppFrame: (url: string) => boolean): W | undefined {
  return windows.find((window) => !window.isDestroyed() && isAppFrame(window.webContents.getURL()));
}

export interface WindowOpenDecision {
  readonly action: 'deny';
  /** Set for a web link, which the default browser opens. */
  readonly openExternal?: string;
}

/** A page of the app never opens a window of its own; a web link goes to the default browser. */
export function decideWindowOpen(url: string): WindowOpenDecision {
  return /^https?:/.test(url) ? { action: 'deny', openExternal: url } : { action: 'deny' };
}

/** The renderer is sandboxed and isolated and has no Node. Its DevTools, which reach `window.api`, are for development builds only. */
export function mainWindowWebPreferences(preloadPath: string, options: { readonly devTools: boolean }) {
  return { preload: preloadPath, contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: options.devTools } as const;
}
