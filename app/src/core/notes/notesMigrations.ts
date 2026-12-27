import type { Migration } from '../store/index';

export const NOTES_MODULE = 'notes';

/**
 * The tables of notes (0044 section 4.2). They follow the `tree` and `inbox` modules: a note is the data behind a leaf and
 * goes with it, and a proposal refers to the inbox item of its access request. `notes_fts` is a plain FTS5 table keyed by
 * the implicit `rowid` of `notes` and written by the service, since the body of a file note is on disk and a trigger on
 * `notes.body` cannot index it; the delete trigger keeps it free of rows of removed notes. `note_recovery` holds the copy
 * of a note that an agent's allowed removal took (0046 decision 6): it refers to nothing, so it outlives the note and its
 * folder until it expires or is used; `note_recovery_folders` holds each folder above the notes of one removal once, with its
 * parent, and `restore` walks up through it when the stored folder is gone; the last copy of the removal takes the rows with it.
 * A copy without a `removal_id` carries its folders in `ancestor_ids`, nearest first; `observe` and `agent_writes` are the
 * note's settings, which the restored note takes again. A file note's `file_dev` and `file_ino` are the identity of
 * its file at the last save or locate, and `file_refusal` says why a refused file is refused.
 */
export const notesMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL UNIQUE REFERENCES tree_nodes(id) ON DELETE CASCADE,
        title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
        format TEXT NOT NULL CHECK (format IN ('markdown', 'text')),
        storage TEXT NOT NULL CHECK (storage IN ('inline', 'file')),
        body TEXT CHECK (body IS NULL OR length(body) <= 1000000),
        file_path TEXT,
        file_sha256 TEXT,
        file_size INTEGER,
        file_mtime_ms INTEGER,
        file_state TEXT CHECK (file_state IS NULL OR file_state IN ('ok', 'changed', 'missing', 'refused')),
        file_dev INTEGER,
        file_ino INTEGER,
        file_refusal TEXT CHECK (file_refusal IS NULL OR (file_state = 'refused' AND file_refusal IN ('protected', 'directory', 'pipe', 'device', 'not_regular', 'too_large', 'binary', 'not_utf8', 'hard_link', 'link', 'unreadable', 'unstable'))),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        observe TEXT NOT NULL CHECK (observe IN ('off', 'on-demand')),
        agent_writes TEXT NOT NULL DEFAULT 'review' CHECK (agent_writes IN ('apply', 'review', 'none')),
        suggest_file TEXT NOT NULL DEFAULT 'pending' CHECK (suggest_file IN ('pending', 'shown', 'dismissed')),
        created_by TEXT NOT NULL CHECK (created_by IN ('user', 'agent')),
        created_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((storage = 'inline') = (body IS NOT NULL)),
        CHECK ((storage = 'file') = (file_path IS NOT NULL AND file_sha256 IS NOT NULL AND file_size IS NOT NULL
                                     AND file_mtime_ms IS NOT NULL AND file_state IS NOT NULL)),
        CHECK ((created_by = 'agent') = (created_session_id IS NOT NULL))
      );
      CREATE TABLE note_revisions (
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        body TEXT NOT NULL CHECK (length(body) <= 1000000),
        author TEXT NOT NULL CHECK (author IN ('user', 'agent', 'disk')),
        session_id TEXT,
        proposal_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (note_id, revision),
        CHECK ((author = 'agent') = (session_id IS NOT NULL))
      );
      CREATE TABLE note_proposals (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('append', 'edit')),
        base_revision INTEGER NOT NULL CHECK (base_revision >= 1),
        text TEXT CHECK (text IS NULL OR length(text) BETWEEN 1 AND 20000),
        changes TEXT CHECK (changes IS NULL OR (json_valid(changes) AND json_array_length(changes) BETWEEN 1 AND 20)),
        session_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'rejected', 'withdrawn', 'stale')),
        applied_revision INTEGER,
        item_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        CHECK ((kind = 'append') = (text IS NOT NULL)),
        CHECK ((kind = 'edit') = (changes IS NOT NULL)),
        CHECK ((state = 'pending') = (decided_at IS NULL)),
        CHECK ((state = 'accepted') = (applied_revision IS NOT NULL))
      );
      CREATE INDEX note_proposals_open ON note_proposals (note_id, state);
      CREATE TABLE note_links (
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        target_kind TEXT NOT NULL CHECK (target_kind IN ('task', 'note', 'node', 'item', 'url')),
        target TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 2048),
        line INTEGER NOT NULL CHECK (line >= 1),
        task_line INTEGER NOT NULL DEFAULT 0 CHECK (task_line IN (0, 1)),
        PRIMARY KEY (note_id, ordinal)
      );
      CREATE INDEX note_links_by_target ON note_links (target_kind, target);
      CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2');
      CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN
        DELETE FROM notes_fts WHERE rowid = OLD.rowid;
      END;
      CREATE TABLE note_recovery (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        ancestor_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ancestor_ids) AND json_type(ancestor_ids) = 'array'),
        title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
        format TEXT NOT NULL CHECK (format IN ('markdown', 'text')),
        body TEXT NOT NULL CHECK (length(body) <= 1000000),
        observe TEXT NOT NULL CHECK (observe IN ('off', 'on-demand')),
        agent_writes TEXT NOT NULL CHECK (agent_writes IN ('apply', 'review', 'none')),
        created_by TEXT NOT NULL CHECK (created_by IN ('user', 'agent')),
        changed_at TEXT NOT NULL,
        removed_by_session_id TEXT NOT NULL,
        request_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
        removed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        CHECK (expires_at > removed_at)
      );
      CREATE INDEX note_recovery_by_request ON note_recovery (request_id);
      CREATE INDEX note_recovery_by_expiry ON note_recovery (expires_at);
    `,
  },
  { version: 2, sql: 'ALTER TABLE note_proposals ADD COLUMN write_sha256 TEXT;' },
  {
    version: 3,
    sql: `
      ALTER TABLE note_recovery ADD COLUMN removal_id TEXT;
      CREATE INDEX note_recovery_by_removal ON note_recovery (removal_id);
      CREATE TABLE note_recovery_folders (
        removal_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        parent_id TEXT,
        PRIMARY KEY (removal_id, folder_id)
      ) WITHOUT ROWID;
      CREATE TRIGGER note_recovery_folders_delete AFTER DELETE ON note_recovery
      WHEN OLD.removal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM note_recovery WHERE removal_id = OLD.removal_id) BEGIN
        DELETE FROM note_recovery_folders WHERE removal_id = OLD.removal_id;
      END;
    `,
  },
];
