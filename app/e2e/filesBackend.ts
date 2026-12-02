import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { CommandRegistry } from '../src/core/commands/index';
import { registerFileCommands } from '../src/core/files/commands';
import { createFileHandlers } from '../src/core/files/createFileHandlers';
import type { DirectoryWatcher } from '../src/core/files/FileWatches';
import { InMemoryWorktreeFacts } from '../src/core/files/InMemoryFileService';
import { NodeFileService } from '../src/core/files/NodeFileService';
import { InMemoryUserEdits } from '../src/core/files/UserEditStore';
import type { FileRootRef, UserEdit } from '../src/core/files/types';
import { InMemoryMountFs } from '../src/core/mounts/InMemoryMountFs';
import { InMemoryMountService } from '../src/core/mounts/InMemoryMountService';
import { DEFAULT_NOTES_SETTINGS } from '../src/core/notes/settings';
import type { AgentRunState } from '../src/core/swarm/types';
import { InMemoryTreeService } from '../src/core/tree/InMemoryTreeService';

/**
 * The file service of 0047 on the in-memory file system, for the tests of the file pane: the real `NodeFileService` with its
 * run-state rule, hash check, `.git` rule, user-edit rows and watches, and no real directory (the Node path guard of w-mounts
 * is not wired in yet). A test sets the agent's run state and changes files as another program would; the backend reports
 * the change through the same watch path that the app uses. `attachFilesBackend` routes the `file_*` commands of one window to it.
 */
export interface FilesBackend {
  readonly service: NodeFileService;
  /** The worktree root of the agent the files belong to. */
  readonly root: FileRootRef;
  setRunState(state: AgentRunState): void;
  /** Another program changes a file; the watcher of its directory reports it. */
  changeOnDisk(path: string, text: string): void;
  onDisk(path: string): string | undefined;
  /** The files the user saved in the worktree. */
  userEdits(): UserEdit[];
  close(): void;
}

class ManualWatcher implements DirectoryWatcher {
  private readonly open = new Map<string, Set<(name: string | null) => void>>();

  watch(directory: string, listener: (name: string | null) => void): { close(): void } {
    const listeners = this.open.get(directory) ?? new Set();
    listeners.add(listener);
    this.open.set(directory, listeners);
    return { close: () => void listeners.delete(listener) };
  }

  fire(directory: string, name: string): void {
    for (const listener of this.open.get(directory) ?? []) listener(name);
  }
}

export function createFilesBackend(options: { readonly files: Readonly<Record<string, string>>; readonly runState?: AgentRunState; readonly swarmId?: string; readonly agent?: string }): FilesBackend {
  const swarmId = options.swarmId ?? 'sw1';
  const agent = options.agent ?? 'worker';
  const fs = new InMemoryMountFs();
  fs.dir('/home/ann/.agide');
  const dir = fs.root('worktree');
  for (const [path, text] of Object.entries(options.files)) fs.file(`${dir}/${path}`, text);
  const worktrees = new InMemoryWorktreeFacts();
  worktrees.set(swarmId, agent, { path: dir, runState: options.runState ?? 'done' });
  const mounts = new InMemoryMountService({
    tree: new InMemoryTreeService(),
    fs,
    settings: () => DEFAULT_NOTES_SETTINGS.mounts,
    layout: () => ({ home: '/home/ann', protectedPaths: ['/home/ann/.agide'], fileNoteDirs: ['/home/ann/.agide/notes'] }),
  });
  const watcher = new ManualWatcher();
  const edits = new InMemoryUserEdits();
  const service = new NodeFileService({ mounts, fs, worktrees, edits, watcher, debounceMs: 20 });
  return {
    service,
    root: { kind: 'worktree', swarmId, agent },
    setRunState: (state) => worktrees.set(swarmId, agent, { path: dir, runState: state }),
    changeOnDisk: (path, text) => {
      fs.write(`${dir}/${path}`, text);
      const slash = path.lastIndexOf('/');
      watcher.fire(slash < 0 ? dir : `${dir}/${path.slice(0, slash)}`, path.slice(slash + 1));
    },
    onDisk: (path) => fs.read(`${dir}/${path}`),
    userEdits: () => service.userEdits(swarmId, agent),
    close: () => {
      service.dispose();
      mounts.dispose();
    },
  };
}

/**
 * Sets the `__agideApi` seam of the page (see `renderer/api.ts`) to a wrapper of `window.api`: the `file_*` commands go to the
 * backend through the real command table and handlers, and every other command and event passes through. The file events of the
 * backend reach the window's subscribers.
 */
export async function attachFilesBackend(page: Page, backend: FilesBackend): Promise<void> {
  const registry = new CommandRegistry();
  registerFileCommands(registry, createFileHandlers(backend.service));
  const id = randomBytes(4).toString('hex');
  await page.exposeFunction(`__agideFiles${id}`, (command: string, input: unknown) => registry.invoke(command, input, { kind: 'ui' }));
  await page.evaluate((suffix: string) => {
    const scope = globalThis as unknown as Record<string, any>;
    const original = scope['api'];
    const listeners = new Set<(event: unknown) => void>();
    scope['__agideApi'] = {
      invoke: (command: string, input?: unknown) => (command.startsWith('file_') ? scope[`__agideFiles${suffix}`](command, input) : original.invoke(command, input)),
      listCommands: () => original.listCommands(),
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        const off = original.subscribe(listener);
        return () => {
          listeners.delete(listener);
          off();
        };
      },
    };
    scope['__agideEmit'] = (event: unknown) => listeners.forEach((listener) => listener(event));
  }, id);
  backend.service.subscribe((event) => {
    void page.evaluate((value) => (globalThis as unknown as { __agideEmit(event: unknown): void }).__agideEmit(value), event).catch(() => undefined);
  });
}
