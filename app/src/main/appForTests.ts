import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandRegistry } from '../core/commands/index';
import { createAppEventBus, type AppEventBus } from '../core/events/index';
import type { ResolvedProfile } from '../core/profile/index';
import type { SessionInfo } from '../core/session/index';
import { openStore } from '../core/store/index';
import { initModules } from './modules';
import type { SetupModuleOptions } from './modules/setup';

/**
 * The real module graph (tree, MCP server, sessions) on a database and data directory of the caller's choice,
 * without Electron. Tests and `pnpm parity` use it so they see the commands the app registers. A test that needs the events of the start
 * gives a bus that it listens to.
 */
export async function startAppModules(options: { dbPath?: string; dataDir?: string; profile?: ResolvedProfile; setup?: SetupModuleOptions; events?: AppEventBus } = {}) {
  const ownedDir = options.dataDir === undefined ? mkdtempSync(join(tmpdir(), 'agide-app-')) : undefined;
  const dataDir = options.dataDir ?? ownedDir ?? '';
  const db = openStore(options.dbPath ?? ':memory:');
  const events = options.events ?? createAppEventBus();
  const commands = new CommandRegistry();
  const modules = await initModules({ events, commands, db, dataDir, ...(options.profile === undefined ? {} : { profile: options.profile }), ...(options.setup === undefined ? {} : { setup: options.setup }) });
  return {
    services: modules.services,
    commands,
    events,
    dataDir,
    async close(): Promise<void> {
      await modules.dispose();
      db.close();
      if (ownedDir) rmSync(ownedDir, { recursive: true, force: true });
    },
  };
}

export type AppModules = Awaited<ReturnType<typeof startAppModules>>;

/** Makes the app know a running session that has no process, with its leaf in the folder: the calls of an agent read the leaf and the state of their session. */
export function knowSession({ services: { sessions, tree }, dataDir }: AppModules, id: string, folderId: string): void {
  const get = sessions.get.bind(sessions);
  const info: SessionInfo = { id, folderId, title: id, cwd: dataDir, launchPath: 'stream-json', permissionMode: 'default', status: 'busy', createdAt: '2026-01-01T00:00:00.000Z' };
  sessions.get = (wanted) => (wanted === id ? info : get(wanted));
  tree.createLeaf({ titleSource: 'user', title: id, parentId: folderId, surfaceType: 'claude-session', surfaceId: id });
}
