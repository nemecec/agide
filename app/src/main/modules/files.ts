import { registerFileCommands, InMemoryFileService, InMemoryWorktreeFacts, type FileService } from '../../core/files/index';
import { InMemoryMountFs, type MountService } from '../../core/mounts/index';
import type { ProfileService } from '../../core/profile/index';
import type { ModuleContext, ModuleHandle } from '../context';
import type { SwarmModuleService } from './swarm';

export interface FilesDeps {
  readonly profile: ProfileService;
  /** The swarm manager: the worktree and the run state of each agent. */
  readonly swarm: SwarmModuleService;
  /** Mount roots delegate to it. */
  readonly mounts: MountService;
}

/** The service behind a factory: w-files replaces the in-memory service, its empty disk and its empty worktree facts with the Node ones. */
export function createFileService(_ctx: ModuleContext, deps: Pick<FilesDeps, 'mounts' | 'swarm' | 'profile'>): FileService {
  return new InMemoryFileService({ mounts: deps.mounts, fs: new InMemoryMountFs(), worktrees: new InMemoryWorktreeFacts() });
}

/**
 * Files module (0047). Owner: w-files, which owns this whole file. It comes after mounts and before the final `mcp.start()`
 * (0047 section 5.15). Its table is not applied yet: the SQLite service migrates `filesMigrations` when w-files builds it.
 * The file commands answer `not_built` until w-files fills them; w-files also builds `WorktreeFacts` over `deps.swarm`.
 * `main/modules.ts` hands the service to the review module, which reads the user's edits for the send-back.
 */
export function init(ctx: ModuleContext, deps: FilesDeps): ModuleHandle<FileService> {
  const files = createFileService(ctx, deps);
  const unsubscribers = [files.subscribe((event) => ctx.events.emit(event)), registerFileCommands(ctx.commands)];
  return {
    service: files,
    dispose: () => {
      for (const off of unsubscribers) off();
      files.dispose();
    },
  };
}
