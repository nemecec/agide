import { describe, expect, it } from 'vitest';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { migrate, openStore, type Database } from '../store/index';
import { treeMigrations, TREE_MODULE } from '../tree/treeMigrations';
import { ACCESS_MODULE, accessMigrations } from './accessMigrations';
import { ACCESS_ACTIONS, ACCESS_TARGET_KINDS } from './types';

function fresh(): Database {
  const db = openStore(':memory:');
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, INBOX_MODULE, inboxMigrations);
  migrate(db, ACCESS_MODULE, accessMigrations);
  db.prepare("INSERT INTO inbox_items (id, kind, source, origin, message, text_author, created_at, updated_at) VALUES ('r1', 'approval', 'app', 'access:request', 'asks', 'app', 't', 't')").run();
  return db;
}

const INSERT =
  "INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, state, scope, reason, message, decided_at, created_at, expires_at) VALUES ('r1', 's', ?, 'note', 'n', 'node', '{}', '[\"once\"]', 'waiting', ?, ?, ?, ?, ?, 't', 't2')";

const refused = (db: Database, action: string, state: string, scope: string | null, reason: string | null, message: string | null, decidedAt: string | null): boolean => {
  try {
    db.prepare(INSERT).run(action, state, scope, reason, message, decidedAt);
    return false;
  } catch {
    return true;
  }
};

describe('access migration 1', () => {
  it('accepts a pending request and one allowed with a scope', () => {
    expect(refused(fresh(), 'note.read', 'pending', null, null, null, null), 'a pending request').toBe(false);
    expect(refused(fresh(), 'note.read', 'allowed', 'once', null, null, 't'), 'an allowed request with a scope').toBe(false);
    expect(refused(fresh(), 'mount.write', 'denied', null, 'conflict', 'file changed', 't'), 'a denial with a reason and a message').toBe(false);
  });

  it('refuses an allow without a scope, a scope without an allow, a deny reason or message on another state, and an unknown action', () => {
    expect(refused(fresh(), 'note.read', 'allowed', null, null, null, 't'), 'an allow without a scope').toBe(true);
    expect(refused(fresh(), 'note.read', 'denied', 'once', 'user', null, 't'), 'a scope on a denial').toBe(true);
    expect(refused(fresh(), 'note.read', 'allowed', 'once', 'user', null, 't'), 'a reason on an allowed request').toBe(true);
    expect(refused(fresh(), 'note.read', 'expired', null, null, 'late', 't'), 'a message on an expired request').toBe(true);
    expect(refused(fresh(), 'note.erase', 'pending', null, null, null, null), 'an unknown action').toBe(true);
  });

  it('takes the action that defines a resource on a resource target and refuses a target kind that does not exist', () => {
    const insert =
      "INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at) VALUES ('r1', 's', ?, ?, 'x', 'node', '{}', '[\"once\"]', 'waiting', 't', 't2')";
    const taken = (action: string, kind: string): boolean => {
      try {
        fresh().prepare(insert).run(action, kind);
        return true;
      } catch {
        return false;
      }
    };
    expect(taken('resource.define', 'resource'), 'a definition request on a resource').toBe(true);
    expect(taken('note.read', 'resource'), 'the target kind is not tied to one action').toBe(true);
    expect(taken('resource.define', 'device'), 'an unknown target kind').toBe(false);
    expect(taken('resource.erase', 'resource'), 'an unknown action on a resource').toBe(false);
  });

  it('keeps the decision time with the state and limits the message', () => {
    expect(refused(fresh(), 'note.read', 'pending', null, null, null, 't'), 'a pending request with a decision time').toBe(true);
    expect(refused(fresh(), 'note.read', 'denied', null, 'user', null, null), 'a decided request without a time').toBe(true);
    expect(refused(fresh(), 'note.read', 'denied', null, 'user', 'x'.repeat(501), 't'), 'a message above 500 characters').toBe(true);
  });

  it('removes a request with its item', () => {
    const db = fresh();
    db.prepare(INSERT).run('note.read', 'pending', null, null, null, null);
    db.prepare("DELETE FROM inbox_items WHERE id = 'r1'").run();
    expect(db.prepare('SELECT count(*) AS n FROM access_requests').get(), 'the request went with its item').toEqual({ n: 0 });
  });

  it('keeps the path of a mount request in a column of its own that reads as an empty path when nothing was written', () => {
    const db = fresh();
    db.prepare(INSERT).run('mount.read', 'pending', null, null, null, null);
    expect(db.prepare('SELECT target_path FROM access_requests').get(), 'a row written without a path has the empty path').toEqual({ target_path: '' });
    const column = (db.prepare("SELECT name, type, \"notnull\" AS required, dflt_value AS fallback FROM pragma_table_info('access_requests') WHERE name = 'target_path'").all() as unknown[])[0];
    expect(column, 'the column is text, required, and defaults to the empty string').toEqual({ name: 'target_path', type: 'TEXT', required: 1, fallback: "''" });
  });

  it('indexes the open requests by session, action, target, path and state, in that order', () => {
    const columns = (fresh().prepare("SELECT name FROM pragma_index_info('access_requests_open') ORDER BY seqno").all() as { name: string }[]).map((entry) => entry.name);
    expect(columns, 'the path sits between the target and the state').toEqual(['session_id', 'action', 'target_id', 'target_path', 'state']);
  });
});

