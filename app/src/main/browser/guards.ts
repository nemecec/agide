import { ALLOWED_PERMISSIONS, checkUrl, decideTopLevel, decideWindowOpen, SignInTrack, type TopLevelDecision } from '../../core/browser/addressPolicy';
import type { ServiceId } from '../../core/browser/types';
import { parsedUrl } from '../../core/browser/redaction';
import { isUnderDataDir } from '../../core/profile/partition';

/** The parts of an Electron `webContents` the guards use, so the unit tests need no Electron. `createWindow` has Electron's types. */
export interface GuardedContents {
  on(event: string, listener: (...args: any[]) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow'; overrideBrowserWindowOptions?: object; createWindow?: (options: any) => any }): void;
}

/** What a page, tab or pop-up, runs with. */
export const PAGE_PREFERENCES = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  // From the second dialog of a page on, the box offers to stop them, so a loop of dialogs cannot keep the app's window.
  safeDialogs: true,
  safeDialogsMessage: 'Stop the dialogs of this page',
} as const;

export interface GuardHooks {
  /** The tab opens another tab next to itself (cross-service link, `window.open`). */
  openTab(url: string): void;
  /** A navigation was cancelled; `reason` is for logs and tests. */
  blocked?(url: string, reason: string): void;
  /**
   * Decides a sub-frame navigation (`redirect` false) or redirect to a `chrome-extension:` address. True lets it
   * through; false leaves it to the scheme rule, which refuses it. Without a hook no extension frame loads.
   */
  extensionFrame?(url: string, redirect: boolean): boolean;
  /** Whether the page gets a sign-in window; false when it has opened too many. */
  mayOpenWindow?(): boolean;
  /**
   * Builds the window of an allowed sign-in pop-up around the contents in Electron's `options` and returns them. The
   * other options hold what the page asked for (a frame, a title, a place on top), so they are not used.
   */
  signInWindow?(options: { readonly webContents?: unknown }): unknown;
}

function isExtensionAddress(raw: string): boolean {
  try {
    return new URL(raw).protocol === 'chrome-extension:';
  } catch {
    return false;
  }
}

/** A hook that fails refuses the frame; the exception must not leave the navigation listener. */
function extensionFrameAllowed(hooks: GuardHooks, url: string, redirect: boolean): boolean {
  try {
    return hooks.extensionFrame?.(url, redirect) === true;
  } catch {
    return false;
  }
}

interface NavigationDetails {
  readonly url: string;
  readonly isMainFrame?: boolean;
  preventDefault(): void;
}

/** The scheme rule for every frame, `topLevel` for the main frame, and no webview. */
function guardNavigation(contents: GuardedContents, hooks: GuardHooks, topLevel: (url: string, redirect: boolean) => TopLevelDecision): void {
  const check = (redirect: boolean) => (details: NavigationDetails) => {
    if (details.isMainFrame === false) {
      if (isExtensionAddress(details.url) && extensionFrameAllowed(hooks, details.url, redirect)) return;
      const verdict = checkUrl(details.url, 'page');
      if (!verdict.allow) {
        details.preventDefault();
        hooks.blocked?.(details.url, verdict.reason);
      }
      return;
    }
    const decision = topLevel(details.url, redirect);
    if (decision.action === 'allow') return;
    details.preventDefault();
    if (decision.action === 'open_tab') hooks.openTab(decision.url);
    else hooks.blocked?.(details.url, decision.reason);
  };
  contents.on('will-navigate', check(false));
  contents.on('will-frame-navigate', check(false));
  contents.on('will-redirect', check(true));
  contents.on('will-attach-webview', (event: { preventDefault(): void }) => event.preventDefault());
}

/**
 * Navigation, window.open and webview policy of one browser webContents (0026 section 5). Attached before the
 * first `loadURL`, so no load escapes it.
 */
