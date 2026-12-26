import { expect, it } from 'vitest';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { folderOf, presentCaller, trackSessionLeaves } from './presentCaller';

it('reads the present leaf and refuses a caller without a folder', () => {
  const tree = new InMemoryTreeService();
  const old = tree.createFolder({ titleSource: 'user', title: 'Old' }).id;
  const next = tree.createFolder({ titleSource: 'user', title: 'Next' }).id;
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: old, surfaceType: 'claude-session', surfaceId: 's' });
  const caller = { kind: 'mcp', sessionId: 's', folderId: old } as const;
  expect(folderOf(tree, 's')).toBe(old);
  tree.move(leaf.id, { parentId: next });
  expect(presentCaller(tree, caller)).toMatchObject({ folderId: next });
  tree.move(leaf.id, { parentId: null });
  expect(folderOf(tree, 's')).toBeUndefined();
  expect(() => presentCaller(tree, caller)).toThrow('outside a folder');
  tree.remove(leaf.id);
  expect(folderOf(tree, 's')).toBeUndefined();
  expect(presentCaller(tree, { kind: 'ui' })).toEqual({ kind: 'ui' });
});

it('uses the tracked leaf even when another leaf names the same session', () => {
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' }).id;
  tree.createLeaf({ titleSource: 'user', title: 'Copy', parentId: folder, surfaceType: 'claude-session', surfaceId: 's' });
  trackSessionLeaves(tree, () => undefined);
  expect(folderOf(tree, 's')).toBeUndefined();
});