const VERSION_ONE = accessMigrations.slice(0, 1);
const ACTIONS_OF_VERSION_ONE = ['note.read', 'note.change', 'note.remove', 'mount.read', 'mount.write', 'resource.define'] as const;
const KIND_OF_ACTION: Readonly<Record<(typeof ACTIONS_OF_VERSION_ONE)[number], string>> = {
  'note.read': 'note',
  'note.change': 'note',
  'note.remove': 'note',
  'mount.read': 'mount',
  'mount.write': 'mount',
  'resource.define': 'resource',
};
const STATES = ['pending', 'allowed', 'denied', 'expired', 'withdrawn'] as const;
const SCOPES = ['once', 'session', 'always'] as const;
const REASONS = ['user', 'stale', 'conflict', 'scope', 'failed'] as const;
const DELIVERIES = ['none', 'in_call', 'notice', 'stdin', 'context', 'read', 'failed'] as const;

/** A database as a build with migration 1 only left it: the tree, the inbox and the request table of version 1. */
function versionOne(options: { readonly foreignKeys?: boolean } = {}): Database {
  const db = openStore(':memory:');
  if (options.foreignKeys === false) db.exec('PRAGMA foreign_keys = OFF');
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, INBOX_MODULE, inboxMigrations);
  migrate(db, ACCESS_MODULE, VERSION_ONE);
  return db;
}

const addItem = (db: Database, id: string): void => {
  db.prepare("INSERT INTO inbox_items (id, kind, source, origin, message, text_author, created_at, updated_at) VALUES (?, 'approval', 'app', 'access:request', 'asks', 'app', 't', 't')").run(id);
};

