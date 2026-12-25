import type { AssistantRegistry } from '../../core/assistant/index';
import { registerBuiltinCommands, type RemovalGuards } from '../../core/commands/index';
import { HttpAppMcpServer, type AppMcpServer } from '../../core/mcp/index';
import { sealedFolderOf, type TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

/**
 * App MCP server module. Registers the commands that need only the tree (the removal guard of `ui_remove_node` is the one the
 * notes module fills, 0044 section 4.4), then listens on a random port of
 * 127.0.0.1 before the session module starts, so sessions can be granted access during their own init. A session of the
 * assistant always gets its tool set, and no other session gets a grant inside a sealed folder (0054 section 6.2).
 */
export async function init(ctx: ModuleContext, deps: { tree: TreeService; removal?: RemovalGuards; registry: AssistantRegistry }): Promise<ModuleHandle<AppMcpServer>> {
  const { tree, registry } = deps;
  registerBuiltinCommands(ctx.commands, { tree, events: ctx.events, ...(deps.removal === undefined ? {} : { removalGuard: deps.removal.run }) });
  const server = new HttpAppMcpServer(ctx.commands, {
    requiredToolSet: (sessionId) => (registry.isAssistantSession(sessionId) ? 'assistant' : undefined),
    folderRefused: (sessionId, folderId) => sealedFolderOf(tree, folderId) !== undefined && !registry.isAssistantSession(sessionId),
  });
  await server.start();
  return { service: server, dispose: () => server.stop() };
}
