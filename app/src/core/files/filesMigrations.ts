import type { Migration } from '../store/Store';

export const FILES_MODULE = 'files';

/**
 * Module `files`, migration 1 (0047 section 5.9): the files the user saved in an agent's worktree, with the git blob ids
 * before and after. It is migrated after `swarm`, whose `swarms` table it refers to.
 */
export const filesMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE file_user_edits (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096),
  before_blob TEXT CHECK (before_blob IS NULL OR length(before_blob) = 40),
  after_blob TEXT NOT NULL CHECK (length(after_blob) = 40),
  mentioned_in TEXT,                                 -- the send-back decision that named it
  created_at TEXT NOT NULL
);
CREATE INDEX file_user_edits_by_agent ON file_user_edits (swarm_id, agent, created_at);
`,
  },
];
