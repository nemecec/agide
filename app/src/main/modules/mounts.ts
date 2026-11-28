import type { AccessBroker } from '../../core/access/index';
import type { BrowserService } from '../../core/browser/index';
import type { AppMcpServer } from '../../core/mcp/index';
import { InMemoryMountFs, InMemoryMountService, registerMountCommands, type MountService } from '../../core/mounts/index';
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

/** The service behind a factory: w-mounts replaces the in-memory service and file system with the Node ones. */
export function createMountService(ctx: ModuleContext, deps: Pick<MountsDeps, 'tree' | 'profile'>): MountService {
  return new InMemoryMountService({
    tree: deps.tree,
    fs: new InMemoryMountFs(),
    settings: () => resolveNotesSettings(deps.profile.settings().notes).mounts,
    layout: layoutOf(ctx, deps.profile),
    ...(ctx.desktop?.revealInFinder === undefined ? {} : { reveal: (path: string) => ctx.desktop?.revealInFinder?.(path) }),
  });
}

/**
 * Mounts module (0044). Owner: w-mounts, which owns this whole file. It comes last (section 4.14): after tree, profile,
 * access, mcp, browser and notes. Its table is not applied yet: the SQLite service migrates `mountsMigrations` when
 * w-mounts builds it. The mount commands answer `not_built` until w-mounts fills them; w-mounts also registers the access
 * actions on `deps.access`, starts the watcher, implements the dialogs and Finder in `main/desktop.ts`, and writes the
 * observation log.
 */
export function init(ctx: ModuleContext, deps: MountsDeps): ModuleHandle<MountService> {
  const mounts = createMountService(ctx, deps);
  const unsubscribers = [mounts.subscribe((event) => ctx.events.emit(event)), registerMountCommands(ctx.commands)];
  return {
    service: mounts,
    dispose: () => {
      for (const off of unsubscribers) off();
      mounts.dispose();
    },
  };
}
