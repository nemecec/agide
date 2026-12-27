import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { capLine } from '../window/plainLine';
import type { AuditSummary } from './auditText';
import type { AuditEntry, AuditUndo } from './types';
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
  { version: 2, sql: 'ALTER TABLE assistant_audit ADD COLUMN undo_claimed_at TEXT;' },
  { version: 3, sql: `CREATE TABLE assistant_spend (
    day TEXT NOT NULL, session_id TEXT NOT NULL,
    cost_usd REAL DEFAULT 0 CHECK (cost_usd >= 0),
    wakes INTEGER NOT NULL DEFAULT 0 CHECK (wakes >= 0),
    last_wake_at TEXT, PRIMARY KEY (day, session_id)
  );` },
  { version: 4, sql: `CREATE TABLE assistant_preferences_recovery (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), old_note_id TEXT, note_id TEXT NOT NULL, folder_id TEXT NOT NULL);` },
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

  replaceForRecovery(oldNoteId: string | undefined, row: AssistantPreferencesRow, folderId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (oldNoteId !== undefined) this.delete(oldNoteId);
      this.put(row);
      this.db.prepare('INSERT OR REPLACE INTO assistant_preferences_recovery (singleton, old_note_id, note_id, folder_id) VALUES (1, ?, ?, ?)').run(oldNoteId ?? null, row.noteId, folderId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  pendingRecovery(): { readonly oldNoteId?: string; readonly noteId: string; readonly folderId: string } | undefined {
    const row = this.db.prepare('SELECT * FROM assistant_preferences_recovery WHERE singleton = 1').get() as { old_note_id: string | null; note_id: string; folder_id: string } | undefined;
    return row && { ...(row.old_note_id === null ? {} : { oldNoteId: row.old_note_id }), noteId: row.note_id, folderId: row.folder_id };
  }
  finishRecovery(noteId: string): void {
    this.db.prepare('DELETE FROM assistant_preferences_recovery WHERE singleton = 1 AND note_id = ?').run(noteId);
  }

  delete(noteId: string): void {
    this.db.prepare('DELETE FROM assistant_preferences WHERE note_id = ?').run(noteId);
  }
}

export interface AuditStart {
  readonly sessionId: SessionId;
  readonly command: string;
  readonly summary: AuditSummary;
  readonly undo?: AuditUndo;
}
export interface AuditHandoverRow {
  readonly at: string;
  readonly command: string;
  readonly summary: string;
  readonly outcome: AuditEntry['outcome'];
  readonly code?: string;
}
export interface AuditStoreOptions {
  readonly now?: () => Date;
  readonly written?: (auditId: string) => void;
  readonly log?: (message: string, error?: unknown) => void;
}
const nodeState = z.object({ parentId: z.string().nullable(), index: z.number().int().nonnegative(), title: z.string(), titleSource: z.enum(['user', 'app', 'assistant', 'agent', 'external', 'unknown']) });
const undoSchema = z.union([
  z.object({ op: z.enum(['move', 'rename']), nodeId: z.string(), before: nodeState, after: nodeState }),
  z.object({ op: z.literal('create_folder'), nodeId: z.string().optional(), after: nodeState }),
]);
interface AuditRow {
  id: string; at: string; session_id: string; command: string; summary: string; handover_summary: string;
  outcome: AuditEntry['outcome']; code: string | null; undo: string | null; undone_at: string | null; undo_claimed_at: string | null;
}
function entry(row: AuditRow): AuditEntry {
  let undo: AuditUndo | undefined;
  try { const parsed = undoSchema.safeParse(JSON.parse(row.undo ?? 'null')); if (parsed.success) {
    const data = parsed.data;
    undo = data.op === 'create_folder' ? { op: data.op, after: data.after, ...(data.nodeId === undefined ? {} : { nodeId: data.nodeId }) } : data;
  } } catch { /* Invalid stored undo data offers no undo. */ }
  return { auditId: row.id, at: row.at, sessionId: row.session_id, command: row.command, summary: row.summary, outcome: row.outcome,
    ...(row.code === null ? {} : { code: row.code }), ...(undo ? { undo } : {}),
    ...(row.undone_at === null ? {} : { undoneAt: row.undone_at }), ...(row.undo_claimed_at === null ? {} : { undoClaimedAt: row.undo_claimed_at }) };
}
function bounded(text: string, limit: number): string {
  let result = capLine(text, limit);
  while (result.length > limit) result = capLine(result, [...result].length - 1);
  return result;
}
export class SqliteAuditStore {
  constructor(private readonly db: Database, private readonly options: AuditStoreOptions = {}) {}
  private at(): string { return (this.options.now?.() ?? new Date()).toISOString(); }
  private written(id: string): void {
    try { this.options.written?.(id); } catch (error) { this.options.log?.('Could not announce assistant activity', error); }
  }
  begin(row: AuditStart): string {
    const id = `aud_${randomUUID()}`;
    this.db.prepare("INSERT INTO assistant_audit (id, at, session_id, command, summary, handover_summary, outcome, undo) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
      .run(id, this.at(), row.sessionId, row.command, bounded(row.summary.activity, 500), bounded(row.summary.handover, 500), row.undo ? JSON.stringify(row.undo) : null);
    this.written(id);
    return id;
  }
  finish(auditId: string, outcome: Exclude<AuditEntry['outcome'], 'pending'>, code?: string, undo?: AuditUndo): void {
    try {
      const result = undo === undefined
        ? this.db.prepare("UPDATE assistant_audit SET outcome = ?, code = ? WHERE id = ? AND outcome = 'pending'").run(outcome, code === undefined ? null : bounded(code, 40), auditId)
        : this.db.prepare("UPDATE assistant_audit SET outcome = ?, code = ?, undo = ? WHERE id = ? AND outcome = 'pending'").run(outcome, code === undefined ? null : bounded(code, 40), JSON.stringify(undo), auditId);
      if (result.changes) this.written(auditId);
    } catch (error) { this.options.log?.('Could not finish assistant activity', error); }
  }
  interrupt(): void {
    const rows = this.db.prepare("UPDATE assistant_audit SET outcome = 'failed', code = 'interrupted' WHERE outcome = 'pending' RETURNING id").all() as { id: string }[];
    for (const row of rows) this.written(row.id);
  }
  get(auditId: string): AuditEntry | undefined {
    const row = this.db.prepare('SELECT * FROM assistant_audit WHERE id = ?').get(auditId) as AuditRow | undefined;
    return row && entry(row);
  }
  list(input: { readonly before?: string | undefined; readonly limit: number }): readonly AuditEntry[] {
    const rows = input.before === undefined
      ? this.db.prepare('SELECT * FROM assistant_audit ORDER BY rowid DESC LIMIT ?').all(input.limit)
      : this.db.prepare('SELECT * FROM assistant_audit WHERE rowid < (SELECT rowid FROM assistant_audit WHERE id = ?) ORDER BY rowid DESC LIMIT ?').all(input.before, input.limit);
    return (rows as unknown as AuditRow[]).map(entry);
  }
  handoverRows(limit = 20): readonly AuditHandoverRow[] {
    const rows = this.db.prepare('SELECT * FROM assistant_audit ORDER BY rowid DESC LIMIT ?').all(limit) as unknown as AuditRow[];
    return rows.map(row => ({ at: row.at, command: row.command, summary: row.handover_summary, outcome: row.outcome, ...(row.code === null ? {} : { code: row.code }) }));
  }
  claimUndo(auditId: string): boolean {
    const result = this.db.prepare('UPDATE assistant_audit SET undo_claimed_at = ? WHERE id = ? AND undo_claimed_at IS NULL AND undone_at IS NULL').run(this.at(), auditId);
    if (result.changes) this.written(auditId);
    return result.changes > 0;
  }
  releaseUndo(auditId: string): void {
    if (this.db.prepare('UPDATE assistant_audit SET undo_claimed_at = NULL WHERE id = ? AND undone_at IS NULL').run(auditId).changes) this.written(auditId);
  }
  markUndone(auditId: string): void {
    if (this.db.prepare('UPDATE assistant_audit SET undone_at = ? WHERE id = ? AND undo_claimed_at IS NOT NULL AND undone_at IS NULL').run(this.at(), auditId).changes) this.written(auditId);
  }
  purgeDone(olderThan: string): number {
    const rows = this.db.prepare("DELETE FROM assistant_audit WHERE at < ? AND outcome != 'pending' RETURNING id").all(olderThan) as { id: string }[];
    for (const row of rows) this.written(row.id);
    return rows.length;
  }
}

/** The local day estimate and durable wake reservations. */
export class AssistantSpend {
  constructor(private readonly db: Database) {}
  today(day: string): { readonly costUsd: number; readonly incomplete: boolean; readonly wakes: number } {
    const row = this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(cost_usd IS NULL), 0) AS unknown, COALESCE(SUM(wakes), 0) AS wakes FROM assistant_spend WHERE day = ?').get(day) as { cost: number; unknown: number; wakes: number };
    return { costUsd: row.cost, incomplete: row.unknown > 0, wakes: row.wakes };
  }
  lastWake(): string | undefined {
    return (this.db.prepare('SELECT MAX(last_wake_at) AS at FROM assistant_spend').get() as { at: string | null }).at ?? undefined;
  }
  book(day: string, sessionId: SessionId, totalUsd: number | undefined): void {
    const other = this.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM assistant_spend WHERE session_id = ? AND day <> ?').get(sessionId, day) as { cost: number };
    this.db.prepare('INSERT INTO assistant_spend (day, session_id, cost_usd) VALUES (?, ?, ?) ON CONFLICT (day, session_id) DO UPDATE SET cost_usd = excluded.cost_usd').run(day, sessionId, totalUsd === undefined ? null : Math.max(0, totalUsd - other.cost));
  }
  woke(day: string, sessionId: SessionId, at: string): void {
    this.db.prepare('INSERT INTO assistant_spend (day, session_id, wakes, last_wake_at) VALUES (?, ?, 1, ?) ON CONFLICT (day, session_id) DO UPDATE SET wakes = wakes + 1, last_wake_at = excluded.last_wake_at').run(day, sessionId, at);
  }
  takeBack(day: string, sessionId: SessionId, lastWakeAt: string | null): void {
    this.db.prepare('UPDATE assistant_spend SET wakes = wakes - 1, last_wake_at = ? WHERE day = ? AND session_id = ?').run(lastWakeAt, day, sessionId);
  }
}
