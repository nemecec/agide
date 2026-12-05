import { join } from 'node:path';
import { registerExtensionCommands } from '../../core/browser/extensions/commands';
import { createExtensionHandlers } from '../../core/browser/extensions/createExtensionHandlers';
import { defaultChromeDataDir } from '../../core/browser/extensions/install/chromeProfiles';
import { NodeExtensionInstaller } from '../../core/browser/extensions/install/NodeExtensionInstaller';
import { SqliteExtensionStore } from '../../core/browser/extensions/store/SqliteExtensionStore';
import type { ExtensionInstaller, ExtensionStatus, ExtensionStore, ExtensionVersion, UpdateOffer } from '../../core/browser/extensions/types';
import type { BrowserService } from '../../core/browser/index';
import type { ServiceId } from '../../core/browser/types';
import type { InboxService } from '../../core/inbox/index';
import type { NewItem } from '../../core/inbox/types';
import type { ProfileService } from '../../core/profile/index';
import type { TreeService } from '../../core/tree/index';
import { reloadTabs, withSessionRefresh } from '../browser/extensions/commandWiring';
import { appFrameCheck, clearExtensionData, ELECTRON, electronHostDeps } from '../browser/extensions/electronHost';
import { ExtensionHost } from '../browser/extensions/ExtensionHost';
import { enabledEntries, resolveRunSettings, RunCatalog } from '../browser/extensions/extensionState';
import { NO_EXTENSIONS, type ExtensionSessionHooks } from '../browser/extensions/hooks';
import { addDirectoryImports, importDirectory } from '../browser/extensions/importDirectory';
import { LIBRARY } from '../browser/extensions/library';
import { SHUTDOWN_HOOKS } from '../browser/extensions/requestDecision';
import { StartCheckGate, within } from '../browser/extensions/startCheckGate';
import { CHECKS_FAILED_NOTICE, noticesOf } from '../browser/extensions/startNotices';
import { writeStubPreloads } from '../browser/extensions/stubs';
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
  /** What the views call; the hooks of a run without extensions when the library is not loaded (plain Node) or there are no views. */
  readonly host: ExtensionSessionHooks;
  /** One entry per catalog extension, for the settings section and `browser_tab_state`. */
  status(): ExtensionStatus[];
}

/** The test seam of hidden runs, on `globalThis.__agideExtensions` in the main process. */
export interface ExtensionsTestSeam {
  importDirectory(path: string): Promise<ExtensionVersion>;
  /** Calls of the library that the sender binding refused since start. */
  refusals(): number;
  loaded(service: ServiceId): string[];
}

/** Blocked-host rows whose last request is older than this are removed at start. */
export const BLOCKED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const SEAM = '__agideExtensions';

/** How long dispose waits for a running check. */
export const DISPOSE_CHECK_WAIT_MS = 5_000;
/**
 * How long a command that changes the sessions waits for the check and the refresh before it answers; the sessions still come
 * up to date once the check passes, because every load step waits for it.
 */
export const COMMAND_CHECK_WAIT_MS = 10_000;

/**
 * Extensions module. It comes right after browser: it reads the browser service, posts inbox items and hands its hooks to the
 * views before the renderer places the first one. The store lives in the profile database; the installer reads the user's Chrome
 * folder only in a normal Electron run (a hidden run and plain Node give it an empty folder under the data directory). The Web
 * Store download stays unbuilt: its commands answer `not_built` until the user has decided whether this app may download from
 * the store. In Electron with views, an `ExtensionHost` answers for the sessions; it loads nothing before a check of the saved
 * copies has succeeded (a failed check posts one alert, and the next command that changes what the sessions load checks again),
 * and the commands that change what the sessions load bring them up to date before they answer. A hidden run
 * (`AGIDE_HIDDEN=1`) gets the test seam `__agideExtensions`. Dispose runs in reverse: the seam and the commands go, the views get
 * `SHUTDOWN_HOOKS`, which block every request of an extension while the sessions still have them loaded, extension windows and
 * popups close, the checks at start finish, then the browser module disposes.
 */
