import { hostAllowed } from '../../../core/browser/extensions/hostRules';
import type { ExtensionId, HostPattern } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';

/**
 * The tab bridge: Agide's tabs are tree leaves whose views are created, parked, evicted and created again; the library expects a
 * browser's tabs in windows. Every tab of a session with the library is registered with the app's main window (parking is
 * invisible to the extension), selected when it takes focus and removed before its contents close. The library's callbacks
 * for an extension's own calls (`createTab`, `selectTab`, `removeTab`, `requestPermissions`) follow the rules of record 0049
 * section 4.10.
 */

/** The parts of a `WebContents` the bridge reads. */
export interface TabContents {
  readonly id: number;
  isDestroyed(): boolean;
}

/** The parts of a library instance the bridge calls. */
export interface BridgeLibrary {
  addTab(tab: TabContents, window: object): void;
  removeTab(tab: TabContents): void;
  selectTab(tab: TabContents): void;
}

/** The extension whose call into the library is running, and the service of its session. */
export interface BridgeCaller {
  readonly extensionId: ExtensionId;
  readonly service: ServiceId;
}

export interface BridgeDeps {
  /** The window tabs are registered with: the app's main window, or a hidden window of the host when there is none. */
  window(): object;
  /** The extension whose library call is running now, from the host's call context. */
  caller(): BridgeCaller | undefined;
  /** The extension's allowed hosts and page hosts. */
  hostsOf(extensionId: ExtensionId): readonly HostPattern[];
  /** The address when the address policy lets the user open it in a tab (http or https), in its normal form. */
  userAddress(url: string): string | undefined;
  serviceForUrl(url: string): ServiceId;
  folderOf(leafId: string): string | undefined;
  /** Opens a leaf as the user would; its view is announced through `tabCreated` before this resolves. */
  openTab(input: { readonly folderId: string; readonly url: string }): Promise<{ readonly leafId: string }>;
  /** An extension window of the extension's own page; outside Agide's tree. */
  openExtensionWindow(service: ServiceId, extensionId: ExtensionId, url: string): Promise<{ readonly contents: TabContents; readonly window: object }>;
  /** Shows the leaf without taking keyboard focus, as agent calls do. */
  revealLeaf(leafId: string): void;
  removeLeaf(leafId: string): void;
  now(): number;
}

export const CREATE_TAB_PER_MINUTE = 6;
const MINUTE_MS = 60_000;

interface Tab {
  readonly leafId: string;
  readonly service: ServiceId;
}

/** The callbacks of one session's library instance (`ChromeExtensionImpl`). */
export interface BridgeImpl {
  createTab(details: { readonly url?: string }): Promise<[TabContents, object]>;
  selectTab(tab: TabContents, window: object): void;
  removeTab(tab: TabContents, window: object): void;
  requestPermissions(): Promise<boolean>;
}

export class TabBridge {
  private readonly tabs = new Map<TabContents, Tab>();
  private readonly byLeaf = new Map<string, TabContents>();
  private readonly libraries = new Map<ServiceId, BridgeLibrary>();
  /** The leaf the user last focused or opened, per service: `createTab` puts the new leaf in its folder. */
  private readonly active = new Map<ServiceId, string>();
  /** Leaves an extension opened in this run, by leaf: only these may it close. */
  private readonly createdBy = new Map<string, ExtensionId>();
  private readonly removing = new WeakSet<TabContents>();
  private readonly opened = new Map<ExtensionId, number[]>();

  constructor(private readonly deps: BridgeDeps) {}

  /** The library is on the session: every tab the session already has is registered with it. */
  attach(service: ServiceId, library: BridgeLibrary): void {
    this.libraries.set(service, library);
    for (const [contents, tab] of this.tabs) if (tab.service === service && !contents.isDestroyed()) this.register(library, contents);
  }

  /** The library refuses contents of another session by throwing; one tab it refuses must not stop the others. */
  private register(library: BridgeLibrary, contents: TabContents): void {
    try {
      library.addTab(contents, this.deps.window());
    } catch (error) {
      console.error('could not register a tab with the extension library:', error instanceof Error ? error.message : String(error));
    }
  }

  tabCreated(service: ServiceId, leafId: string, contents: TabContents): void {
    this.tabs.set(contents, { leafId, service });
    this.byLeaf.set(leafId, contents);
    if (!this.active.has(service)) this.active.set(service, leafId);
    const library = this.libraries.get(service);
    if (library !== undefined) this.register(library, contents);
  }

  tabFocused(contents: TabContents): void {
    const tab = this.tabs.get(contents);
    if (tab === undefined) return;
    this.active.set(tab.service, tab.leafId);
    this.libraries.get(tab.service)?.selectTab(contents);
  }

