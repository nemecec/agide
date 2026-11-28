import { describe, expect, it } from 'vitest';
import { migrate, openStore, type Database } from '../store/index';
import { TREE_MODULE, treeMigrations } from '../tree/treeMigrations';
import { MOUNTS_MODULE, mountsMigrations } from './mountsMigrations';

function fresh(): Database {
  const db = openStore(':memory:');
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, MOUNTS_MODULE, mountsMigrations);
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position) VALUES ('f1', NULL, 'folder', 'Folder', 0)").run();
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position, surface_type, surface_id) VALUES ('l1', 'f1', 'leaf', 'Vault', 0, 'mount', 'm1')").run();
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position, surface_type, surface_id) VALUES ('l2', 'f1', 'leaf', 'Docs', 1, 'mount', 'm2')").run();
  return db;
}

type Row = Record<string, string | number | null>;

const MOUNT: Row = {
  id: 'm1', node_id: 'l1', given_path: '~/vault', real_path: '/home/x/vault', kind: 'directory', root_device: 16777231, root_inode: 123456, mode: 'read', agent_access: 'off', show_hidden: 0,
  state: 'ok', created_at: 't', updated_at: 't',
};

function insert(db: Database, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO mounts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
}

function refuses(row: Row, setup: (db: Database) => void = () => undefined): boolean {
  const db = fresh();
  setup(db);
  try {
    insert(db, row);
    return false;
  } catch {
    return true;
  }
}

describe('mounts migration 1', () => {
  it('accepts a read-only directory mount and a read-write file mount with agent read access', () => {
    expect(refuses(MOUNT), 'a directory mount with the defaults').toBe(false);
    expect(refuses({ ...MOUNT, kind: 'file', mode: 'read_write', agent_access: 'read', show_hidden: 1, state: 'moved' }), 'a file mount with every switch on').toBe(false);
  });

  it('has no write value for agent access: agents hold no standing write right', () => {
    expect(refuses({ ...MOUNT, agent_access: 'read_write' }), 'agent access read_write').toBe(true);
    expect(refuses({ ...MOUNT, agent_access: 'write' }), 'agent access write').toBe(true);
  });

  it('refuses values outside the allowed sets and a real path that is not absolute', () => {
    expect(refuses({ ...MOUNT, mode: 'write' }), 'an unknown mode').toBe(true);
    expect(refuses({ ...MOUNT, kind: 'link' }), 'an unknown kind').toBe(true);
    expect(refuses({ ...MOUNT, state: 'gone' }), 'an unknown state').toBe(true);
    expect(refuses({ ...MOUNT, show_hidden: 2 }), 'a hidden flag of 2').toBe(true);
    expect(refuses({ ...MOUNT, real_path: 'vault' }), 'a relative real path').toBe(true);
    expect(refuses({ ...MOUNT, given_path: '' }), 'an empty given path').toBe(true);
    expect(refuses({ ...MOUNT, given_path: 'x'.repeat(4097) }), 'a given path above 4096 characters').toBe(true);
    expect(refuses({ ...MOUNT, root_inode: null }), 'no inode').toBe(true);
  });

  it('gives a leaf one mount, and two leaves may mount the same real path', () => {
    const first = (db: Database): void => insert(db, MOUNT);
    expect(refuses({ ...MOUNT, id: 'm9' }, first), 'a second mount for the same leaf').toBe(true);
    expect(refuses({ ...MOUNT, id: 'm2', node_id: 'l2' }, first), 'another leaf for the same real path').toBe(false);
    expect(refuses({ ...MOUNT, node_id: 'nope' }), 'a leaf that does not exist').toBe(true);
  });

  it('goes with its leaf and with the folder of its leaf', () => {
    const db = fresh();
    insert(db, MOUNT);
    insert(db, { ...MOUNT, id: 'm2', node_id: 'l2' });
    db.prepare("DELETE FROM tree_nodes WHERE id = 'l1'").run();
    expect(db.prepare('SELECT id FROM mounts').all(), 'the mount of the removed leaf is gone').toEqual([{ id: 'm2' }]);
    db.prepare("DELETE FROM tree_nodes WHERE id = 'f1'").run();
    expect(db.prepare('SELECT count(*) AS n FROM mounts').get(), 'the folder takes the rest').toEqual({ n: 0 });
  });

  it('stores no entries, no entry count and no watch tier', () => {
    const columns = (fresh().prepare('PRAGMA table_info(mounts)').all() as { name: string }[]).map((column) => column.name);
    expect(columns.filter((name) => /entr|count|tier|watch/.test(name)), 'columns that would hold runtime facts').toEqual([]);
  });
});
