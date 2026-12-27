import { expect, it } from 'vitest';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import { TreeFolders } from './TreeFolders';
it('reserves room for the swarm session leaves before creating its folder', () => {
  const tree = new InMemoryTreeService();
  let parentId: string | null = null;
  for (let i = 0; i < 62; i++) parentId = tree.createFolder({ title: 'parent', titleSource: 'user', parentId }).id;
  const folders = new TreeFolders(tree);
  const allowed = folders.create('swarm', parentId, 'user');
  expect(() => tree.createLeaf({ title: 'agent', titleSource: 'user', parentId: allowed, surfaceType: 'claude-session', surfaceId: 's' }), 'a permitted swarm has room for leaves').not.toThrow();
  expect(() => folders.create('too deep', allowed, 'user'), 'swarm admission reserves the leaf level').toThrow(/top level/);
  expect(tree.list().some(n => n.title === 'too deep'), 'refusal leaves no swarm folder').toBe(false);
});
