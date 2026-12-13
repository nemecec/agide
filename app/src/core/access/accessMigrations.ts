import type { Migration } from '../store/index';

export const ACCESS_MODULE = 'access';

/**
 * The access request table of 0043 section 4.10. It follows the `inbox` module's tables: a request is the
 * inbox item that announces it and goes with it. The state and the decision columns hold the invariants the
 * broker keeps: a pending request has no decision time, an allowed one has a scope, a reason and a message
 * belong to a denial. `target_path` is the lexical path of a mount request and empty for a note request and for the root
 * of a mount; the target id stays the mount id.
 *
 * Version 2 adds the actions `session.label` and `message.reach` and the target kind `session`. SQLite cannot alter a check,
 * so it follows the rebuild of the SQLite documentation: a new table, the copy of every row with its row id, the drop of the old
 * table, the rename and the index of the open requests. No other table refers to `access_requests`, so the rename rewrites no reference. The
 * migration runs inside the transaction of `migrate`, where `PRAGMA foreign_keys` has no effect and is left as the connection
 * sets it. Its last statements fail it, and so roll it back, when a foreign key check of the new table finds a row.
 */
export const accessMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE access_requests (
        item_id TEXT PRIMARY KEY REFERENCES inbox_items(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('note.read', 'note.change', 'note.remove', 'mount.read', 'mount.write', 'resource.define')),
        target_kind TEXT NOT NULL CHECK (target_kind IN ('note', 'mount', 'resource')),
        target_id TEXT NOT NULL,
        target_path TEXT NOT NULL DEFAULT '',
        target_node_id TEXT NOT NULL,
        input TEXT NOT NULL CHECK (json_valid(input)),
        offered TEXT NOT NULL CHECK (json_valid(offered)),
        call_state TEXT NOT NULL CHECK (call_state IN ('waiting', 'returned', 'closed')),
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'allowed', 'denied', 'expired', 'withdrawn')),
        scope TEXT CHECK (scope IS NULL OR scope IN ('once', 'session', 'always')),
        reason TEXT CHECK (reason IS NULL OR reason IN ('user', 'stale', 'conflict', 'scope', 'failed')),
        message TEXT CHECK (message IS NULL OR length(message) <= 500),
        performed INTEGER NOT NULL DEFAULT 0 CHECK (performed IN (0, 1)),
        delivery TEXT NOT NULL DEFAULT 'none' CHECK (delivery IN ('none', 'in_call', 'notice', 'stdin', 'context', 'read', 'failed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        CHECK ((state = 'pending') = (decided_at IS NULL)),
        CHECK ((state = 'allowed') = (scope IS NOT NULL)),
        CHECK (state = 'denied' OR reason IS NULL),
        CHECK (state = 'denied' OR message IS NULL)
      );
      CREATE INDEX access_requests_open ON access_requests (session_id, action, target_id, target_path, state);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE access_requests_rebuilt (
        item_id TEXT PRIMARY KEY REFERENCES inbox_items(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('note.read', 'note.change', 'note.remove', 'mount.read', 'mount.write', 'resource.define', 'session.label', 'message.reach')),
        target_kind TEXT NOT NULL CHECK (target_kind IN ('note', 'mount', 'resource', 'session')),
        target_id TEXT NOT NULL,
        target_path TEXT NOT NULL DEFAULT '',
        target_node_id TEXT NOT NULL,
        input TEXT NOT NULL CHECK (json_valid(input)),
        offered TEXT NOT NULL CHECK (json_valid(offered)),
        call_state TEXT NOT NULL CHECK (call_state IN ('waiting', 'returned', 'closed')),
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'allowed', 'denied', 'expired', 'withdrawn')),
        scope TEXT CHECK (scope IS NULL OR scope IN ('once', 'session', 'always')),
        reason TEXT CHECK (reason IS NULL OR reason IN ('user', 'stale', 'conflict', 'scope', 'failed')),
        message TEXT CHECK (message IS NULL OR length(message) <= 500),
        performed INTEGER NOT NULL DEFAULT 0 CHECK (performed IN (0, 1)),
        delivery TEXT NOT NULL DEFAULT 'none' CHECK (delivery IN ('none', 'in_call', 'notice', 'stdin', 'context', 'read', 'failed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        CHECK ((state = 'pending') = (decided_at IS NULL)),
        CHECK ((state = 'allowed') = (scope IS NOT NULL)),
        CHECK (state = 'denied' OR reason IS NULL),
        CHECK (state = 'denied' OR message IS NULL)
      );
      INSERT INTO access_requests_rebuilt (rowid, item_id, session_id, action, target_kind, target_id, target_path, target_node_id, input, offered,
          call_state, state, scope, reason, message, performed, delivery, created_at, expires_at, decided_at)
        SELECT rowid, item_id, session_id, action, target_kind, target_id, target_path, target_node_id, input, offered,
          call_state, state, scope, reason, message, performed, delivery, created_at, expires_at, decided_at
        FROM access_requests;
      DROP TABLE access_requests;
      ALTER TABLE access_requests_rebuilt RENAME TO access_requests;
      CREATE INDEX access_requests_open ON access_requests (session_id, action, target_id, target_path, state);
      CREATE TEMP TABLE access_requests_check (clean INTEGER CONSTRAINT access_requests_foreign_key_check CHECK (clean = 1));
      INSERT INTO access_requests_check SELECT NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check('access_requests'));
      DROP TABLE access_requests_check;
    `,
  },
];
