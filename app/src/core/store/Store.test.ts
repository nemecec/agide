import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { databaseFile, migrate, openStore } from './Store';

describe('store migrations', () => {
  it('applies pending migrations once and records the version per module', () => {
    const db = openStore(':memory:');
    const migrations = [
      { version: 1, sql: 'CREATE TABLE a (id TEXT PRIMARY KEY)' },
      { version: 2, sql: 'ALTER TABLE a ADD COLUMN title TEXT' },
    ];
    expect(migrate(db, 'tree', migrations), 'first run reaches the last version').toBe(2);
    expect(migrate(db, 'tree', migrations), 'second run applies nothing and keeps the version').toBe(2);
    expect(migrate(db, 'session', []), 'another module starts at version 0').toBe(0);
  });

  it('rolls back a failing migration and keeps the previous version', () => {
    const db = openStore(':memory:');
    migrate(db, 'tree', [{ version: 1, sql: 'CREATE TABLE a (id TEXT)' }]);
    const failing = [
      { version: 1, sql: 'CREATE TABLE a (id TEXT)' },
      { version: 2, sql: 'CREATE TABLE b (id TEXT); SELECT * FROM missing_table' },
    ];
    expect(() => migrate(db, 'tree', failing), 'broken SQL throws').toThrow();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'b'").all();
    expect(tables, 'table from the failed migration is rolled back').toEqual([]);
    expect(migrate(db, 'tree', [{ version: 1, sql: 'CREATE TABLE a (id TEXT)' }]), 'version stays at 1').toBe(1);
  });

  it('refuses a database that a newer build migrated further', () => {
    const db = openStore(':memory:');
    migrate(db, 'tree', [
      { version: 1, sql: 'CREATE TABLE a (id TEXT)' },
      { version: 2, sql: 'CREATE TABLE b (id TEXT)' },
    ]);
    expect(() => migrate(db, 'tree', [{ version: 1, sql: 'CREATE TABLE a (id TEXT)' }]), 'older build on a newer schema').toThrow(
      'tree schema is at version 2, this build knows up to 1',
    );
  });
});

describe('store migrations and the data', () => {
  it('sorts the migrations, and refuses a gap without running the step after it', () => {
    const db = openStore(':memory:');
    try {
      const unordered = [
        { version: 2, sql: 'ALTER TABLE ordered ADD COLUMN title TEXT' },
        { version: 1, sql: 'CREATE TABLE ordered (id TEXT)' },
      ];
      expect(migrate(db, 'ordered', unordered), 'both steps run').toBe(2);
      const create = 'CREATE TABLE skipped (id TEXT)';
      expect(() => migrate(db, 'gap', [{ version: 2, sql: create }]), 'version 1 is not there').toThrow(/consecutive/);
      expect(migrate(db, 'gap', [{ version: 1, sql: create }]), 'the table was not created').toBe(1);
    } finally {
      db.close();
    }
  });

  it('enforces references, and leaves nothing of a migration that breaks one', () => {
    const db = openStore(':memory:');
    const first = { version: 1, sql: 'CREATE TABLE parent (id TEXT PRIMARY KEY); CREATE TABLE child (parent_id TEXT REFERENCES parent(id));' };
    const fill = (parent: string) => [first, { version: 2, sql: `INSERT INTO parent VALUES ('p'); INSERT INTO child VALUES ('${parent}');` }];
    try {
      migrate(db, 'data', [first]);
      expect(() => migrate(db, 'data', fill('missing')), 'a child without a parent').toThrow(/FOREIGN KEY/);
      expect(db.prepare('SELECT * FROM parent').all(), 'the first row of the failed step').toEqual([]);
      expect(migrate(db, 'data', fill('p')), 'the step runs again').toBe(2);
      expect(db.prepare('SELECT * FROM child').all(), 'the child').toEqual([{ parent_id: 'p' }]);
    } finally {
      db.close();
    }
  });

  it('runs a migration once for two connections, and waits for the change of the other one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agide-store-'));
    const [first, second] = [openStore(join(dir, 'store.sqlite')), openStore(join(dir, 'store.sqlite'))];
    const one = { version: 1, sql: 'CREATE TABLE shared (id TEXT)' };
    const two = { version: 2, sql: 'ALTER TABLE shared ADD COLUMN title TEXT' };
    try {
      migrate(first, 'shared', [one]);
      expect(migrate(second, 'shared', [one]), 'the version that the other connection reached').toBe(1);
      first.exec('BEGIN IMMEDIATE');
      first.prepare('INSERT INTO shared VALUES (?)').run('held');
      second.exec('PRAGMA busy_timeout = 0');
      expect(() => migrate(second, 'shared', [one, two]), 'while the other connection writes').toThrow(/locked/);
      first.exec('COMMIT');
      expect(migrate(second, 'shared', [one, two]), 'after its commit').toBe(2);
      expect(second.prepare('SELECT * FROM shared').all(), 'the row of the other connection').toEqual([{ id: 'held', title: null }]);
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the file of a database on disk and none for one in memory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agide-store-'));
    const [disk, memory] = [openStore(join(dir, 'store.sqlite')), openStore(':memory:')];
    try {
      expect(databaseFile(disk), 'on disk').toMatch(/store\.sqlite$/);
      expect(databaseFile(memory), 'in memory').toBeUndefined();
    } finally {
      disk.close();
      memory.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
