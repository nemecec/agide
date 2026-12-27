import { migrate, type Database } from '../store/index';

/** The latest successful launch, including a provider with no host transcript directory. */
export class TranscriptDirectories {
  constructor(private readonly db: Database) {
    migrate(db, 'transcript-directories', [{ version: 1, sql: 'CREATE TABLE session_transcript_directories (session_id TEXT PRIMARY KEY, directory TEXT)' }]);
  }

  record(sessionId: string, directory: string | undefined): void {
    this.db.prepare('INSERT INTO session_transcript_directories (session_id, directory) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET directory = excluded.directory').run(sessionId, directory ?? null);
  }

  directory(sessionId: string, fallback: () => string | undefined): string | undefined {
    const row = this.db.prepare('SELECT directory FROM session_transcript_directories WHERE session_id = ?').get(sessionId) as { directory: string | null } | undefined;
    return row === undefined ? fallback() : row.directory ?? undefined;
  }

  forget(sessionId: string): void {
    this.db.prepare('DELETE FROM session_transcript_directories WHERE session_id = ?').run(sessionId);
  }
}
