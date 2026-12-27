import { expect, it } from 'vitest';
import { openStore, migrate } from './Store';
import { immediate } from '../import/log/SqliteImportLog';
it('keeps the original reason when SQLite aborts a migration transaction', () => {
  const db = openStore(':memory:');
  try {
    expect(() => migrate(db, 'failure', [{ version: 1, sql: "CREATE TABLE t(x); CREATE TRIGGER reject BEFORE INSERT ON t BEGIN SELECT RAISE(ROLLBACK, 'database or disk is full'); END; INSERT INTO t VALUES(1);" }]), 'first database error reaches caller').toThrow('database or disk is full');
  } finally { db.close(); }
});
it('keeps the original import failure after automatic rollback', () => {
  const db = openStore(':memory:');
  try {
    expect(() => immediate(db, () => { db.exec('ROLLBACK'); throw new Error('database or disk is full'); }), 'rollback does not replace import error').toThrow('database or disk is full');
  } finally { db.close(); }
});

import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteChangesetStore } from '../review/store/SqliteChangesetStore';
import { SqliteBaseChecks } from '../review/base/SqliteBaseChecks';
import { SqliteExtensionStore } from '../browser/extensions/store/SqliteExtensionStore';
import { SqliteSessionRefsStore } from '../sessionrefs/SqliteSessionRefsStore';
for (const [label, prototype, method] of [
  ['tree', SqliteTreeService.prototype, 'mutate'],
  ['review', SqliteChangesetStore.prototype, 'transaction'],
  ['base checks', SqliteBaseChecks.prototype, 'immediate'],
  ['extensions', SqliteExtensionStore.prototype, 'transaction'],
  ['session references', SqliteSessionRefsStore.prototype, 'write'],
] as const) {
  it(`preserves the write error in ${label} after SQLite ends the transaction`, () => {
    const db = openStore(':memory:');
    const store = Object.assign(Object.create(prototype), { db, deps: { db } });
    try {
      expect(() => store[method](() => { db.exec('ROLLBACK'); throw new Error('database or disk is full'); }), 'first error survives cleanup').toThrow('database or disk is full');
    } finally { db.close(); }
  });
}

import { rollback } from './rollback';
it('rolls back only the savepoint and releases it inside a live transaction', () => {
  const db = openStore(':memory:');
  try {
    db.exec('CREATE TABLE kept(x); BEGIN; INSERT INTO kept VALUES(1); SAVEPOINT work; INSERT INTO kept VALUES(2)');
    rollback(db, 'work');
    expect(db.prepare('SELECT x FROM kept').all(), 'savepoint writes undone, outer write retained').toEqual([{ x: 1 }]);
    expect(() => db.exec('RELEASE work'), 'savepoint released').toThrow(/no such savepoint/);
    expect(db.isTransaction, 'outer transaction stays open').toBe(true);
    db.exec('COMMIT');
  } finally { db.close(); }
});
