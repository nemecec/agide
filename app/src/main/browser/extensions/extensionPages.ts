import type { ExtensionId } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';

/**
 * Extension pages outside the tabs: the popup of an action and the windows an extension opens for its own pages. They are not
 * leaves: no tab number, no debugger, not listed to agents, not in window captures, and their console is never read. Each gets
 * the guards of an extension page.
 */

/** The parts of a `WebContents` the guards and the windows use. */
export interface PageContents {
  readonly id: number;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once?(event: string, listener: (...args: any[]) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
  loadURL(url: string): Promise<void>;
  isDestroyed(): boolean;
}

export interface WindowLike {
  /** The window id the library and `chrome.windows` use. */
  readonly id: number;
  readonly webContents: PageContents;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  isDestroyed(): boolean;
  /** Asks the page first, and a page with a `beforeunload` handler can refuse. */
  close(): void;
  /** Ends the window without asking the page. */
  destroy(): void;
}

const ownPrefix = (extensionId: ExtensionId): string => `chrome-extension://${extensionId}/`;

/**
 * The page's main frame navigates only within `chrome-extension://<own id>/`; `window.open` is denied (an extension opens tabs
 * through `chrome.tabs.create`, which the tab bridge decides); webviews are refused.
 */
export function attachExtensionPageGuards(contents: PageContents, extensionId: ExtensionId): void {
  const own = ownPrefix(extensionId);
  const mainFrameStaysOwn = (details: { url: string; isMainFrame?: boolean; preventDefault(): void }): void => {
    if (details.isMainFrame === false) return;
    if (!details.url.startsWith(own)) details.preventDefault();
  };
  contents.on('will-navigate', mainFrameStaysOwn);
  contents.on('will-redirect', mainFrameStaysOwn);
  contents.on('will-attach-webview', (event: { preventDefault(): void }) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

const WIDTH = { min: 320, max: 1200, default: 380 } as const;
const HEIGHT = { min: 240, max: 900, default: 600 } as const;

const clamp = (value: unknown, bounds: { readonly min: number; readonly max: number; readonly default: number }): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(bounds.max, Math.max(bounds.min, Math.floor(value))) : bounds.default;

/** The size of an extension window: what the extension asks for, clamped to 320 to 1,200 by 240 to 900. */
export function windowSize(details: { readonly width?: number; readonly height?: number }): { width: number; height: number } {
  return { width: clamp(details.width, WIDTH), height: clamp(details.height, HEIGHT) };
}

export interface ExtensionWindowsDeps {
  /** A hidden run never shows a window. */
  readonly hidden: boolean;
  /** `new BrowserWindow(options)`. */
  createWindow(options: Record<string, unknown>): WindowLike;
  /** Adds the contents to the ones the views own, so the deny-all backstop of `main/index.ts` leaves them to these guards. */
  adopt(contents: object): void;
}

export interface OpenWindowRequest {
  readonly session: object;
  /** The library instance of the session: the window's contents are registered as a tab so that `tabs.getCurrent` answers inside it. */
  readonly library: { addTab(tab: PageContents, window: object): void };
  readonly extensionId: ExtensionId;
  readonly url: string;
  readonly width?: number;
  readonly height?: number;
}

/** The windows that extensions open for their own pages, such as Bitwarden's pop-out. */
export class ExtensionWindows {
  /** The open windows with the extension each was opened for. */
  private readonly windows = new Map<WindowLike, ExtensionId>();

  constructor(private readonly deps: ExtensionWindowsDeps) {}

  async open(request: OpenWindowRequest): Promise<{ readonly contents: PageContents; readonly window: WindowLike }> {
    if (!request.url.startsWith(ownPrefix(request.extensionId))) throw new Error('an extension window shows only the extension\'s own pages');
    const window = this.deps.createWindow({
      show: !this.deps.hidden,
      ...windowSize(request),
      webPreferences: { session: request.session, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const contents = window.webContents;
    this.deps.adopt(contents);
    attachExtensionPageGuards(contents, request.extensionId);
    this.windows.set(window, request.extensionId);
    window.once('closed', () => this.windows.delete(window));
    request.library.addTab(contents, window);
    await contents.loadURL(request.url).catch(() => undefined);
    return { contents, window };
  }

  owns(window: object): boolean {
    return this.windows.has(window as WindowLike);
  }

  /** The window of the id is open and was opened for the extension. */
  ownsId(extensionId: ExtensionId, windowId: number): boolean {
    for (const [window, owner] of this.windows) if (window.id === windowId && owner === extensionId && !window.isDestroyed()) return true;
    return false;
  }

  /** The extension for which this host opened the open window that shows the contents. */
  ownerOfContents(contents: object): ExtensionId | undefined {
    for (const [window, owner] of this.windows) if (window.webContents === contents && !window.isDestroyed()) return owner;
    return undefined;
  }

  /** Closes the open window this host opened that shows the contents; false when there is none. */
  closeShowing(contents: object): boolean {
    for (const window of this.windows.keys()) {
      if (window.webContents !== contents || window.isDestroyed()) continue;
      this.remove(window);
      return true;
    }
    return false;
  }

  /** `chrome.windows.remove` and the library's `removeWindow`: only a window this host opened. */
  remove(window: object): void {
    if (!this.owns(window)) {
      if ((window as Partial<WindowLike>).isDestroyed?.() === true) return;
      throw new Error('the extension did not open this window');
    }
    const own = window as WindowLike;
    if (!own.isDestroyed()) own.close();
  }

  /** Ends every window: one that stays keeps the app alive after its own window closed. */
  dispose(): void {
    for (const window of [...this.windows.keys()]) {
      try {
        if (!window.isDestroyed()) window.destroy();
      } catch (error) {
        console.error('error closing extension window:', error);
      }
    }
    this.windows.clear();
  }
}

/** The library's `PopupView` as far as the host touches it. */
export interface PopupLike {
  readonly extensionId: ExtensionId;
  readonly browserWindow?: WindowLike;
  show(): void;
  destroy(): void;
}

export interface PopupDeps {
  readonly service: ServiceId;
  readonly hidden: boolean;
  adopt(contents: object): void;
  /** `browser.extension_popup_closed`, so the renderer returns focus to the button. */
  closed(service: ServiceId, extensionId: ExtensionId): void;
}

/**
 * What the host adds to the library's popup when the library announces it (`browser-action-popup-created`, right after the
 * window is made and before the backstop looks at it): the guards of an extension page, Escape closes it, the renderer hears
 * when it closes, and a hidden run never shows it.
 */
export function adoptPopup(popup: PopupLike, deps: PopupDeps): void {
  const window = popup.browserWindow;
  if (window === undefined || window.isDestroyed()) return;
  const contents = window.webContents;
  deps.adopt(contents);
  attachExtensionPageGuards(contents, popup.extensionId);
  contents.on('before-input-event', (event: { preventDefault(): void }, input: { type: string; key: string }) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape') return;
    event.preventDefault();
    popup.destroy();
  });
  let told = false;
  const tell = (): void => {
    if (told) return;
    told = true;
    deps.closed(deps.service, popup.extensionId);
  };
  window.once('closed', tell);
  contents.on('destroyed', tell);
  if (deps.hidden) popup.show = () => undefined;
}
