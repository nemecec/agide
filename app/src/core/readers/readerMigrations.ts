import type { Migration } from '../store/index';
export const READERS_MODULE = 'readers';
export const readerMigrations: readonly Migration[] = [{ version: 1, sql: `
CREATE TABLE reader_runs (
  id TEXT PRIMARY KEY,
  question TEXT NOT NULL CHECK (question IN ('triage', 'locate', 'session_state', 'page_refs')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('pull-request', 'jira', 'tab', 'session', 'nodes')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) <= 200),
  read_ref TEXT CHECK (read_ref IS NULL OR length(read_ref) <= 200),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 40),
  cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX reader_runs_by_time ON reader_runs (created_at);
` }];
