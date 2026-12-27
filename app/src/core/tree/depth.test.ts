import { describe, expect, it, vi } from 'vitest';
import { openStore } from '../store';
import { InMemoryTreeService } from './InMemoryTreeService';
import { SqliteTreeService } from './SqliteTreeService';
import { nodesVisibleTo } from '../commands/treeCommands';
import { checkPlacement } from './limits';
import { TreeSealedError, type TreeNode } from './types';

for (const kind of ['memory', 'sqlite']) describe(`${kind} tree limits`, () => {
  it('checks create, rename and the whole moved subtree at the depth boundary', () => {
    const db = openStore(':memory:');
    const tree = kind === 'memory' ? new InMemoryTreeService() : new SqliteTreeService(db);
    try {
      let parentId: string | null = null;
      const chain: string[] = [];
      for (let i = 0; i < 64; i++) { parentId = tree.createFolder({ title: 'folder', titleSource: 'user', parentId }).id; chain.push(parentId); }
      const before = tree.list();
      const listener = vi.fn(); tree.subscribe(listener);
      expect(() => tree.createFolder({ title: 'too deep', titleSource: 'user', parentId }), 'folder depth is checked in the service').toThrow(/top level/);
      expect(() => tree.createLeaf({ title: 'too deep', titleSource: 'user', parentId, surfaceType: 'note', surfaceId: 'n' }), 'leaf depth is checked in the service').toThrow(/top level/);
      expect(tree.list(), 'refused creates preserve the tree').toEqual(before);
      expect(listener, 'refused creates emit nothing').not.toHaveBeenCalled();
      const moved = tree.createFolder({ title: 'move', titleSource: 'user' });
      tree.createFolder({ title: 'child', titleSource: 'user', parentId: moved.id });
      expect(() => tree.move(moved.id, { parentId: chain[62]! }), 'the moved descendant also counts').toThrow(/top level/);
      tree.move(moved.id, { parentId: chain[61]! });
      expect(tree.get(moved.id)?.parentId, 'a subtree ending at the limit is accepted').toBe(chain[61]);
      for (const title of ['x'.repeat(4097), ' '.repeat(5)]) {
        expect(() => tree.createFolder({ title, titleSource: 'user' }), 'folder titles are checked').toThrow(/title/);
        expect(() => tree.createLeaf({ title, titleSource: 'user', parentId: null, surfaceType: 'note', surfaceId: 'n' }), 'leaf titles are checked').toThrow(/title/);
        expect(() => tree.rename(moved.id, title, 'user'), 'renames are checked').toThrow(/title/);
      }
      expect(tree.rename(moved.id, 'x'.repeat(4096), 'user').title.length, 'the title boundary is accepted').toBe(4096);
    } finally { db.close(); }
  });

  it('holds the depth limit and the seal on every path into a sealed folder', () => {
    const db = openStore(':memory:');
    const tree = kind === 'memory' ? new InMemoryTreeService() : new SqliteTreeService(db);
    try {
      const chain = [tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' }).id];
      const sealed = tree.seal(chain[0]!, 'assistant');
      for (let i = 1; i < 64; i++) chain.push(sealed.createFolder({ title: 'folder', titleSource: 'assistant', parentId: chain.at(-1)! }).id);
      const deepest = chain.at(-1)!;
      expect(() => sealed.createFolder({ title: 'too deep', titleSource: 'assistant', parentId: deepest }), 'a folder made through the handle has the limit').toThrow(/top level/);
      expect(() => sealed.createLeaf({ title: 'too deep', titleSource: 'assistant', parentId: deepest, surfaceType: 'note', surfaceId: 'n' }), 'a leaf made through the handle has the limit').toThrow(/top level/);
      const moved = sealed.createFolder({ title: 'move', titleSource: 'assistant', parentId: chain[0]! });
      sealed.createFolder({ title: 'child', titleSource: 'assistant', parentId: moved.id });
      expect(() => sealed.move(moved.id, { parentId: chain[62]! }), 'a move through the handle has the limit').toThrow(/top level/);
      expect(sealed.move(moved.id, { parentId: chain[61]! }).parentId, 'a move that ends at the limit is accepted').toBe(chain[61]);
      const leaf = { title: 'outside', titleSource: 'user' as const, surfaceType: 'note', surfaceId: 'n' };
      for (const parentId of [chain[0]!, deepest]) {
        expect(() => tree.createFolder({ title: 'outside', titleSource: 'user', parentId }), 'the seal refuses a folder at every depth').toThrow(TreeSealedError);
        expect(() => tree.createLeaf({ ...leaf, parentId }), 'the seal refuses a leaf at every depth').toThrow(TreeSealedError);
        expect(() => tree.move(moved.id, { parentId }), 'the seal refuses a move at every depth').toThrow(TreeSealedError);
      }
    } finally { db.close(); }
  });
});

it('ends the depth check below a stored cycle of parents', () => {
  const folder = (id: string, parentId: string | null): TreeNode => ({ id, parentId, kind: 'folder', title: id, titleSource: 'user', order: 0 });
  const nodes = new Map([['a', folder('a', 'b')], ['b', folder('b', 'a')]]);
  let lookups = 0;
  const get = (id: string) => { if (++lookups > 100) throw new Error('the walk does not end'); return nodes.get(id); };
  expect(() => checkPlacement(get, 'a', [folder('moved', null)]), 'the depth of a cycle is finite').not.toThrow();
});

it('lists, scopes and removes a stored deep chain in one transaction', () => {
  const db = openStore(':memory:');
  try {
    const tree = new SqliteTreeService(db);
    const insert = db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position) VALUES (?, ?, 'folder', 'old', 0)");
    db.exec('BEGIN');
    for (let i = 0; i < 20000; i++) insert.run(String(i), i ? String(i - 1) : null);
    db.exec('COMMIT');
    const reopened = new SqliteTreeService(db);
    expect(reopened.list().map(n => n.id), 'startup listing preserves the entire chain').toEqual(Array.from({ length: 20000 }, (_, i) => String(i)));
    expect(tree.isWithin('19999', '0'), 'deep ancestry resolves').toBe(true);
    const scope = vi.spyOn(tree, 'isWithin').mockImplementation(() => { throw new Error('bulk listing must not query ancestors per node'); });
    expect(nodesVisibleTo(tree, { kind: 'mcp', sessionId: 's', folderId: '0' }).length, 'agent listing includes the chain').toBe(20000);
    expect(scope, 'bulk listing does not repeat ancestor queries').not.toHaveBeenCalled();
    expect(() => tree.createFolder({ title: 'new', titleSource: 'user', parentId: '19999' }), 'legacy depth cannot grow').toThrow(/top level/);
    db.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON tree_nodes WHEN OLD.id = '10000' BEGIN SELECT RAISE(ABORT, 'stop'); END");
    expect(() => tree.remove('0'), 'a failing descendant deletion aborts the transaction').toThrow(/stop/);
    expect(tree.list().length, 'earlier deletions roll back').toBe(20000);
    db.exec('DROP TRIGGER refuse_delete');
    const listener = vi.fn(); tree.subscribe(listener);
    const removed = tree.remove('0');
    expect(removed.length, 'removal returns every descendant').toBe(20000);
    expect(removed[19999]?.id, 'returned order stays parent first').toBe('19999');
    expect(tree.list(), 'deepest-first deletion empties the table').toEqual([]);
    expect(listener, 'removal emits one committed event').toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it('walks an old in-memory chain without recursive calls or repeated scans', () => {
  const tree = new InMemoryTreeService();
  const nodes = (tree as unknown as { nodes: Map<string, TreeNode> }).nodes;
  for (let i = 0; i < 20000; i++) nodes.set(String(i), { id: String(i), parentId: i ? String(i - 1) : null, kind: 'folder', title: 'old', titleSource: 'unknown', order: 0 });
  expect(tree.list().length, 'all old folders are readable').toBe(20000);
  expect(tree.isWithin('19999', '0'), 'old ancestry resolves').toBe(true);
  expect(tree.remove('0').length, 'all old folders can be removed').toBe(20000);
});

it('refuses moving stored overlong titles until they are shortened', () => {
  const db = openStore(':memory:');
  try {
    const tree = new SqliteTreeService(db);
    const root = tree.createFolder({ title: 'root', titleSource: 'user' });
    const child = tree.createFolder({ title: 'child', titleSource: 'user', parentId: root.id });
    db.prepare('UPDATE tree_nodes SET title = ? WHERE id = ?').run('x'.repeat(4097), child.id);
    const destination = tree.createFolder({ title: 'destination', titleSource: 'user' });
    expect(() => tree.move(root.id, { parentId: destination.id }), 'moved descendants also obey the title limit').toThrow(/Shorten/);
    expect(tree.get(root.id)?.parentId, 'refusal preserves the original parent').toBeNull();
    tree.rename(child.id, 'short', 'user');
    tree.move(root.id, { parentId: destination.id });
    expect(tree.get(root.id)?.parentId, 'shortening the title permits the move').toBe(destination.id);
  } finally { db.close(); }
});

for (const kind of ['memory', 'sqlite']) it(`${kind} reorders and raises a legacy subtree`, () => {
  const db = openStore(':memory:');
  const tree = kind === 'memory' ? new InMemoryTreeService() : new SqliteTreeService(db);
  try {
    for (let i = 0; i < 100; i++) {
      const node: TreeNode = { id: String(i), parentId: i ? String(i - 1) : null, kind: 'folder', title: 'x'.repeat(4097), titleSource: 'unknown', order: 0 };
      if (tree instanceof InMemoryTreeService) (tree as unknown as { nodes: Map<string, TreeNode> }).nodes.set(node.id, node);
      else db.prepare("INSERT INTO tree_nodes (id,parent_id,kind,title,position) VALUES (?,?,'folder',?,0)").run(node.id, node.parentId, node.title);
    }
    expect(() => tree.move('0', { parentId: null, index: 0 }), 'same-parent ordering accepts legacy depth and titles').not.toThrow();
    expect(() => tree.move('1', { parentId: null }), 'moving upwards accepts legacy depth and titles').not.toThrow();
    expect(tree.get('1')?.parentId, 'the subtree reaches the top').toBeNull();
    expect(() => tree.move('1', { parentId: '0' }), 'a deeper move names the invalid descendant').toThrow(/node 1/);
  } finally { db.close(); }
});
