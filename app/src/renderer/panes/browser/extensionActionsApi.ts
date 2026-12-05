/** One toolbar action of an extension, as the library reports it; a tab's own values override the action's. */
export interface ExtensionActionState {
  readonly id: string;
  readonly title?: string;
  readonly text?: string;
  readonly popup?: string;
  readonly tabs: Readonly<Record<string, { readonly title?: string; readonly text?: string; readonly popup?: string }>>;
}

export interface BrowserActionState {
  readonly activeTabId?: number;
  readonly actions: readonly ExtensionActionState[];
}

export interface ActivateDetails {
  readonly eventType: 'click' | 'contextmenu';
  readonly extensionId: string;
  readonly tabId: number;
  /** Rectangle of the button in CSS pixels of the app window. */
  readonly anchorRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly alignment?: string;
}

/** What the app window's preload offers on `window.browserAction`. `partition` is `persist:<service>`. */
export interface BrowserActionApi {
  getState(partition: string): Promise<BrowserActionState>;
  activate(partition: string, details: ActivateDetails): Promise<void>;
  addObserver(partition: string): void;
  removeObserver(partition: string): void;
  addEventListener(name: 'update', listener: (state: BrowserActionState) => void): void;
  removeEventListener(name: 'update', listener: (state: BrowserActionState) => void): void;
}

/** The toolbar API of the extension library, or undefined where the preload did not install it (tests). */
export function browserActionApi(): BrowserActionApi | undefined {
  return (window as unknown as { browserAction?: BrowserActionApi }).browserAction;
}
