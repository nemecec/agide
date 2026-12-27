import { disposeAll } from '../disposeAll';
import type { AccessBroker } from '../../core/access/index';
import type { BrowserService } from '../../core/browser/index';
import type { AppMcpServer } from '../../core/mcp/index';
import { createMountAccessHandlers, type MountLogEntry } from '../../core/mounts/mountAccess';
import { createMountHandlers } from '../../core/mounts/createMountHandlers';
import { ListingCache } from '../../core/mounts/ListingCache';
import { MountWatcher } from '../../core/mounts/MountWatcher';
import { NodePathGuard } from '../../core/mounts/NodePathGuard';
import { SqliteMountService } from '../../core/mounts/SqliteMountService';
import { registerMountCommands, type MountFs } from '../../core/mounts/index';
import { resolveNotesSettings } from '../../core/notes/index';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import { layoutOf } from './refusedRootsLayout';

export interface MountsDeps {
  readonly tree: TreeService;
  readonly profile: ProfileService;
  /** The broker the access actions `mount.read` and `mount.write` are registered on. */
  readonly access: AccessBroker;
  readonly mcp: AppMcpServer;
  /** The observation log writer: `browser.observation.record` with the origin `app:mounts`. */
  readonly browser: BrowserService;
  readonly sessions: SessionService;
}

/** The mount service and the file system and listing cache it works on; the watcher and the file module share them. */
export interface MountParts {
  readonly service: SqliteMountService;
  readonly fs: MountFs;
  readonly cache: ListingCache;
}

/**
 * The service over the profile's database and the Node path guard. It applies `mountsMigrations` itself, after the tree module
 * created `tree_nodes`. The guard has no state of its own, so a module that needs the same rules (the file module for worktree
 * roots) can make another with `new NodePathGuard()`.
 */
export function createMountService(ctx: ModuleContext, deps: Pick<MountsDeps, 'tree' | 'profile'>): MountParts {
  const settings = () => resolveNotesSettings(deps.profile.settings().notes).mounts;
  // A listing shows at most `maxEntriesPerDirectory` entries, so only those get an `lstat`.
  const fs = new NodePathGuard({}, { detailedEntries: () => settings().maxEntriesPerDirectory });
  const cache = new ListingCache();
  const service = new SqliteMountService({
    db: ctx.db,
    tree: deps.tree,
    fs,
    settings,
    layout: layoutOf(ctx, deps.profile),
    cache,
    ...(ctx.desktop?.revealInFinder === undefined ? {} : { reveal: (path: string) => ctx.desktop?.revealInFinder?.(path) }),
  });
  return { service, fs, cache };
}

/**
 * Mounts module (0044). It comes last (section 4.14): after tree, profile, access, mcp, browser and notes. It migrates its
 * table through the service, registers the mount commands and the access actions `mount.read` and `mount.write` on
 * `deps.access`, writes the observation log of agent reads and writes, starts the watcher and has it walk again when the
 * window gains focus and when the Mac wakes. A mount that goes with its leaf ends the access requests that name it.
 */
export function init(ctx: ModuleContext, deps: MountsDeps): ModuleHandle<SqliteMountService> {
  const { service, fs, cache } = createMountService(ctx, deps);
  const settings = () => resolveNotesSettings(deps.profile.settings().notes).mounts;
  const watcher = new MountWatcher({
    mounts: service,
    fs,
    cache,
    settings,
    onError: (error) => console.error('mount watcher:', error),
  });
  const log = (entry: MountLogEntry): void => void deps.browser.observation.record({ ...entry, origin: 'app:mounts' });
  const onError = (error: unknown): void => console.error('mount write of an agent:', error);
  const accessHandlers = createMountAccessHandlers({ mounts: service, tree: deps.tree, log, onError });
  const desktop = ctx.desktop;
  const handlers = createMountHandlers({
    mounts: service,
    tree: deps.tree,
    access: deps.access,
    settings,
    log,
    onError,
    ...(desktop?.chooseMountPath === undefined ? {} : { choosePath: () => desktop.chooseMountPath?.() ?? Promise.resolve(undefined) }),
    canReveal: desktop?.revealInFinder !== undefined,
    watch: (id) => watcher.track(id),
  });
  const unsubscribers = [
    service.subscribe((event) => {
      ctx.events.emit(event);
      if (event.type === 'mount.removed') deps.access.withdrawTarget(event.mountId);
    }),
    deps.access.register(accessHandlers.read),
    deps.access.register(accessHandlers.write),
    registerMountCommands(ctx.commands, handlers),
    () => handlers.dispose(),
    ...[desktop?.onFocus?.(() => watcher.refresh()), desktop?.onResume?.(() => watcher.refresh())].filter((off): off is () => void => off !== undefined),
  ];
  watcher.start();
  return {
    service,
    dispose: () => disposeAll([
      { dispose: () => service.dispose() },
      { dispose: () => watcher.stop() },
      ...[...unsubscribers].reverse().map(dispose => ({ dispose })),
    ]),
  };
}
