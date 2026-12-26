import type { NodeId, TreeService } from '../tree/types';
import { CommandError, type Caller } from './types';

type McpCaller = Extract<Caller, { kind: 'mcp' }>;

/** A second check behind the folder of the caller (0054 section 6.2). It answers true for a node the caller may not name. */
export interface ScopeGuard {
  outOfScope(tree: TreeService, caller: McpCaller, nodeId: NodeId): boolean;
}

const guards = new Set<ScopeGuard>();

/** Adds a guard that `requireInScope` asks after its folder check; returns the function that removes it. */
export function addScopeGuard(guard: ScopeGuard): () => void {
  guards.add(guard);
  return () => {
    guards.delete(guard);
  };
}

const outOfFolder = (caller: McpCaller, nodeId: NodeId): CommandError =>
  new CommandError('out_of_scope', `node ${nodeId} is not in your folder ${caller.folderId}; call ui_list_tree to see the nodes you can change`);

/**
 * Throws when an MCP caller names a node outside its folder: `not_found` for an id that does not exist,
 * `out_of_scope` for a node elsewhere in the tree or one that a scope guard refuses. A UI caller passes.
 * `nodeId` `null` (the top level) is outside every MCP scope.
 * `object` says what the caller named when that is something at the node, such as `task <id>`. The refusal then names only that,
 * because the id of a node outside the folder is not the caller's to know.
 */
export function requireInScope(tree: TreeService, caller: Caller, nodeId: NodeId | null, object?: string): void {
  if (caller.kind === 'ui') return;
  if (object !== undefined) {
    if (nodeId !== null && !tree.get(nodeId)) throw new CommandError('not_found', `no ${object}`);
    if (nodeId === null || !tree.isWithin(nodeId, caller.folderId)) throw new CommandError('out_of_scope', `${object} is not in your folder ${caller.folderId}`);
    for (const guard of guards) {
      if (guard.outOfScope(tree, caller, nodeId)) throw new CommandError('out_of_scope', `${object} is not in your folder ${caller.folderId}`);
    }
    return;
  }
  if (nodeId === null) {
    throw new CommandError('out_of_scope', 'the top level is outside your folder; use a folder from ui_list_tree as parentId');
  }
  if (!tree.get(nodeId)) throw new CommandError('not_found', `no node ${nodeId}; call ui_list_tree to see the nodes you can use`);
  if (!tree.isWithin(nodeId, caller.folderId)) {
    throw outOfFolder(caller, nodeId);
  }
  for (const guard of guards) {
    if (guard.outOfScope(tree, caller, nodeId)) throw outOfFolder(caller, nodeId);
  }
}
