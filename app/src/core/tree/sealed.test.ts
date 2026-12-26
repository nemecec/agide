import { beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Database } from '../store/index';
import { sealedFolderOf } from './sealed';
import { SqliteTreeService } from './SqliteTreeService';

let db: Database;
let tree: SqliteTreeService;
beforeEach(() => {
  db = openStore(':memory:');
  tree = new SqliteTreeService(db);
});

describe('sealedFolderOf', () => {
  it('names the sealed folder for itself and for every node in it', () => {
    const sealed = tree.createFolder({ titleSource: 'user', title: 'Assistant' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: sealed.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const inner = tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: sealed.id });
    const deep = tree.createFolder({ titleSource: 'user', title: 'Deep', parentId: inner.id });
    db.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(sealed.id);
    expect(sealedFolderOf(tree, sealed.id), 'the folder itself').toBe(sealed.id);
    expect(sealedFolderOf(tree, leaf.id), 'a leaf in it').toBe(sealed.id);
    expect(sealedFolderOf(tree, deep.id), 'a folder two levels below').toBe(sealed.id);
  });

  it('answers nothing for a node outside and for an unknown id', () => {
    const sealed = tree.createFolder({ titleSource: 'user', title: 'Assistant' });
    const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
    const inside = tree.createFolder({ titleSource: 'user', title: 'Inside', parentId: other.id });
    db.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(sealed.id);
    expect(sealedFolderOf(tree, other.id), 'a folder beside it').toBeUndefined();
    expect(sealedFolderOf(tree, inside.id), 'a node in that folder').toBeUndefined();
    expect(sealedFolderOf(tree, 'missing'), 'an unknown id').toBeUndefined();
  });

  it('ends without an answer on a stored cycle of parents', () => {
    const a = tree.createFolder({ titleSource: 'user', title: 'a' });
    const b = tree.createFolder({ titleSource: 'user', title: 'b', parentId: a.id });
    db.prepare('UPDATE tree_nodes SET parent_id = ? WHERE id = ?').run(b.id, a.id);
    expect(sealedFolderOf(tree, b.id), 'a node in the cycle').toBeUndefined();
  });
});
