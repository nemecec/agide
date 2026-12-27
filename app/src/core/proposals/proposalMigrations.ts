import type { Migration } from '../store/index';
export const PROPOSALS_MODULE = 'proposals';
export const proposalMigrations: readonly Migration[] = [{ version: 1, sql: `
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('cleanup', 'rule', 'suggestion')),
  origin TEXT NOT NULL CHECK (origin IN ('janitor', 'assistant')),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  preview TEXT NOT NULL CHECK (json_valid(preview)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'performed', 'skipped', 'failed', 'expired')),
  code TEXT CHECK (code IS NULL OR length(code) <= 40),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  item_id TEXT UNIQUE REFERENCES inbox_items(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  ended_at TEXT
);
` }];
