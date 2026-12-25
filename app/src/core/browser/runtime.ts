import type { PageSession } from './PageSession';
import type { BrowserTabState } from './types';

/** What the Electron side knows about a tab's page right now. */
export interface TabInfo {
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly crashed: boolean;
  /** The id of the tab's web contents, which the extension toolbar names its tab by; absent in runs without Electron. */
  readonly contentsId?: number;
  /** Whether the view has committed a document, `about:blank` included; false for a view that never started a load. Absent in runs without Electron. */
  readonly committed?: boolean;
}

export type HistoryAction = 'back' | 'forward' | 'reload' | 'stop';

/**
 * The Electron side of a tab as the core sees it (0026 section 1): a view per recorded leaf, created on demand,
 * a debugger attached on the first tool call. Implemented by `main/browser`; tests use a fake.
 */
export interface TabRuntime {
  /** Creates the view when needed (restored tabs have none until shown or called) and loads the tab's URL. */
  ensure(leafId: string, state: BrowserTabState): void;
  info(leafId: string): TabInfo | undefined;
  /** The page of a tab with the debugger attached; attaches on the first call. */
  page(leafId: string): Promise<PageSession>;
  /** Detaches the debugger, such as when observation goes off. */
  detach(leafId: string): void;
  /** Loads a URL that passed the address policy; checks the call immediately before starting the load. */
  load(leafId: string, url: string, beforeLoad?: () => void): Promise<void>;
  history(leafId: string, action: HistoryAction): void;
  destroy(leafId: string): void;
  /**
   * Frames of the tab whose origin is `chrome-extension:`, from the main process's frame tree. 0 for a tab
   * without a view. A runtime that has no frame tree leaves the method out, and callers count 0.
   */
  extensionFrames?(leafId: string): number;
}

/** A page event the module turns into state, digest and tree changes. */
export type TabEvent =
  | { readonly type: 'navigated'; readonly leafId: string; readonly url: string; readonly title: string; readonly history?: NonNullable<BrowserTabState['history']> }
  | { readonly type: 'title'; readonly leafId: string; readonly title: string }
  | { readonly type: 'crashed'; readonly leafId: string }
  | { readonly type: 'dialog'; readonly leafId: string; readonly open: boolean }
  | { readonly type: 'focus'; readonly leafId: string; readonly focused: boolean }
  /** A cross-service link or `window.open`: the module opens a tab of the target service next to the source. */
  | { readonly type: 'open_tab'; readonly leafId: string; readonly url: string }
  | { readonly type: 'download_blocked'; readonly leafId: string }
  /** A key chord that belongs to the app, pressed while the tab had the keyboard; the page never saw it. */
  | { readonly type: 'shortcut'; readonly leafId: string; readonly shortcut: 'quickbar' };