  tabDestroyed(contents: TabContents): void {
    const tab = this.tabs.get(contents);
    if (tab === undefined) return;
    this.removing.add(contents);
    this.tabs.delete(contents);
    this.byLeaf.delete(tab.leafId);
    this.createdBy.delete(tab.leafId);
    if (this.active.get(tab.service) === tab.leafId) this.active.delete(tab.service);
    this.libraries.get(tab.service)?.removeTab(contents);
  }

  /** Before the toolbar activates an action: the library's active tab becomes the one the action names. */
  selectById(contentsId: number): void {
    for (const [contents, tab] of this.tabs) {
      if (contents.id === contentsId) {
        this.libraries.get(tab.service)?.selectTab(contents);
        return;
      }
    }
  }

  /** The leaf of a tab, for the module's reload of a service's tabs and for tests. */
  leafOf(contents: TabContents): string | undefined {
    return this.tabs.get(contents)?.leafId;
  }

  /** The extension that opened the tab's leaf in this run. */
  creatorOf(contents: TabContents): ExtensionId | undefined {
    const leafId = this.tabs.get(contents)?.leafId;
    return leafId === undefined ? undefined : this.createdBy.get(leafId);
  }

  /** The contents of the session's tabs. */
  contentsOf(service: ServiceId): TabContents[] {
    return [...this.tabs].filter(([contents, tab]) => tab.service === service && !contents.isDestroyed()).map(([contents]) => contents);
  }

  private underLimit(extensionId: ExtensionId): boolean {
    const now = this.deps.now();
    const recent = (this.opened.get(extensionId) ?? []).filter((at) => now - at < MINUTE_MS);
    if (recent.length >= CREATE_TAB_PER_MINUTE) {
      this.opened.set(extensionId, recent);
      return false;
    }
    recent.push(now);
    this.opened.set(extensionId, recent);
    return true;
  }

  private async createTab(service: ServiceId, details: { readonly url?: string }): Promise<[TabContents, object]> {
    const caller = this.deps.caller();
    if (caller === undefined || caller.service !== service) throw new Error('no extension of this session asked for the tab');
    const url = typeof details.url === 'string' ? details.url : '';
    if (url.startsWith(`chrome-extension://${caller.extensionId}/`)) {
      const opened = await this.deps.openExtensionWindow(service, caller.extensionId, url);
      return [opened.contents, opened.window];
    }
    const address = this.deps.userAddress(url);
    if (address === undefined) throw new Error('the extension cannot open this address in a tab');
    if (!hostAllowed(new URL(address).hostname, this.deps.hostsOf(caller.extensionId))) throw new Error('the host is not on the extension\'s list');
    const activeLeaf = this.active.get(service);
    const folderId = activeLeaf === undefined ? undefined : this.deps.folderOf(activeLeaf);
    if (folderId === undefined) throw new Error('the session has no tab, so there is no folder for a new one');
    if (!this.underLimit(caller.extensionId)) throw new Error('the extension opened too many tabs in the last minute');
    if (this.deps.serviceForUrl(address) !== service) {
      await this.deps.openTab({ folderId, url: address });
      throw new Error('the address opened in a tab of another service');
    }
    const { leafId } = await this.deps.openTab({ folderId, url: address });
    const contents = this.byLeaf.get(leafId);
    if (contents === undefined) throw new Error('the new tab has no page yet');
    this.createdBy.set(leafId, caller.extensionId);
    return [contents, this.deps.window()];
  }

  /** An extension activated a tab: the leaf is revealed. The library also selects the tabs that Agide registers; those reveal nothing. */
  private selected(tab: TabContents): void {
    if (this.deps.caller() === undefined) return;
    const leafId = this.tabs.get(tab)?.leafId;
    if (leafId !== undefined) this.deps.revealLeaf(leafId);
  }

  /**
   * The library forgot a tab. During Agide's own removal nothing happens; a leaf that the calling extension created in this run
   * is closed; any other tab is registered again, since its leaf stays.
   */
  private removed(service: ServiceId, tab: TabContents): void {
    if (this.removing.has(tab)) return;
    const known = this.tabs.get(tab);
    if (known === undefined) return;
    const caller = this.deps.caller();
    if (caller !== undefined && this.createdBy.get(known.leafId) === caller.extensionId) {
      this.deps.removeLeaf(known.leafId);
      return;
    }
    queueMicrotask(() => {
      const library = this.libraries.get(service);
      if (library !== undefined && !tab.isDestroyed() && this.tabs.has(tab)) this.register(library, tab);
    });
  }

  impl(service: ServiceId): BridgeImpl {
    return {
      createTab: (details) => this.createTab(service, details),
      selectTab: (tab) => this.selected(tab),
      removeTab: (tab) => this.removed(service, tab),
      requestPermissions: async () => false,
    };
  }
}
