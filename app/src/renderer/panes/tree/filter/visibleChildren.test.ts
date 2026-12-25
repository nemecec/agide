import { expect, it } from 'vitest';
import { ROOT_ID, indexTree } from '../../treeModel';
import { visibleChildren } from './visibleChildren';

it('keeps ordered matching leaves and their ancestors through a move or removal', () => {
  const folder = (id: string, parentId: string | null) => ({ kind: 'folder' as const, id, parentId, title: id, titleSource: 'unknown' as const, order: 0 });
  const leaf = (id: string, parentId: string, order: number) => ({ kind: 'leaf' as const, id, parentId, title: id, titleSource: 'unknown' as const, order, surfaceType: 'note', surfaceId: id });
  const folders = [folder('a', null), folder('b', 'a'), folder('empty', null)];
  const index = indexTree([...folders, leaf('x', 'b', 1), leaf('y', 'b', 0), leaf('z', 'a', 0)]);
  const matches = ['x', 'y', 'empty', 'gone'];
  expect([...visibleChildren(index, matches)].sort()).toEqual([[ROOT_ID, ['a']], ['a', ['b']], ['b', ['y', 'x']]].sort());
  expect([...visibleChildren(indexTree([...folders, leaf('y', 'empty', 0)]), matches)].sort())
    .toEqual([[ROOT_ID, ['empty']], ['empty', ['y']]].sort());
  expect(visibleChildren(index, null)).toBe(index.childIds);
  expect([...visibleChildren(index, [])]).toEqual([]);
});
