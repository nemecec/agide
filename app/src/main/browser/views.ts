import type { TabEvent, TabRuntime } from '../../core/browser/runtime';
import type { BrowserTabState, ServiceId } from '../../core/browser/types';
import type { Bounds } from '../../core/surfaces/types';
import type { ExtensionSessionHooks } from './extensions/hooks';

/** One visible view captured for a drag or a window capture. */
export interface ViewStill {
  readonly leafId: string;
  /** CSS pixels of the app window, as the renderer reported them. */
  readonly bounds: Bounds;
  /** `data:image/png;base64,...`; absent when the capture failed or stayed blank. */
  readonly dataUrl?: string;
}

/**
 * The Electron side of the browser module (0026 section 1): `WebContentsView` per recorded leaf, parking,
 * partitions and guards. `main/index.ts` passes the implementation through `ModuleContext.browserViews`; tests
 * that run without Electron leave it out or pass a fake. Owner: w-browser.
 */
export interface BrowserViews extends TabRuntime {
  /** Shows the view of a leaf at `bounds` (CSS pixels of the app window), or parks it. */
  place(leafId: string, bounds: Bounds, visible: boolean): void;
  /** Destroys the view and its webContents. */
  destroy(leafId: string): void;
  /** True from the end of the views on: a tab that opens then would stay in the tree without a page. */
  closing(): boolean;
  /** Page events of every view. */
  onEvent(listener: (event: TabEvent) => void): () => void;
  /** Keeps the debugger attached from load (`live` mode) or lets it detach after idle time again. */
  setLive(leafId: string, live: boolean): void;
  /** Captures every visible view and hides them; the renderer draws the stills in their slots. */
  suspend(): Promise<ViewStill[]>;
  /** Shows the views `suspend` hid. */
  resume(): void;
  /**
   * The views that are placed in the window now, with a capture of each view `capture` selects (all of them for
   * true, none for false, or the leaves a predicate accepts); the pixels of the others are never read. A capture
   * that is empty or fully transparent (no frame painted yet, or no display surface for a hidden window) is
   * tried again for up to `patienceMs`; a view that still has none is reported without `dataUrl`. Every call
   * to the capture is bounded, so the result arrives within the patience, or a fixed cap without patience.
   */
  visibleViews(capture: boolean | ((leafId: string) => boolean), patienceMs?: number): Promise<ViewStill[]>;
  clearSiteData(service: ServiceId): Promise<void>;
  openDevTools(leafId: string): void;
  zoom(leafId: string, factor: number): void;
  /**
   * Gives the keyboard to the tab, which is the one the user last clicked or focused; tools reveal tabs without taking keyboard
   * focus. A tab that no slot shows, or that an overlay hides, gets it when it shows a short time later and the user went nowhere
   * else. Another window that the user is in keeps the keyboard.
   */
  focus(leafId: string): void;
  /** True while an acting call runs: a download that starts is cancelled, and a press in the page is the agent's. */
  setActingProbe(probe: (leafId: string) => boolean): void;
  /** Decides whether a request of a tab may leave; a refused request is cancelled. */
  setRequestPolicy(policy: (leafId: string, url: string) => boolean): void;
  /** Opens a URL in the default browser (fallback of "Open in Chrome"). */
  openExternal(url: string): Promise<void>;
  /** The module gives the views its tab states, so a view can be created again for a restored tab. */
  setStateSource(source: (leafId: string) => BrowserTabState | undefined): void;
  /**
   * The extension host answers for the sessions, the tab bridge, the frame rule and the requests; `NO_EXTENSIONS`
   * until it is set. A fake that stands in for the views leaves it out, so callers use `?.`.
   */
  setExtensionHooks?(hooks: ExtensionSessionHooks): void;
  /** Adds a web contents that the host made or the library opened to the ones `owns` answers for, so the deny-all backstop leaves it alone. */
  adopt?(contents: object): void;
}
