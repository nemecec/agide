import { matchesText } from '../../../../core/text/matchesText';
import type { TreeNode } from '../../../../core/tree/types';
import { ROOT_ID, type TreeIndex } from '../../treeModel';

export function visibleChildren(index: TreeIndex, leafIds: readonly string[] | null, folderText = ''): TreeIndex['childIds'] {
  if (leafIds === null) return index.childIds;
  const visible = new Set<string>();
  function includePath(node: TreeNode | undefined) {
    while (node && !visible.has(node.id)) {
      visible.add(node.id);
      node = node.parentId === null ? undefined : index.byId.get(node.parentId);
    }
  }
  for (const id of leafIds) {
    const node = index.byId.get(id);
    if (node?.kind === 'leaf') includePath(node);
  }
  if (folderText) {
    const pending = [{ parent: ROOT_ID, matched: false }];
    while (pending.length) {
      const { parent, matched } = pending.pop()!;
      for (const id of index.childIds.get(parent) ?? []) {
        const node = index.byId.get(id);
        if (node?.kind !== 'folder') continue;
        const show = matched || matchesText(node.title, folderText);
        if (show) includePath(node);
        pending.push({ parent: id, matched: show });
      }
    }
  }
  const children = new Map<string, string[]>();
  for (const [parent, ids] of index.childIds) {
    if (parent !== ROOT_ID && !visible.has(parent)) continue;
    const matches = ids.filter(id => visible.has(id));
    if (matches.length) children.set(parent, matches);
  }
  return children;
}
