import { describe, expect, it } from 'vitest';
import { migrate, openStore } from '../store/Store';
import { SqliteSessionStore, type PersistedSession } from './SessionStore';

const row: PersistedSession = {
  id: 's1',
  folderId: 'f1',
  title: 'Work',
  cwd: '/tmp',
  launchPath: 'pty',
  permissionMode: 'acceptEdits',
  createdAt: '2026-11-17T10:00:00.000Z',
};

describe('SqliteSessionStore', () => {
  it('creates only the session and schema version tables and records the session version', () => {
    const db = openStore(':memory:');
    try {
      new SqliteSessionStore(db);
      expect(db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'trigger') ORDER BY name").all()).toEqual([
        { type: 'table', name: 'schema_versions' },
        { type: 'table', name: 'sessions' },
      ]);
      expect(db.prepare('SELECT module, version FROM schema_versions').all()).toEqual([{ module: 'session', version: 2 }]);
    } finally {
      db.close();
    }
  });

  it('returns saved sessions, and a reopened database sees them', () => {
    const db = openStore(':memory:');
    const store = new SqliteSessionStore(db);
    store.save(row);
    expect(new SqliteSessionStore(db).load(), 'sessions after reopening').toEqual([row]);
  });

  it('keeps version 1 rows and stores the import fields in version 2', () => {
    const db = openStore(':memory:');
    migrate(db, 'session', [{
      version: 1,
      sql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT NOT NULL,
        launch_path TEXT NOT NULL, permission_mode TEXT NOT NULL, created_at TEXT NOT NULL)`,
    }]);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(row.id, row.folderId, row.title, row.cwd, row.launchPath, row.permissionMode, row.createdAt);
    const store = new SqliteSessionStore(db);
    expect(store.load(), 'the session from version 1').toEqual([row]);
    expect(db.prepare('SELECT fork_from, import_id FROM sessions').get(), 'empty import columns').toEqual({ fork_from: null, import_id: null });
    const imported = { ...row, id: 'adopted', forkFrom: row.id, importId: 'job' };
    store.save(imported);
    expect(new SqliteSessionStore(db).load(), 'the reopened import').toContainEqual(imported);
    const { forkFrom: _parent, ...finished } = imported;
    store.save(finished);
    expect(store.load(), 'the completed fork keeps its import id').toContainEqual(finished);
    db.close();
  });

  it('refuses a session schema newer than version 2', () => {
    const db = openStore(':memory:');
    db.exec("INSERT INTO schema_versions VALUES ('session', 3)");
    expect(() => new SqliteSessionStore(db), 'the known schema version').toThrow('session schema is at version 3, this build knows up to 2');
    db.close();
  });

  it('updates folder, title and permission mode on a second save and deletes on remove', () => {
    const store = new SqliteSessionStore(openStore(':memory:'));
    store.save(row);
    store.save({ ...row, folderId: 'f2', title: 'Moved', permissionMode: 'plan' });
    expect(store.load()[0], 'saved again').toMatchObject({ folderId: 'f2', title: 'Moved', permissionMode: 'plan', cwd: '/tmp' });
    store.remove('s1');
    expect(store.load(), 'sessions after remove').toEqual([]);
  });
});
