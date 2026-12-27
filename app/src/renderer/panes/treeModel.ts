import type { NodeId, TreeNode } from '../../core/tree/types';

/** Id of the invisible root item that holds the top-level nodes. */
export const ROOT_ID = '__root__';

export interface TreeIndex {
  readonly byId: ReadonlyMap<NodeId, TreeNode>;
  readonly childIds: ReadonlyMap<NodeId, readonly NodeId[]>;
}

/** Indexes the flat node list from `ui_list_tree`. Top-level nodes are the children of `ROOT_ID`. */
export function indexTree(nodes: readonly TreeNode[]): TreeIndex {
  const byId = new Map<NodeId, TreeNode>();
  const childIds = new Map<NodeId, NodeId[]>();
  for (const node of [...nodes].sort((a, b) => a.order - b.order)) {
    byId.set(node.id, node);
    const parent = node.parentId ?? ROOT_ID;
    const siblings = childIds.get(parent) ?? [];
    siblings.push(node.id);
    childIds.set(parent, siblings);
  }
  return { byId, childIds };
}

/** True when `id` is `ancestorId` or lies below it. */
export function isWithin(index: TreeIndex, id: NodeId, ancestorId: NodeId): boolean {
  for (let current = index.byId.get(id); current; current = current.parentId === null ? undefined : index.byId.get(current.parentId)) {
    if (current.id === ancestorId) return true;
  }
  return false;
}

export function planTreeMove(index: TreeIndex, selected: readonly string[], parentId: string | null, start?: number): { nodeId: string; parentId: string | null; index: number }[] {
  const chosen = new Set(selected);
  const ordered: string[] = [];
  const visit = (parent: string): void => {
    for (const id of index.childIds.get(parent) ?? []) {
      if (chosen.has(id)) ordered.push(id);
      else visit(id);
    }
  };
  visit(ROOT_ID);
  const siblings = [...(index.childIds.get(parentId ?? ROOT_ID) ?? [])];
  const remaining = siblings.filter((id) => !ordered.includes(id));
  let anchor = remaining[start ?? remaining.length];
  const moves: { nodeId: string; parentId: string | null; index: number }[] = [];
  for (const nodeId of [...ordered].reverse()) {
    const old = siblings.indexOf(nodeId);
    if (old >= 0) siblings.splice(old, 1);
    const position = anchor === undefined ? siblings.length : siblings.indexOf(anchor);
    moves.push({ nodeId, parentId, index: position });
    siblings.splice(position, 0, nodeId);
    anchor = nodeId;
  }
  return moves;
}
