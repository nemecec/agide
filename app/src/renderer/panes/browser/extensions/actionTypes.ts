// Types only, so that the end-to-end backend, which is compiled without the window's types, can import them.
/** The values an extension sets for one tab of its action. */
export interface TabActionValues {
  readonly title?: string;
  readonly text?: string;
  readonly popup?: string;
  readonly iconModified?: number;
}

/** One toolbar action of an extension, as the library reports it; a tab's own values override the action's. */
export interface ExtensionActionState {
  readonly id: string;
  readonly title?: string;
  /** The badge text. */
  readonly text?: string;
  /** The badge colour the extension asks for; the toolbar draws its own badge and does not use it. */
  readonly color?: string;
  readonly popup?: string;
  /** When the extension last changed the icon; it makes the icon address a new one. */
  readonly iconModified?: number;
  readonly tabs: Readonly<Record<string, TabActionValues>>;
}

export interface BrowserActionState {
  readonly activeTabId?: number;
  readonly actions: readonly ExtensionActionState[];
}

export interface ActivateDetails {
  /** The host's wrapper passes a click only; the library's menu for a right click is not offered. */
  readonly eventType: 'click';
  readonly extensionId: string;
  readonly tabId: number;
  /** Rectangle of the button in CSS pixels of the app window. */
  readonly anchorRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly alignment?: string;
}

/**
 * What the app window's preload offers on `window.browserAction`. `partition` is `persist:<service>`. The `update` event
 * carries the state of whichever partition changed and every `getState` call also fires it.
 */
export interface BrowserActionApi {
  getState(partition: string): Promise<BrowserActionState>;
  activate(partition: string, details: ActivateDetails): Promise<void>;
  addObserver(partition: string): void;
  removeObserver(partition: string): void;
  addEventListener(name: 'update', listener: (state: BrowserActionState) => void): void;
  removeEventListener(name: 'update', listener: (state: BrowserActionState) => void): void;
}
