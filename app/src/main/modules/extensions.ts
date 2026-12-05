import { EXTENSION_CATALOG, InMemoryChromeData, InMemoryExtensionInstaller, InMemoryExtensionStore, registerExtensionCommands, resolveExtensionSettings, type ExtensionInstaller, type ExtensionStatus, type ExtensionStore } from '../../core/browser/extensions/index';
import type { BrowserService } from '../../core/browser/index';
import type { InboxService } from '../../core/inbox/index';
import type { ProfileService } from '../../core/profile/index';
import type { TreeService } from '../../core/tree/index';
import { NO_EXTENSIONS, type ExtensionSessionHooks } from '../browser/extensions/hooks';
import type { ModuleContext, ModuleHandle } from '../context';

export interface ExtensionsDeps {
  readonly tree: TreeService;
  /** The profile's `browserExtensions` settings. */
  readonly profile: ProfileService;
  /** Update and alert items. */
  readonly inbox: InboxService;
  /** The tab catalog and `openTab`, for the tabs an extension asks for. */
  readonly browser: BrowserService;
}

export interface ExtensionsService {
  readonly store: ExtensionStore;
  readonly installer: ExtensionInstaller;
  /** What the views call; the hooks of a run without extensions until the host exists. */
  readonly host: ExtensionSessionHooks;
  /** One entry per catalog extension, for the settings section and `browser_tab_state`. The stub returns an empty list until the host builder fills it. */
  status(): ExtensionStatus[];
}

/**
 * Extensions module. It comes right after browser: it reads the browser service, posts inbox items and hands its hooks to the
 * views before the renderer places the first one. This stub registers the extension commands with handlers that answer
 * `not_built` and stands in for the pieces that other builders fill: the store lives in memory, the installer reads no Chrome
 * profile and has no Web Store port, the host is `NO_EXTENSIONS`, and the status list is empty. The Web Store download stays
 * unbuilt: its commands answer `not_built` until the user has decided whether this app may download from the store.
 * Dispose runs in reverse: the commands go, the hooks return to `NO_EXTENSIONS`, then the browser module disposes.
 */
export function init(ctx: ModuleContext, deps: ExtensionsDeps): ModuleHandle<ExtensionsService> {
  const store = new InMemoryExtensionStore();
  const installer = new InMemoryExtensionInstaller({
    store,
    chrome: new InMemoryChromeData(EXTENSION_CATALOG[0]!.id),
    settings: () => resolveExtensionSettings(deps.profile.settings().browserExtensions),
    now: () => new Date(),
  });
  const service: ExtensionsService = { store, installer, host: NO_EXTENSIONS, status: () => [] };
  ctx.browserViews?.setExtensionHooks?.(service.host);
  const unregister = registerExtensionCommands(ctx.commands);
  return {
    service,
    dispose: () => {
      unregister();
      ctx.browserViews?.setExtensionHooks?.(NO_EXTENSIONS);
    },
  };
}
