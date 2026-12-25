import type { NodeId, TreeService } from './types';

/** The sealed folder that the node is or lies in. */
export function sealedFolderOf(tree: Pick<TreeService, 'get'>, nodeId: NodeId): NodeId | undefined {
  /** Stops at a stored cycle of parents. */
  const seen = new Set<NodeId>();
  let node = tree.get(nodeId);
  while (node !== undefined && !seen.has(node.id)) {
    if (node.sealedBy !== undefined) return node.id;
    seen.add(node.id);
    node = node.parentId === null ? undefined : tree.get(node.parentId);
  }
  return undefined;
}
