import type { SessionId } from '../session/types';
import type { Database, Migration } from '../store/index';
import type { NodeId } from '../tree/types';

export const ASSISTANT_MODULE = 'assistant';

export const assistantMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE assistant_audit (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        session_id TEXT NOT NULL,
        command TEXT NOT NULL CHECK (length(command) BETWEEN 1 AND 64),
        summary TEXT NOT NULL CHECK (length(summary) <= 500),
        handover_summary TEXT NOT NULL CHECK (length(handover_summary) <= 500),
        outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed', 'pending')),
        code TEXT CHECK (code IS NULL OR length(code) <= 40),
        undo TEXT CHECK (undo IS NULL OR json_valid(undo)),
        undone_at TEXT
      );
      CREATE INDEX assistant_audit_by_time ON assistant_audit (at);
      CREATE TABLE assistant_sessions (
        session_id TEXT PRIMARY KEY,
        folder_id TEXT NOT NULL,
        leaf_id TEXT,
        started_at TEXT NOT NULL,
        retired_at TEXT
      );
      CREATE TABLE assistant_preferences (
        note_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        body TEXT NOT NULL CHECK (length(body) <= 1000000),
        trusted_at TEXT NOT NULL
      );
    `,
  },
];

/** A session the assistant module started. The row comes before the session, and the leaf once it exists. */
export interface AssistantSessionRow {
  readonly sessionId: SessionId;
  /** The Assistant folder at the start of the session. */
  readonly folderId: NodeId;
  readonly leafId?: NodeId;
  readonly startedAt: string;
  readonly retiredAt?: string;
}

interface SessionRow {
  session_id: string;
  folder_id: string;
  leaf_id: string | null;
  started_at: string;
  retired_at: string | null;
}

const toSessionRow = (row: SessionRow): AssistantSessionRow => ({
  sessionId: row.session_id,
  folderId: row.folder_id,
  ...(row.leaf_id === null ? {} : { leafId: row.leaf_id }),
  startedAt: row.started_at,
  ...(row.retired_at === null ? {} : { retiredAt: row.retired_at }),
});

/** The rows of `assistant_sessions`. No method removes one: they are the durable answer to "is this an assistant session". */
export class AssistantSessionRows {
  constructor(private readonly db: Database) {}

  /** Throws for a session that has a row. */
  insert(row: { readonly sessionId: SessionId; readonly folderId: NodeId; readonly startedAt: string }): void {
    this.db.prepare('INSERT INTO assistant_sessions (session_id, folder_id, started_at) VALUES (?, ?, ?)').run(row.sessionId, row.folderId, row.startedAt);
  }

  setLeaf(sessionId: SessionId, leafId: NodeId): void {
    this.db.prepare('UPDATE assistant_sessions SET leaf_id = ? WHERE session_id = ?').run(leafId, sessionId);
  }

  /** A row that is retired keeps its first time. */
  retire(sessionId: SessionId, at: string): void {
    this.db.prepare('UPDATE assistant_sessions SET retired_at = ? WHERE session_id = ? AND retired_at IS NULL').run(at, sessionId);
  }

  get(sessionId: SessionId): AssistantSessionRow | undefined {
    const row = this.db.prepare('SELECT * FROM assistant_sessions WHERE session_id = ?').get(sessionId) as SessionRow | undefined;
    return row && toSessionRow(row);
  }

  /** Oldest first. */
  list(): readonly AssistantSessionRow[] {
    const rows = this.db.prepare('SELECT * FROM assistant_sessions ORDER BY started_at, rowid').all() as unknown as SessionRow[];
    return rows.map(toSessionRow);
  }
}

/** The trusted text of the preferences note (section 3.6). */
export interface AssistantPreferencesRow {
  readonly noteId: string;
  readonly revision: number;
  readonly body: string;
  readonly trustedAt: string;
}

/** The rows of `assistant_preferences`. */
export class AssistantPreferencesRows {
  constructor(private readonly db: Database) {}

  get(noteId: string): AssistantPreferencesRow | undefined {
    const row = this.db.prepare('SELECT * FROM assistant_preferences WHERE note_id = ?').get(noteId) as
      | { note_id: string; revision: number; body: string; trusted_at: string }
      | undefined;
    return row && { noteId: row.note_id, revision: row.revision, body: row.body, trustedAt: row.trusted_at };
  }

  /** Inserts or replaces the row of the note. */
  put(row: AssistantPreferencesRow): void {
    this.db
      .prepare('INSERT OR REPLACE INTO assistant_preferences (note_id, revision, body, trusted_at) VALUES (?, ?, ?, ?)')
      .run(row.noteId, row.revision, row.body, row.trustedAt);
  }

  noteIds(): readonly string[] {
    return (this.db.prepare('SELECT note_id FROM assistant_preferences').all() as { note_id: string }[]).map(row => row.note_id);
  }

  delete(noteId: string): void {
    this.db.prepare('DELETE FROM assistant_preferences WHERE note_id = ?').run(noteId);
  }
}
