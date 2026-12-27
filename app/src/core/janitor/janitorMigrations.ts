import type { Migration } from '../store/index';
export const JANITOR_MODULE = 'janitor';
export const janitorMigrations: readonly Migration[] = [{ version: 1, sql: `
CREATE TABLE janitor_removals (
  path TEXT PRIMARY KEY
);
CREATE TABLE janitor_rules (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK (subject IN ('ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab')),
  folder_id TEXT REFERENCES tree_nodes(id) ON DELETE CASCADE,
  after_days INTEGER NOT NULL CHECK (after_days BETWEEN 1 AND 365),
  approval TEXT NOT NULL DEFAULT 'ask' CHECK (approval IN ('ask', 'always')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'assistant_proposal')),
  created_at TEXT NOT NULL,
  rank INTEGER NOT NULL UNIQUE
);
CREATE TABLE janitor_since (                 -- since when a state holds, as the janitor saw it (section 3.8)
  node_id TEXT NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('ended', 'empty')),
  since TEXT NOT NULL,
  PRIMARY KEY (node_id, state)
);
CREATE TABLE janitor_kept (                  -- nodes the user marked "Keep"; no rule matches them or a folder above them
  node_id TEXT PRIMARY KEY REFERENCES tree_nodes(id) ON DELETE CASCADE,
  kept_at TEXT NOT NULL
);
` }, { version: 2, sql: `
ALTER TABLE janitor_rules ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE TABLE janitor_runs (
 id TEXT PRIMARY KEY, rule_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK (json_valid(payload)), preview TEXT NOT NULL CHECK (json_valid(preview)),
 result TEXT NOT NULL CHECK (json_valid(result)),
 state TEXT NOT NULL CHECK (state IN ('running', 'ended', 'interrupted')),
 created_at TEXT NOT NULL, ended_at TEXT,
 status_delivered INTEGER NOT NULL DEFAULT 0 CHECK (status_delivered IN (0, 1)),
 report_delivered INTEGER NOT NULL DEFAULT 0 CHECK (report_delivered IN (0, 1))
);
CREATE INDEX janitor_runs_state ON janitor_runs(state);
CREATE INDEX janitor_runs_status ON janitor_runs(status_delivered);
CREATE INDEX janitor_runs_report ON janitor_runs(report_delivered);
CREATE INDEX janitor_runs_created ON janitor_runs(created_at);
` }];
