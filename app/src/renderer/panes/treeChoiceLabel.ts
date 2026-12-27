import type { TreeNode } from '../../core/tree/types';
import { plainText } from './review/plainText';

/** Equal titles include the ancestor path; equal paths also include the node id. */
export function treeChoiceLabel(node: TreeNode, nodes: readonly TreeNode[]): string {
  const title = plainText(node.title);
  const peers = nodes.filter((entry) => plainText(entry.title) === title);
  if (peers.length < 2) return title;
  const path = (entry: TreeNode): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let current: TreeNode | undefined = entry;
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      parts.unshift(plainText(current.title));
      current = nodes.find((parent) => parent.id === current!.parentId);
    }
    return parts.join(' / ');
  };
  const full = path(node);
  const duplicate = peers.some((peer) => peer.id !== node.id && path(peer) === full);
  return `${title} — ${full}${duplicate ? ` (${node.id})` : ''}`;
}
