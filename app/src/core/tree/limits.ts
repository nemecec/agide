import { TreeError, type NodeId, type TreeNode } from './types';

export const MAX_TREE_DEPTH = 64;
export const MAX_TREE_TITLE_LENGTH = 4096;

export function validTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new TreeError('invalid_title', 'Enter a title that is not empty.');
  if (trimmed.length > MAX_TREE_TITLE_LENGTH) {
    throw new TreeError('invalid_title', `Shorten the title to ${MAX_TREE_TITLE_LENGTH} characters or fewer.`);
  }
  return trimmed;
}

/** Root nodes have depth one. Descendants arrive in parent-before-child order. */
export function checkPlacement(get: (id: NodeId) => TreeNode | undefined, parentId: NodeId | null, moved: readonly TreeNode[] = [], reserve = 0): void {
  const root = moved[0];
  if (root && root.parentId === parentId) return;
  const parentDepth = (parent: NodeId | null, limit = Infinity): number => {
    /** Stops at a stored cycle of parents. */
    const seen = new Set<NodeId>();
    for (let id = parent; id !== null && seen.size <= limit && !seen.has(id); id = get(id)?.parentId ?? null) seen.add(id);
    return seen.size;
  };
  const depth = parentDepth(parentId, root ? Infinity : MAX_TREE_DEPTH) + 1 + reserve;
  // Existing subtrees may be reorganized without increasing their depth.
  if (root && depth <= parentDepth(root.parentId) + 1) return;
  if (depth > MAX_TREE_DEPTH) throw depthError();
  const depths = new Map<NodeId, number>();
  for (const node of moved) {
    try { validTitle(node.title); }
    catch { throw new TreeError('invalid_title', `Shorten or correct the title of node ${node.id} before moving it.`); }
    const next = (node.parentId === null ? undefined : depths.get(node.parentId)) ?? (depth - 1);
    if (next + 1 > MAX_TREE_DEPTH) throw depthError();
    depths.set(node.id, next + 1);
  }
}

function depthError(): TreeError {
  return new TreeError('depth_limit', `Move the folder closer to the top level; the tree allows ${MAX_TREE_DEPTH} levels including everything inside it.`);
}
