import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTrees } from '../fixtures/tempTrees';
import { migrate, openStore, type Database } from '../store/index';
import { SqliteTreeService } from './SqliteTreeService';
import { TREE_MODULE, treeMigrations } from './treeMigrations';
import { describeTreeServiceContract } from './treeServiceContract';

describeTreeServiceContract('SqliteTreeService', () => new SqliteTreeService(openStore(':memory:')));

describe('SqliteTreeService on a stored cycle', () => {
  it('answers isWithin without looping when the stored parents form a cycle', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const a = tree.createFolder({ titleSource: 'user', title: 'a' });
    const b = tree.createFolder({ titleSource: 'user', title: 'b', parentId: a.id });
    db.prepare('UPDATE tree_nodes SET parent_id = ? WHERE id = ?').run(b.id, a.id);
    expect(tree.isWithin(a.id, 'unrelated'), 'a node in a cycle is not within a stranger').toBe(false);
    expect(tree.isWithin(a.id, b.id), 'a node in a cycle is within its stored parent').toBe(true);
  });
});

describe('SqliteTreeService persistence', () => {
  const dirs: string[] = [];
  const open: Database[] = [];
  const database = (dir: string): Database => {
    const db = openStore(join(dir, 'app.db'));
    open.push(db);
    return db;
  };
  afterEach(() => {
    try {
      for (const db of open.splice(0)) db.close();
    } finally {
      removeTrees(...dirs.splice(0));
    }
  });

  it('shows the same tree after the database file is reopened', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tree-db-'));
    dirs.push(dir);
    const first = database(dir);
    const tree = new SqliteTreeService(first);
    const outer = tree.createFolder({ titleSource: 'user', title: 'outer' });
    const inner = tree.createFolder({ titleSource: 'user', title: 'inner', parentId: outer.id });
    tree.createLeaf({ titleSource: 'user', title: 'S', parentId: inner.id, surfaceType: 'claude-session', surfaceId: 's1' });
    tree.createFolder({ titleSource: 'user', title: 'sibling', index: 0 });
    const before = tree.list();
    first.close();
    open.splice(open.indexOf(first), 1);

    const reopened = new SqliteTreeService(database(dir));
    expect(reopened.list(), 'nodes, parents and orders survive a restart').toEqual(before);
  });

  it('keeps the source of a title and the seal of a folder after a reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tree-db-'));
    dirs.push(dir);
    const first = database(dir);
    const tree = new SqliteTreeService(first);
    const sealed = tree.createFolder({ title: 'Assistant', titleSource: 'app' });
    const inside = tree.createLeaf({ title: 'Session', titleSource: 'agent', parentId: sealed.id, surfaceType: 'claude-session', surfaceId: 's1' });
    first.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(sealed.id);
    first.close();
    open.splice(open.indexOf(first), 1);

    const reopened = new SqliteTreeService(database(dir));
    expect(reopened.get(sealed.id), 'the sealed folder').toMatchObject({ titleSource: 'app', sealedBy: 'assistant' });
    expect(reopened.get(inside.id)?.titleSource, 'the source of the leaf').toBe('agent');
    expect(reopened.get(inside.id), 'the seal stands on the folder alone').not.toHaveProperty('sealedBy');
  });

  it('reads a node of the schema before the title source as unknown and open', () => {
    const db = openStore(':memory:');
    migrate(db, TREE_MODULE, treeMigrations.slice(0, 2));
    db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position) VALUES ('old', NULL, 'folder', 'Old', 0)").run();
    const node = new SqliteTreeService(db).get('old');
    expect(node, 'the node of the earlier schema').toEqual({ kind: 'folder', id: 'old', parentId: null, title: 'Old', titleSource: 'unknown', order: 0 });
  });

  it('refuses a stored source and a stored seal that the tree does not know', () => {
    const db = openStore(':memory:');
    const { id } = new SqliteTreeService(db).createFolder({ titleSource: 'user', title: 'F' });
    expect(() => db.prepare("UPDATE tree_nodes SET title_source = 'page' WHERE id = ?").run(id), 'an unknown source').toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE tree_nodes SET sealed_by = 'agent' WHERE id = ?").run(id), 'an unknown owner of a seal').toThrow(/CHECK/);
  });

  it('applies the schema once and records the tree version', () => {
    const db = openStore(':memory:');
    new SqliteTreeService(db);
    new SqliteTreeService(db);
    const row = db.prepare("SELECT version FROM schema_versions WHERE module = 'tree'").get();
    expect(row, 'tree module has a recorded schema version').toMatchObject({ version: treeMigrations.length });
  });

  it('removes the descendants rows from the database, not only from the listing', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const outer = tree.createFolder({ titleSource: 'user', title: 'outer' });
    tree.createFolder({ titleSource: 'user', title: 'inner', parentId: outer.id });
    tree.remove(outer.id);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM tree_nodes').get();
    expect(rows, 'table is empty after the subtree removal').toMatchObject({ n: 0 });
  });

  it('undoes the insertion when placing the siblings fails, and tells no listener', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const create = (title: string, index?: number) => tree.createFolder({ titleSource: 'user', title, ...(index === undefined ? {} : { index }) });
    try {
      create('first');
      create('second');
      const before = tree.list();
      const events: unknown[] = [];
      tree.subscribe((event) => events.push(event));
      db.exec(`CREATE TRIGGER reject_position BEFORE UPDATE OF position ON tree_nodes
        WHEN NEW.title = 'first' BEGIN SELECT RAISE(ABORT, 'placement refused'); END`);
      expect(() => create('inserted', 0), 'the sibling cannot move').toThrow(/placement refused/);
      expect([tree.list(), events], 'the tree is as before').toEqual([before, []]);
      db.exec('DROP TRIGGER reject_position');
      create('retry', 0);
      expect(tree.children(null).map((node) => [node.title, node.order]), 'a later insertion').toEqual([['retry', 0], ['first', 1], ['second', 2]]);
      expect(events, 'one event').toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('has committed a change when its listeners hear of it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tree-db-'));
    dirs.push(dir);
    const tree = new SqliteTreeService(database(dir));
    const other = new SqliteTreeService(database(dir));
    const read: unknown[] = [];
    tree.subscribe((event) => {
      if (event.type === 'tree.node_created') read.push(other.get(event.node.id));
    });
    const node = tree.createFolder({ titleSource: 'user', title: 'visible' });
    expect(read, 'what another connection reads during the event').toEqual([node]);
  });

  it('leaves the database unchanged when an operation fails midway', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db, () => 'same-id');
    tree.createFolder({ titleSource: 'user', title: 'A' });
    expect(() => tree.createFolder({ titleSource: 'user', title: 'B' }), 'duplicate id violates the primary key').toThrow();
    expect(tree.list().map((n) => n.title), 'the failed insert left no row and no open transaction').toEqual(['A']);
    expect(() => db.exec('BEGIN; COMMIT;'), 'no transaction is left open').not.toThrow();
  });
});

it('persists the seal across service instances and allows a fresh handle', () => {
  const db = openStore(':memory:');
  try {
    const first = new SqliteTreeService(db);
    const folder = first.createFolder({ titleSource: 'user', title: 'Assistant' });
    first.seal(folder.id, 'assistant');
    const second = new SqliteTreeService(db);
    expect(() => second.createFolder({ titleSource: 'user', title: 'x', parentId: folder.id }), 'persisted seal refuses creation').toThrow(expect.objectContaining({ code: 'sealed' }));
    expect(() => second.remove(folder.id), 'persisted seal refuses removal').toThrow(expect.objectContaining({ code: 'sealed' }));
    const handle = second.seal(folder.id, 'assistant');
    expect(handle.createFolder({ titleSource: 'user', title: 'inside', parentId: folder.id }).parentId, 'fresh handle works').toBe(folder.id);
  } finally { db.close(); }
});
