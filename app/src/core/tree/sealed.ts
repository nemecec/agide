import { TreeError, TreeSealedError, type NodeId, type TreeService, type TreeNode, type SealedTree } from './types';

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

/** Refuses changes that do not come through the sealed folder's handle. */
export function requireOpen(tree: Pick<TreeService, 'get'>, nodeId: NodeId | null, through: NodeId | undefined): void {
  const sealed = nodeId === null ? undefined : sealedFolderOf(tree, nodeId);
  if (sealed !== undefined && sealed !== through) throw new TreeSealedError();
}

export function requireMovable(tree: Pick<TreeService, 'get'>, node: TreeNode, parentId: NodeId | null, through: NodeId | undefined): void {
  if (node.sealedBy !== undefined && parentId === null) return;
  requireOpen(tree, node.id, through);
  requireOpen(tree, parentId, through);
}

/** A handle is limited to the subtree for as long as its folder remains sealed. */
export function sealedHandle(tree: Pick<TreeService, 'get'>, folderId: NodeId, operations: SealedTree): SealedTree {
  const inside = (id: NodeId | null | undefined): void => {
    if (id == null || sealedFolderOf(tree, id) !== folderId) throw new TreeError('not_found', 'node is outside the sealed folder');
  };
  return {
    createFolder(input) { inside(input.parentId); return operations.createFolder(input); },
    createLeaf(input) { inside(input.parentId); return operations.createLeaf(input); },
    move(id, to) { inside(id); inside(to.parentId); return operations.move(id, to); },
    remove(id) { inside(id); return operations.remove(id); },
    unseal() { inside(folderId); operations.unseal(); },
  };
}
