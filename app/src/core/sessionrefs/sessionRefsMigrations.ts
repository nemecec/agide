import type { Migration } from '../store/Store';

export const sessionRefsMigrations: readonly Migration[] = [{
  version: 1,
  sql: `
    CREATE TABLE session_refs (
      session_id TEXT NOT NULL,
      ref_kind TEXT NOT NULL CHECK (ref_kind IN ('jira','pr')),
      ref_key TEXT NOT NULL,
      relation TEXT NOT NULL CHECK (relation IN ('created','mentioned','review')),
      added_by TEXT NOT NULL CHECK (added_by IN ('user','pr_link','agent','scan')),
      in_user_message INTEGER NOT NULL DEFAULT 0,
      suppressed INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      PRIMARY KEY (session_id, ref_kind, ref_key, relation),
      CHECK (ref_kind = 'pr' OR relation <> 'review')
    );
    CREATE INDEX session_refs_key ON session_refs (ref_kind, ref_key);
    CREATE TABLE session_ref_scan (
      session_id TEXT PRIMARY KEY, path TEXT NOT NULL, offset INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
      fingerprint TEXT, identity TEXT
    );
    CREATE TABLE session_ref_evidence (
      session_id TEXT PRIMARY KEY,
      evidence TEXT NOT NULL
    );
  `,
}];
