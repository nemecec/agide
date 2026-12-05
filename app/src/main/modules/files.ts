import { createFileHandlers } from '../../core/files/createFileHandlers';
import { FILE_LIST_MAX, registerFileCommands, type FileService } from '../../core/files/index';
import type { DirectoryWatcher } from '../../core/files/FileWatches';
import { NodeDirectoryWatcher } from '../../core/files/NodeDirectoryWatcher';
import { NodeFileService } from '../../core/files/NodeFileService';
import { SqliteUserEdits } from '../../core/files/SqliteUserEdits';
import { SwarmWorktreeFacts } from '../../core/files/SwarmWorktreeFacts';
import { InMemoryMountFs, NodePathGuard, type MountFs, type MountService } from '../../core/mounts/index';
import type { ProfileService } from '../../core/profile/index';
import type { ModuleContext, ModuleHandle } from '../context';
import type { SwarmModuleService } from './swarm';

export interface FilesDeps {
  readonly profile: ProfileService;
  /** The swarm manager: the worktree and the run state of each agent. */
  readonly swarm: SwarmModuleService;
  /** Mount roots delegate to it. */
  readonly mounts: MountService;
  /**
   * The file system under worktree roots, and under the watches and modification times of mounted files: the app passes
   * `worktreeFs()`. Without it the module uses the one in memory, which sees no real directory.
   */
  readonly fs?: MountFs;
  /** The watch of a directory; the platform's `fs.watch` unless a test passes its own. */
  readonly watcher?: DirectoryWatcher;
}

/**
 * The Node path guard of the file service. A listing shows at most `FILE_LIST_MAX` entries, so only those get an `lstat`; the one
 * more is a `.git` entry, which the guard details and the service drops.
 */
export function worktreeFs(): NodePathGuard {
  return new NodePathGuard({}, { detailedEntries: () => FILE_LIST_MAX + 1 });
}

/** The service behind a factory. Without `fs` the in-memory file system stands in, and a worktree root then answers `root_missing`. */
export function createFileService(ctx: ModuleContext, deps: Pick<FilesDeps, 'mounts' | 'swarm' | 'fs' | 'watcher'>): FileService {
  return new NodeFileService({
    mounts: deps.mounts,
    fs: deps.fs ?? new InMemoryMountFs(),
    worktrees: new SwarmWorktreeFacts(deps.swarm.manager),
    edits: new SqliteUserEdits(ctx.db),
    watcher: deps.watcher ?? new NodeDirectoryWatcher(),
  });
}

/**
 * Files module (0047). It comes after mounts and before the final `mcp.start()` (0047 section 5.15). It applies the migration of
 * module `files`, registers the file commands over the Node service and puts the service's events on the app bus. None of the
 * file commands is a tool: they are the user's editor. `main/modules.ts` hands the service to the review module, which reads the
 * user's edits for the send-back.
 */
export function init(ctx: ModuleContext, deps: FilesDeps): ModuleHandle<FileService> {
  const files = createFileService(ctx, deps);
  const unsubscribers = [files.subscribe((event) => ctx.events.emit(event)), registerFileCommands(ctx.commands, createFileHandlers(files))];
  return {
    service: files,
    dispose: () => {
      for (const off of unsubscribers) off();
      files.dispose();
    },
  };
}