/** One request for each action and state, with every column that the state allows filled and the path column filled on all of them. */
function fillAllCombinations(db: Database): number {
  let n = 0;
  for (const action of ACTIONS_OF_VERSION_ONE) {
    for (const state of STATES) {
      n += 1;
      const id = `req-${n}`;
      addItem(db, id);
      const decided = state === 'pending' ? null : `2026-12-01T10:0${n % 10}:00.000Z`;
      db.prepare(
        `INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_path, target_node_id, input, offered, call_state, state,
           scope, reason, message, performed, delivery, created_at, expires_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        `session-${n}`,
        action,
        KIND_OF_ACTION[action],
        `target-${n}`,
        `docs/file-${n}.md`,
        `node-${n}`,
        JSON.stringify({ path: `docs/file-${n}.md`, text: `input ${n}` }),
        JSON.stringify(SCOPES.slice(0, 1 + (n % 3))),
        (['waiting', 'returned', 'closed'] as const)[n % 3] as string,
        state,
        state === 'allowed' ? (SCOPES[n % 3] as string) : null,
        state === 'denied' ? (REASONS[n % 5] as string) : null,
        state === 'denied' ? `message ${n}` : null,
        state === 'allowed' ? 1 : 0,
        DELIVERIES[n % 7] as string,
        `2026-12-01T09:00:0${n % 10}.000Z`,
        `2026-12-02T09:00:0${n % 10}.000Z`,
        decided,
      );
    }
  }
  return n;
}

const allRows = (db: Database): unknown[] => db.prepare('SELECT rowid AS rid, * FROM access_requests ORDER BY rowid').all().map((row) => ({ ...row }));

const temporaryTables = (db: Database): unknown[] => db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table'").all().map((row) => ({ ...row }));

const tableShape = (db: Database): unknown[] => db.prepare("SELECT cid, name, type, \"notnull\" AS required, dflt_value AS fallback, pk FROM pragma_table_info('access_requests') ORDER BY cid").all().map((row) => ({ ...row }));

const SESSION_INSERT =
  "INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at) VALUES (?, 's', ?, ?, 'x', 'node', '{}', '[\"once\"]', 'waiting', 't', 't2')";

let attempts = 0;
const accepts = (db: Database, action: string, kind: string): boolean => {
  attempts += 1;
  const id = `new-${attempts}`;
  addItem(db, id);
  try {
    db.prepare(SESSION_INSERT).run(id, action, kind);
    return true;
  } catch {
    return false;
  }
};

describe('access migration 2', () => {
  it('copies every request of every action, target kind and state unchanged, with its row id', () => {
    const db = versionOne();
    const count = fillAllCombinations(db);
    const before = allRows(db);
    expect(before.length, 'the fixture holds a request for each action and state').toBe(count);
    migrate(db, ACCESS_MODULE, accessMigrations);
    expect(allRows(db), 'each row keeps its values').toEqual(before);
    expect(db.prepare("SELECT version FROM schema_versions WHERE module = 'access'").get(), 'the module is at version 2').toEqual({ version: 2 });
  });

  it('lists in its checks the actions and the target kinds that the code names, in the same order', () => {
    const db = versionOne();
    migrate(db, ACCESS_MODULE, accessMigrations);
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'access_requests'").get() as { sql: string };
    const listed = (column: string): string[] => [...(new RegExp(`\\b${column} IN \\(([^)]*)\\)`).exec(sql)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1] ?? '');
    expect(listed('action'), 'the actions of the check').toEqual([...ACCESS_ACTIONS]);
    expect(listed('target_kind'), 'the target kinds of the check').toEqual([...ACCESS_TARGET_KINDS]);
  });

  it('gives the new table the columns of the old one', () => {
    const old = versionOne();
    const migrated = versionOne();
    migrate(migrated, ACCESS_MODULE, accessMigrations);
    expect(tableShape(migrated), 'names, types, required flags, defaults and the key').toEqual(tableShape(old));
  });

  it('takes the two new actions and the target kind session, and refuses an unknown action and an unknown kind', () => {
    const db = versionOne();
    expect(accepts(db, 'session.label', 'session'), 'version 1 has no session target').toBe(false);
    migrate(db, ACCESS_MODULE, accessMigrations);
    expect(accepts(db, 'session.label', 'session'), 'a label on a session').toBe(true);
    expect(accepts(db, 'message.reach', 'session'), 'a message to a session').toBe(true);
    expect(accepts(db, 'note.read', 'session'), 'the target kind is not tied to one action').toBe(true);
    expect(accepts(db, 'resource.define', 'resource'), 'the kind resource is accepted').toBe(true);
    expect(accepts(db, 'session.erase', 'session'), 'an unknown action').toBe(false);
    expect(accepts(db, 'session.label', 'device'), 'an unknown target kind').toBe(false);
  });

  it('removes a request with its inbox item, also a copied one', () => {
    const db = versionOne();
    fillAllCombinations(db);
    migrate(db, ACCESS_MODULE, accessMigrations);
    db.prepare("DELETE FROM inbox_items WHERE id = 'req-1'").run();
    expect(db.prepare("SELECT count(*) AS n FROM access_requests WHERE item_id = 'req-1'").get(), 'the copied request went with its item').toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM access_requests').get(), 'the others stay').toEqual({ n: 29 });
    addItem(db, 'later');
    db.prepare(SESSION_INSERT).run('later', 'session.label', 'session');
    db.prepare("DELETE FROM inbox_items WHERE id = 'later'").run();
    expect(db.prepare("SELECT count(*) AS n FROM access_requests WHERE item_id = 'later'").get(), 'a request made after the migration goes with its item').toEqual({ n: 0 });
  });

  it('keeps one foreign key, to the inbox item, and leaves no other table behind, not even a temporary one', () => {
    const db = versionOne();
    migrate(db, ACCESS_MODULE, accessMigrations);
    const keys = db.prepare("SELECT \"table\" AS parent, \"from\" AS child, \"to\" AS target, on_delete AS onDelete FROM pragma_foreign_key_list('access_requests')").all().map((row) => ({ ...row }));
    expect(keys, 'item_id refers to the inbox item and cascades').toEqual([{ parent: 'inbox_items', child: 'item_id', target: 'id', onDelete: 'CASCADE' }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'access%'").all().map((row) => ({ ...row })), 'only the request table').toEqual([{ name: 'access_requests' }]);
    expect(temporaryTables(db), 'the table of the foreign key check is dropped').toEqual([]);
  });

  it('has the index of the open requests on the new table', () => {
    const db = versionOne();
    migrate(db, ACCESS_MODULE, accessMigrations);
    const columns = (db.prepare("SELECT name FROM pragma_index_info('access_requests_open') ORDER BY seqno").all() as { name: string }[]).map((entry) => entry.name);
    expect(columns, 'session, action, target, path and state, in that order').toEqual(['session_id', 'action', 'target_id', 'target_path', 'state']);
    const owners = db.prepare("SELECT tbl_name AS owner FROM sqlite_master WHERE type = 'index' AND name = 'access_requests_open'").all().map((row) => ({ ...row }));
    expect(owners, 'one index of that name, on the request table').toEqual([{ owner: 'access_requests' }]);
  });

  it('migrates a table without a request', () => {
    const db = versionOne();
    migrate(db, ACCESS_MODULE, accessMigrations);
    expect(db.prepare('SELECT count(*) AS n FROM access_requests').get(), 'nothing to copy, nothing made up').toEqual({ n: 0 });
    expect(accepts(db, 'message.reach', 'session'), 'the new table takes a request').toBe(true);
  });

  it('does nothing when it runs a second time, and keeps the rows written after the first run', () => {
    const db = versionOne();
    fillAllCombinations(db);
    expect(migrate(db, ACCESS_MODULE, accessMigrations), 'the first run ends at version 2').toBe(2);
    expect(accepts(db, 'session.label', 'session'), 'a request of the new kind').toBe(true);
    const rows = allRows(db);
    expect(migrate(db, ACCESS_MODULE, accessMigrations), 'the second run changes nothing').toBe(2);
    expect(allRows(db), 'the rows are the same').toEqual(rows);
  });

  it('leaves foreign key enforcement as it found it', () => {
    const on = versionOne();
    migrate(on, ACCESS_MODULE, accessMigrations);
    expect(on.prepare('PRAGMA foreign_keys').get(), 'a connection that enforced keeps enforcing').toEqual({ foreign_keys: 1 });
    const off = versionOne({ foreignKeys: false });
    migrate(off, ACCESS_MODULE, accessMigrations);
    expect(off.prepare('PRAGMA foreign_keys').get(), 'a connection that did not enforce keeps not enforcing').toEqual({ foreign_keys: 0 });
  });

  it('fails and keeps version 1 with every row when a request has no inbox item and the connection does not enforce foreign keys', () => {
    const db = versionOne({ foreignKeys: false });
    fillAllCombinations(db);
    db.prepare("INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at) VALUES ('ghost', 's', 'note.read', 'note', 'x', 'node', '{}', '[\"once\"]', 'waiting', 't', 't2')").run();
    const before = allRows(db);
    expect(() => migrate(db, ACCESS_MODULE, accessMigrations), 'the foreign key check finds the request without an item').toThrow(/access_requests_foreign_key_check/);
    expect(db.prepare("SELECT version FROM schema_versions WHERE module = 'access'").get(), 'the module stays at version 1').toEqual({ version: 1 });
    expect(allRows(db), 'every row is there, unchanged').toEqual(before);
    expect(accepts(db, 'session.label', 'session'), 'the table is the old one').toBe(false);
    expect(temporaryTables(db), 'the rolled back migration leaves no temporary table').toEqual([]);
  });

  it('fails and keeps version 1 with every row when a request has no inbox item and the connection enforces foreign keys', () => {
    const db = versionOne({ foreignKeys: false });
    addItem(db, 'real');
    db.prepare("INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at) VALUES ('ghost', 's', 'note.read', 'note', 'x', 'node', '{}', '[\"once\"]', 'waiting', 't', 't2')").run();
    db.exec('PRAGMA foreign_keys = ON');
    expect(() => migrate(db, ACCESS_MODULE, accessMigrations), 'the copy is refused').toThrow();
    expect(db.prepare("SELECT version FROM schema_versions WHERE module = 'access'").get(), 'the module stays at version 1').toEqual({ version: 1 });
    expect(db.prepare('SELECT count(*) AS n FROM access_requests').get(), 'the old table keeps its row').toEqual({ n: 1 });
  });
});
