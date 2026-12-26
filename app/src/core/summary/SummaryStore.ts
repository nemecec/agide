import type { Database } from '../store/index';
import { SUMMARY_STALE_TRANSCRIPT_BYTES, SUMMARY_STALE_TURNS, type SessionSummaryView } from './types';

interface SummaryRow {
  session_id: string;
  summary: string;
  generated_at: string;
  model: string | null;
  turns_at: number | null;
  transcript_bytes_at: number | null;
}

interface ActivityRow {
  turns: number;
  transcript_bytes: number | null;
}

export interface SummaryCounters {
  readonly turns: number;
  readonly transcriptBytes: number | null;
}

/**
 * A summary is stale after at least `SUMMARY_STALE_TURNS` turns since it was made, or `SUMMARY_STALE_TRANSCRIPT_BYTES`
 * of transcript. A counter that was not recorded (a summary written before the counters existed, a session without a
 * recorded size) never makes a summary stale on its own.
 */
export function isStale(at: { readonly turns: number | null; readonly bytes: number | null }, now: SummaryCounters): boolean {
  const turns = at.turns !== null && now.turns - at.turns >= SUMMARY_STALE_TURNS;
  const bytes = at.bytes !== null && now.transcriptBytes !== null && now.transcriptBytes - at.bytes >= SUMMARY_STALE_TRANSCRIPT_BYTES;
  return turns || bytes;
}

/**
 * The summaries and the counters of sessions, in the `session_summaries` and `session_activity` tables of the inbox
 * module's store (0043 sections 4.6 and 4.7). The inbox card does not read them.
 */
export class SummaryStore {
  constructor(private readonly db: Database) {}

  get(sessionId: string): SessionSummaryView | null {
    const row = this.db.prepare('SELECT session_id, summary, generated_at, model, turns_at, transcript_bytes_at FROM session_summaries WHERE session_id = ?').get(sessionId) as SummaryRow | undefined;
    if (row === undefined) return null;
    return {
      sessionId: row.session_id,
      summary: row.summary,
      model: row.model ?? 'unknown',
      generatedAt: row.generated_at,
      stale: isStale({ turns: row.turns_at, bytes: row.transcript_bytes_at }, this.counters(sessionId)),
    };
  }

  /** The turns the session completed and the size its transcript had at the latest of them. */
  counters(sessionId: string): SummaryCounters {
    const row = this.db.prepare('SELECT turns, transcript_bytes FROM session_activity WHERE session_id = ?').get(sessionId) as ActivityRow | undefined;
    return { turns: row?.turns ?? 0, transcriptBytes: row?.transcript_bytes ?? null };
  }

  /** Counts one finished turn; `bytes` is the size of the transcript then, or undefined when it is not known. */
  recordTurn(sessionId: string, at: string, bytes: number | undefined): void {
    this.db
      .prepare(
        `INSERT INTO session_activity (session_id, turns, transcript_bytes, updated_at) VALUES (?, 1, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET turns = turns + 1, transcript_bytes = COALESCE(excluded.transcript_bytes, transcript_bytes), updated_at = excluded.updated_at`,
      )
      .run(sessionId, bytes ?? null, at);
  }

  /** Stores a summary with the counters of the moment its transcript was read, so what the session did during the run counts towards staleness. */
  save(sessionId: string, summary: string, model: string, generatedAt: string, at: { readonly turns: number; readonly transcriptBytes: number }): SessionSummaryView {
    this.db
      .prepare(
        `INSERT INTO session_summaries (session_id, summary, generated_at, model, turns_at, transcript_bytes_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET summary = excluded.summary, generated_at = excluded.generated_at, model = excluded.model,
           turns_at = excluded.turns_at, transcript_bytes_at = excluded.transcript_bytes_at`,
      )
      .run(sessionId, summary, generatedAt, model, at.turns, at.transcriptBytes);
    return { sessionId, summary, model, generatedAt, stale: isStale({ turns: at.turns, bytes: at.transcriptBytes }, this.counters(sessionId)) };
  }

  /** Forgets the summary and the counters of a session that no longer exists. */
  forget(sessionId: string): void {
    this.db.prepare('DELETE FROM session_summaries WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM session_activity WHERE session_id = ?').run(sessionId);
  }
}
