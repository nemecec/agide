import type { NodeId, TreeNode } from './types';

/** Preorder from an adjacency index; each node is visited once. */
export function treeOrder(nodes: readonly TreeNode[], parentId: NodeId | null = null): TreeNode[] {
  const children = new Map<NodeId | null, TreeNode[]>();
  for (const node of nodes) {
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  const pending = [...(children.get(parentId) ?? [])].reverse();
  const seen = new Set<NodeId>();
  const result: TreeNode[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    result.push(node);
    const next = children.get(node.id) ?? [];
    for (let i = next.length - 1; i >= 0; i--) pending.push(next[i]!);
  }
  return result;
}

export function subtree(nodes: readonly TreeNode[], id: NodeId): TreeNode[] {
  const root = nodes.find(node => node.id === id);
  return root ? [root, ...treeOrder(nodes, id)] : [];
}