export function attachGuards(contents: GuardedContents, service: ServiceId, hooks: GuardHooks): void {
  const track = new SignInTrack(service);
  contents.on('did-start-navigation', (details: { readonly url: string; readonly isMainFrame: boolean; readonly isSameDocument: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) track.started(details.url);
  });
  contents.on('did-navigate', (_event: unknown, url: string) => track.committed(url));
  contents.on('did-navigate-in-page', (_event: unknown, url: string, isMainFrame: boolean) => {
    if (!isMainFrame) return;
    track.started(url);
    track.committed(url);
  });
  guardNavigation(contents, hooks, (url, redirect) => {
    if (redirect) track.redirected(url);
    return decideTopLevel({ current: service, url, source: 'page', redirect, signingIn: track.signingIn });
  });
  contents.setWindowOpenHandler(({ url }) => {
    const decision = decideWindowOpen({ current: service, url });
    if (decision.action === 'allow-signin-popup') {
      if (hooks.mayOpenWindow?.() === false) return { action: 'deny' };
      const build = hooks.signInWindow?.bind(hooks);
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: PAGE_PREFERENCES }, ...(build === undefined ? {} : { createWindow: build }) };
    }
    if (decision.openTab) hooks.openTab(decision.openTab.url);
    else hooks.blocked?.(url, 'window.open target is not allowed');
    return { action: 'deny' };
  });
}

/**
 * The policy of a sign-in pop-up. It goes to any website, because a sign-in passes through several hosts and ends on
 * the page that asked for it; a tab in its place would lose the form and the opener. It opens no windows of its own.
 */
export function attachPopupGuards(contents: GuardedContents): void {
  guardNavigation(contents, { openTab: () => undefined }, (url) => {
    const verdict = checkUrl(url, 'page');
    return verdict.allow ? { action: 'allow' } : { action: 'cancel', reason: verdict.reason };
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

const TITLE_HOST_LENGTH = 48;

/** The title of a sign-in pop-up: the host of its page. A long host shows its end, which names the owner of the site. */
export function signInTitle(url: string): string {
  const { protocol, host } = parsedUrl(url) ?? { protocol: 'https:', host: '' };
  const shown = host.length <= TITLE_HOST_LENGTH ? host : `…${host.slice(-TITLE_HOST_LENGTH)}`;
  return `${protocol === 'http:' ? 'http://' : ''}${shown || 'unknown page'} – sign-in window`;
}

/** The parts of an Electron `Session` the partition setup uses. */
export interface GuardedSession {
  setPermissionRequestHandler(handler: ((contents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null): void;
  setPermissionCheckHandler(handler: ((contents: unknown, permission: string) => boolean) | null): void;
  setDevicePermissionHandler(handler: (() => boolean) | null): void;
  setDisplayMediaRequestHandler(handler: ((request: unknown, callback: (streams: object) => void) => void) | null): void;
  getStoragePath(): string | null | undefined;
}

/**
 * Denies every permission except fullscreen and sanitized clipboard writes, devices and screen capture (0026 section 2).
 * A sign-in pop-up (`isPopup`) gets no fullscreen, in which its title is not shown.
 * With `dataDir` it also refuses a partition whose storage lies outside the profile's data directory, so site data
 * of one profile never lands in another's.
 */
export function setupPartition(session: GuardedSession, dataDir?: string, isPopup: (contents: unknown) => boolean = () => false): void {
  const storage = dataDir === undefined ? undefined : session.getStoragePath();
  if (dataDir !== undefined && typeof storage === 'string' && !isUnderDataDir(storage, dataDir)) {
    throw new Error(`the browser partition stores its data outside the profile data directory: ${storage}`);
  }
  const granted = (contents: unknown, permission: string): boolean => ALLOWED_PERMISSIONS.includes(permission) && !(permission === 'fullscreen' && isPopup(contents));
  session.setPermissionRequestHandler((contents, permission, callback) => callback(granted(contents, permission)));
  session.setPermissionCheckHandler(granted);
  session.setDevicePermissionHandler(() => false);
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
}
