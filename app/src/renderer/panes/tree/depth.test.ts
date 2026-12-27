import { expect, it } from 'vitest';
import type { TreeNode } from '../../../core/tree/types';
import { indexTree } from '../treeModel';
import { notesBelow, removalPrompt } from './removeConfirm';
import { visibleChildren } from './filter/visibleChildren';

it('finds notes and filter paths below a legacy chain', () => {
  const nodes: TreeNode[] = Array.from({ length: 20000 }, (_, i) => ({ id: String(i), parentId: i ? String(i - 1) : null, kind: 'folder', title: 'old', titleSource: 'unknown', order: 0 }));
  nodes.push({ id: 'note', parentId: '19999', kind: 'leaf', title: 'deep note', titleSource: 'user', order: 0, surfaceType: 'note', surfaceId: 'n' });
  const index = indexTree(nodes);
  expect(notesBelow(index, '0'), 'removal reaches the deepest note').toEqual(['deep note']);
  expect(removalPrompt(index, '0'), 'the dialog names the nested note').toContain('deep note');
  expect(visibleChildren(index, ['note']).size, 'a matching leaf reveals every ancestor').toBe(20001);
  expect(visibleChildren(index, [], 'old').size, 'matching folders retain the entire chain').toBe(20000);
});