export function init(ctx: ModuleContext, deps: ExtensionsDeps): ModuleHandle<ExtensionsService> {
  const hidden = process.env['AGIDE_HIDDEN'] === '1';
  const catalog = new RunCatalog();
  const store = new SqliteExtensionStore(ctx.db);
  if (hidden) addDirectoryImports(catalog, store.list());
  store.pruneBlocked(new Date(Date.now() - BLOCKED_RETENTION_MS).toISOString());
  const settings = () => resolveRunSettings(deps.profile.settings().browserExtensions, catalog);
  const installer = new NodeExtensionInstaller({
    store,
    dataDir: ctx.dataDir,
    chromeDataDir: ELECTRON === undefined || hidden ? join(ctx.dataDir, 'chrome-data') : defaultChromeDataDir(ELECTRON.app.getPath('appData')),
    settings,
    now: () => new Date(),
    catalog: catalog.entries,
  });

  let offers: readonly UpdateOffer[] = [];
  const post = (item: NewItem): void => {
    try {
      deps.inbox.post(item);
    } catch (error) {
      console.error('extensions: could not post an inbox item:', messageOf(error));
    }
  };
  const gate = new StartCheckGate({
    run: () => installer.startChecks(),
    passed: (checks) => {
      offers = checks.offers;
      for (const item of noticesOf(checks, catalog)) post(item);
    },
    failed: () => post(CHECKS_FAILED_NOTICE),
    log: (error) => console.error('extensions: the checks of the saved extensions failed:', messageOf(error)),
  });

  const host = createHost(ctx, deps, { catalog, store, settings, hidden, gate });
  const hooks: ExtensionSessionHooks = host ?? NO_EXTENSIONS;
  ctx.browserViews?.setExtensionHooks?.(hooks);

  const handlers = createExtensionHandlers({
    store,
    installer,
    settings: {
      stored: () => deps.profile.settings().browserExtensions,
      write: (next) => void deps.profile.store.updateSettings(deps.profile.id, { browserExtensions: next }),
    },
    now: () => new Date(),
    catalog: catalog.entries,
    startOffers: () => offers,
    emit: (event) => ctx.events.emit(event),
    reloadTabs: (service) => reloadTabs((id) => host?.tabsOf(id) ?? [], service),
    clearData: (extensionId) => (ELECTRON === undefined ? Promise.resolve() : clearExtensionData(ELECTRON, ctx.dataDir, extensionId)),
  });
  const unregister = registerExtensionCommands(ctx.commands, withSessionRefresh(handlers, () => within(gate.retry().then(() => host?.refresh()), COMMAND_CHECK_WAIT_MS)));
  const service: ExtensionsService = { store, installer, host: hooks, status: handlers.status };

  const global = globalThis as { [SEAM]?: ExtensionsTestSeam };
  if (hidden) {
    global[SEAM] = {
      importDirectory: (path) => importDirectory(path, { dataDir: ctx.dataDir, store, catalog, now: () => new Date() }),
      refusals: () => host?.refusals ?? 0,
      loaded: (id) => host?.loaded(id) ?? [],
    };
  }

  return {
    service,
    dispose: async () => {
      delete global[SEAM];
      unregister();
      // The extensions stay loaded until the views are disposed: their requests are blocked from now on.
      ctx.browserViews?.setExtensionHooks?.(SHUTDOWN_HOOKS);
      host?.dispose();
      // The checks use the database, which closes after the modules are disposed; a stalled check does not hold the quit, and
      // one that settles later posts nothing.
      gate.close();
      await within(gate.ready(), DISPOSE_CHECK_WAIT_MS);
    },
  };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface HostInputs {
  readonly catalog: RunCatalog;
  readonly store: ExtensionStore;
  readonly settings: () => ReturnType<typeof resolveRunSettings>;
  readonly hidden: boolean;
  readonly gate: StartCheckGate;
}

/** The host exists only in Electron, with the library loaded and views to hand the hooks to. */
function createHost(ctx: ModuleContext, deps: ExtensionsDeps, inputs: HostInputs): ExtensionHost | undefined {
  const views = ctx.browserViews;
  if (LIBRARY === undefined || ELECTRON === undefined || views?.setExtensionHooks === undefined) return undefined;
  let stubPreloads: ReadonlyMap<string, string> | undefined;
  return new ExtensionHost(
    electronHostDeps({
      electron: ELECTRON,
      isAppFrame: appFrameCheck(ELECTRON.app.isPackaged),
      library: LIBRARY,
      hidden: inputs.hidden,
      enabledFor: (service) => inputs.gate.entries(() => enabledEntries(service, { settings: inputs.settings(), catalog: inputs.catalog, store: inputs.store, dataDir: ctx.dataDir })),
      ready: () => inputs.gate.ready(),
      stubPreloads: () => (stubPreloads ??= writeStubPreloads(join(ctx.dataDir, 'extension-preloads'))),
      recordBlocked: (extensionId, service, host) => void inputs.store.recordBlocked(extensionId, service, host, new Date().toISOString()),
      emit: (event) => ctx.events.emit(event),
      adopt: (contents) => views.adopt?.(contents),
      openTab: ({ folderId, url }) => deps.browser.openTab({ folderId, url, createdBy: 'user' }),
      revealLeaf: (leafId) => ctx.events.emit({ type: 'ui.focus_node', nodeId: leafId }),
      removeLeaf: (leafId) => void deps.tree.remove(leafId),
      folderOf: (leafId) => deps.tree.get(leafId)?.parentId ?? undefined,
    }),
  );
}
