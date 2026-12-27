import type { Migration } from '../../store/Store';

export const REVIEW_MODULE = 'review';

/**
 * Migration 3 replaces the line comments with comment threads and their messages (0047 section 5.9): each comment becomes a
 * line thread with one message. The snapshot of a converted thread is marked legacy, and the manager takes the context again
 * from the stored hunk the first time it reads the thread. A comment on a superseded changeset was never sent from there, so
 * its thread starts outdated and no later send-back picks it up; a comment whose file row is missing is left out.
 *
 * Migration 2 adds the base jobs, the test runs with their failures, the baselines and `rerun_of` on a check
 * (0045 section 4.4). A row that outlives its swarm carries the swarm id without a foreign key, as the changesets do.
 *
 * Migration 1 is the schema of 0040 section 3.3 with the decision actions of 0041 (`start_check`,
 * `review_failed`, `undeliverable`), the policy warnings, the swarm's policy on its repository snapshot and the
 * prompt version on a reviewer run. The module is migrated after `swarm`, whose
 * `swarms` table the capture jobs and repository snapshots refer to.
 */
export const reviewMigrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE review_policies (
  hash TEXT PRIMARY KEY,                       -- of effective_json
  source TEXT NOT NULL CHECK (source IN ('base', 'default', 'invalid')),
  repo_path TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  project_json TEXT,                           -- the file as read; NULL when missing
  user_json TEXT,                              -- the user-level overlay as applied
  effective_json TEXT NOT NULL,
  errors TEXT,                                 -- the zod issues when invalid
  warnings TEXT NOT NULL DEFAULT '[]',         -- JSON: unknown reason ids in rungs
  created_at TEXT NOT NULL
);

CREATE TABLE review_repo_snapshots (           -- section 17, attacks on the host repository
  swarm_id TEXT PRIMARY KEY REFERENCES swarms(id) ON DELETE CASCADE,
  common_dir TEXT NOT NULL,
  config_hash TEXT NOT NULL,                   -- local and worktree config files
  hooks_hash TEXT NOT NULL,                    -- the hooks directory listing and contents
  info_attributes_hash TEXT NOT NULL,
  refs TEXT NOT NULL,                          -- JSON: refs/heads/* and refs/tags/* tips, the agents' own branches left out
  user_config_hash TEXT NOT NULL,              -- the profile's user-level Claude files the reviewer loads
  policy_hash TEXT NOT NULL REFERENCES review_policies(hash),   -- the policy read at swarm start (8.3)
  base_differs INTEGER NOT NULL DEFAULT 0 CHECK (base_differs IN (0, 1)),   -- policy.base_differs for every changeset
  created_at TEXT NOT NULL
);

CREATE TABLE review_capture_jobs (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('quiet-result', 'agent-ended', 'removal')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'no-change', 'failed')),
  changeset_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE review_changesets (
  id TEXT PRIMARY KEY,                         -- 'cs_' and 16 hex characters
  swarm_id TEXT NOT NULL,                      -- no foreign key: the rows outlive the swarm row until retention (3.1)
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),   -- send-backs before this capture
  trigger TEXT NOT NULL CHECK (trigger IN ('quiet-result', 'agent-ended', 'removal')),
  repo_path TEXT NOT NULL,
  common_dir TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,                   -- the agent's HEAD at capture
  checkpoint_commit TEXT NOT NULL,
  checkpoint_tree TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL REFERENCES review_policies(hash),
  patch_path TEXT NOT NULL,                    -- relative to the profile data directory
  file_count INTEGER NOT NULL CHECK (file_count >= 0),
  added INTEGER NOT NULL CHECK (added >= 0),
  removed INTEGER NOT NULL CHECK (removed >= 0),
  worker_tier TEXT NOT NULL CHECK (worker_tier IN ('strong', 'mid', 'small')),
  claim TEXT,                                  -- JSON, agent text: report_outcome or the result text
  telemetry TEXT NOT NULL,                     -- JSON: end state, turns, retries, denials, tool errors, spend
  state TEXT NOT NULL CHECK (state IN ('captured', 'checking', 'assessed', 'in_review', 'queued_for_budget',
                                       'awaiting_human', 'accepted', 'rejected', 'sent_back', 'superseded')),
  rung TEXT NOT NULL CHECK (rung IN ('A', 'B', 'C', 'D', 'E')),
  floor TEXT NOT NULL CHECK (floor IN ('A', 'B', 'C', 'D', 'E')),   -- highest min_rung of a hard reason, or lower after a confirmed demotion (7.4)
  supersedes TEXT REFERENCES review_changesets(id),
  merged_commit TEXT,                          -- set by swarm_merge
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (swarm_id, agent, seq),
  CHECK (rung >= floor),
  CHECK (merged_commit IS NULL OR state = 'accepted')
);
CREATE INDEX review_changesets_open ON review_changesets (state, updated_at);

CREATE TABLE review_files (
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('A', 'M', 'D', 'R', 'T')),
  old_path TEXT,
  new_path TEXT,
  old_mode TEXT,
  new_mode TEXT,
  old_blob TEXT,
  new_blob TEXT,
  similarity INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'binary', 'symlink', 'submodule', 'large')),
  added INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  odd_name INTEGER NOT NULL DEFAULT 0 CHECK (odd_name IN (0, 1)),
  file_hash TEXT NOT NULL,
  PRIMARY KEY (changeset_id, idx),
  CHECK (old_path IS NOT NULL OR new_path IS NOT NULL)
);

CREATE TABLE review_hunks (
  changeset_id TEXT NOT NULL,
  file_idx INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  old_start INTEGER NOT NULL, old_lines INTEGER NOT NULL,
  new_start INTEGER NOT NULL, new_lines INTEGER NOT NULL,
  section TEXT,                                -- the text after the second @@, agent text
  body TEXT NOT NULL,
  hunk_hash TEXT NOT NULL,
  PRIMARY KEY (changeset_id, file_idx, idx),
  FOREIGN KEY (changeset_id, file_idx) REFERENCES review_files(changeset_id, idx) ON DELETE CASCADE
);

CREATE TABLE review_reasons (
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,
  reason_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',            -- a path, a finding id or '' for the whole changeset
  source TEXT NOT NULL CHECK (source IN ('rule', 'check', 'telemetry', 'policy', 'claim', 'reviewer', 'agent', 'user', 'repo')),
  evidence TEXT NOT NULL,                      -- JSON, section 7
  min_rung TEXT NOT NULL CHECK (min_rung IN ('A', 'B', 'C', 'D', 'E')),
  hard INTEGER NOT NULL CHECK (hard IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (changeset_id, reason_id, subject)
);

CREATE TABLE review_checks (
  id TEXT PRIMARY KEY,
  changeset_id TEXT REFERENCES review_changesets(id) ON DELETE CASCADE,
  target TEXT NOT NULL CHECK (target IN ('checkpoint', 'base')),
  commit_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  command TEXT NOT NULL,                       -- JSON argv, app text from the policy
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'passed', 'failed', 'timed_out', 'not_run')),
  not_run_reason TEXT,
  exit_code INTEGER,
  signal TEXT,
  duration_ms INTEGER,
  output_path TEXT,
  output_tail TEXT CHECK (output_tail IS NULL OR length(output_tail) <= 8000),   -- untrusted
  truncated INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK ((outcome = 'running') = (ended_at IS NULL))
);
CREATE INDEX review_checks_base ON review_checks (target, commit_id, policy_hash);

CREATE TABLE review_runs (
  id TEXT PRIMARY KEY,
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 2),
  session_id TEXT UNIQUE,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  prompt_version TEXT,                         -- the prompt template's version id (10.3)
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'reported', 'failed', 'cancelled')),
  failure TEXT CHECK (failure IN ('no-report', 'timeout', 'spawn', 'error-result', 'budget', 'superseded', 'user', 'app-exit')),
  pid INTEGER,                                 -- for ending a process that outlived a crash
  reserved_usd REAL NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  reported_usd REAL NOT NULL DEFAULT 0 CHECK (reported_usd >= 0),
  rejected_calls INTEGER NOT NULL DEFAULT 0,
  queued_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  UNIQUE (changeset_id, attempt)
);

CREATE TABLE review_reports (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES review_runs(id) ON DELETE CASCADE,
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('accept', 'revise', 'escalate')),
  escalate_to TEXT CHECK (escalate_to IN ('C', 'D', 'E')),
  claim_check TEXT NOT NULL CHECK (claim_check IN ('confirmed', 'partly', 'contradicted', 'not_checkable')),
  summary TEXT NOT NULL CHECK (length(summary) <= 2000),   -- agent text
  dropped_findings INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL,
  CHECK ((verdict = 'escalate') = (escalate_to IS NOT NULL))
);

CREATE TABLE review_findings (
  report_id TEXT NOT NULL REFERENCES review_reports(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  file_idx INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('new', 'old')),
  line INTEGER NOT NULL CHECK (line >= 1),
  hunk_hash TEXT NOT NULL,
  on_changed_line INTEGER NOT NULL CHECK (on_changed_line IN (0, 1)),
  severity TEXT NOT NULL CHECK (severity IN ('blocker', 'major', 'minor', 'nit')),
  title TEXT NOT NULL,                         -- agent text
  body TEXT NOT NULL,                          -- agent text
  PRIMARY KEY (report_id, idx)
);

CREATE TABLE review_decisions (                -- append-only record of every state or rung change
  id TEXT PRIMARY KEY,
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK (actor IN ('app', 'reviewer', 'agent', 'user')),
  actor_session_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('start_check', 'assess', 'auto_accept', 'auto_send_back', 'start_review', 'queue_budget',
                                         'report', 'review_failed', 'accept', 'reject', 'send_back', 'reopen', 'escalate',
                                         'request_escalation', 'demote', 'supersede', 'undeliverable', 'no_new_capture', 'merge')),
  from_state TEXT NOT NULL, to_state TEXT NOT NULL,
  from_rung TEXT NOT NULL, to_rung TEXT NOT NULL,
  content_hash TEXT NOT NULL,                  -- what the decision was made on
  reason TEXT,                                 -- user or agent text; required for demote
  created_at TEXT NOT NULL
);
CREATE INDEX review_decisions_by_changeset ON review_decisions (changeset_id, created_at);

CREATE TABLE review_comments (
  id TEXT PRIMARY KEY,
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,
  file_idx INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('new', 'old')),
  line INTEGER NOT NULL CHECK (line >= 1),
  hunk_hash TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),   -- user text
  state TEXT NOT NULL CHECK (state IN ('draft', 'sent')),
  sent_in TEXT,                                -- the decision id of the send-back
  created_at TEXT NOT NULL,
  CHECK ((state = 'sent') = (sent_in IS NOT NULL))
);

CREATE TABLE review_seen (
  scope TEXT NOT NULL,                         -- '<swarm id>/<agent>': marks carry across that agent's changesets
  level TEXT NOT NULL CHECK (level IN ('summary', 'file', 'hunk')),
  subject_hash TEXT NOT NULL,
  changeset_id TEXT NOT NULL,                  -- where the mark was made
  how TEXT NOT NULL CHECK (how IN ('dwell', 'marked')),
  seen_at TEXT NOT NULL,
  PRIMARY KEY (scope, level, subject_hash)
);

CREATE TABLE review_spend (
  day TEXT PRIMARY KEY,                        -- local date of the profile, YYYY-MM-DD
  reserved_usd REAL NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  reported_usd REAL NOT NULL DEFAULT 0 CHECK (reported_usd >= 0)
);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE review_base_jobs (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL,                      -- no foreign key: the job and its baseline outlive the swarm row
  commit_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('swarm_start', 'capture', 'user')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'confirming', 'green', 'red', 'not_run', 'cancelled')),
  check_ids TEXT NOT NULL DEFAULT '[]',        -- JSON array of review_checks ids, in run order
  requested_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK ((state IN ('queued', 'running', 'confirming')) = (ended_at IS NULL))
);
CREATE INDEX review_base_jobs_pair ON review_base_jobs (commit_id, policy_hash, requested_at);
CREATE UNIQUE INDEX review_base_jobs_open ON review_base_jobs (commit_id, policy_hash) WHERE ended_at IS NULL;

CREATE TABLE review_base_job_swarms (          -- every swarm that requested the job, for release and alerts
  job_id TEXT NOT NULL REFERENCES review_base_jobs(id),
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  PRIMARY KEY (job_id, swarm_id)
);

CREATE TABLE review_test_runs (                -- one row per check run whose reports were looked for
  check_id TEXT PRIMARY KEY REFERENCES review_checks(id) ON DELETE CASCADE,
  source TEXT CHECK (source IS NULL OR source IN ('junit', 'libtest')),
  status TEXT NOT NULL CHECK (status IN ('parsed', 'partial', 'refused', 'missing', 'not_configured')),
  refusal TEXT CHECK (refusal IS NULL OR length(refusal) <= 300),   -- app text
  files INTEGER NOT NULL DEFAULT 0 CHECK (files >= 0),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  executed INTEGER NOT NULL DEFAULT 0 CHECK (executed >= 0),
  passed INTEGER NOT NULL DEFAULT 0 CHECK (passed >= 0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  list_path TEXT,                              -- JSON lines of every case, relative to the profile data directory
  sets TEXT CHECK (sets IS NULL OR json_valid(sets)),   -- the failure sets of a checkpoint run against the baseline; untrusted text
  CHECK (executed = passed + failed)
);

CREATE TABLE review_test_failures (            -- failed and errored cases; untrusted text
  check_id TEXT NOT NULL REFERENCES review_checks(id) ON DELETE CASCADE,
  test_key TEXT NOT NULL CHECK (length(test_key) = 64),
  suite TEXT NOT NULL CHECK (length(suite) <= 1024),
  name TEXT NOT NULL CHECK (length(name) <= 1024),
  status TEXT NOT NULL CHECK (status IN ('failed', 'error')),
  message TEXT CHECK (message IS NULL OR length(message) <= 2000),
  PRIMARY KEY (check_id, test_key)
);

CREATE TABLE review_baselines (
  job_id TEXT PRIMARY KEY REFERENCES review_base_jobs(id),
  commit_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('clean', 'flaky', 'red', 'no_tests', 'unparsed')),
  known TEXT NOT NULL DEFAULT '[]',            -- JSON array of test keys
  flaky TEXT NOT NULL DEFAULT '[]',
  executed INTEGER NOT NULL CHECK (executed >= 0),
  created_at TEXT NOT NULL
);
CREATE INDEX review_baselines_pair ON review_baselines (commit_id, policy_hash, created_at);

ALTER TABLE review_checks ADD COLUMN rerun_of TEXT REFERENCES review_checks(id) ON DELETE SET NULL;
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE review_threads (
  id TEXT PRIMARY KEY,                               -- 'th_' and 12 lower-case hex characters
  scope TEXT NOT NULL,                               -- '<swarm id>/<agent>'
  changeset_id TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,   -- where it was started
  anchored_in TEXT NOT NULL REFERENCES review_changesets(id) ON DELETE CASCADE,    -- the changeset the anchor is for
  level TEXT NOT NULL CHECK (level IN ('line', 'file', 'changeset')),
  file_path TEXT,                                    -- agent text; the new path, the old path for a removal
  file_idx INTEGER CHECK (file_idx IS NULL OR file_idx >= 0),
  side TEXT CHECK (side IN ('new', 'old')),
  start_line INTEGER CHECK (start_line IS NULL OR start_line >= 1),
  end_line INTEGER,
  hunk_hash TEXT,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot) AND length(snapshot) <= 20000),
  anchor_state TEXT NOT NULL DEFAULT 'current' CHECK (anchor_state IN ('current', 'moved', 'outdated')),
  state TEXT NOT NULL CHECK (state IN ('draft', 'open', 'resolved')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  CHECK ((level = 'changeset') = (file_path IS NULL) AND (level = 'changeset') = (file_idx IS NULL)),
  CHECK ((level = 'line') = (side IS NOT NULL AND start_line IS NOT NULL AND end_line IS NOT NULL)),
  CHECK (end_line IS NULL OR (end_line >= start_line AND end_line - start_line < 200)),
  CHECK (side IS NULL OR side = 'new' OR hunk_hash IS NOT NULL),
  CHECK ((state = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE INDEX review_threads_by_scope ON review_threads (scope, state);
CREATE INDEX review_threads_by_changeset ON review_threads (anchored_in);

CREATE TABLE review_thread_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES review_threads(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('user', 'agent')),
  session_id TEXT,                                   -- the agent's session
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),     -- user text, or agent text
  reply_state TEXT CHECK (reply_state IN ('done', 'not_done', 'question')),
  state TEXT NOT NULL CHECK (state IN ('draft', 'sent', 'received')),
  sent_in TEXT,                                      -- the decision id of the send-back
  created_at TEXT NOT NULL,
  CHECK ((author = 'agent') = (state = 'received')),
  CHECK ((author = 'agent') = (session_id IS NOT NULL AND reply_state IS NOT NULL)),
  CHECK (author = 'user' OR length(body) <= 1000),
  CHECK ((state = 'sent') = (sent_in IS NOT NULL))
);
CREATE INDEX review_thread_messages_by_thread ON review_thread_messages (thread_id, created_at);

INSERT INTO review_threads (id, scope, changeset_id, anchored_in, level, file_path, file_idx, side, start_line, end_line,
                            hunk_hash, snapshot, anchor_state, state, created_at, updated_at)
  SELECT 'th_' || substr(lower(hex(randomblob(6))), 1, 12), cs.swarm_id || '/' || cs.agent, c.changeset_id, c.changeset_id,
         'line', coalesce(f.new_path, f.old_path), c.file_idx, c.side, c.line, c.line, c.hunk_hash,
         json_object('version', 1, 'legacy', json('true'), 'commentId', c.id),
         CASE cs.state WHEN 'superseded' THEN 'outdated' ELSE 'current' END,
         CASE c.state WHEN 'sent' THEN 'open' ELSE 'draft' END, c.created_at, c.created_at
  FROM review_comments c
  JOIN review_changesets cs ON cs.id = c.changeset_id
  JOIN review_files f ON f.changeset_id = c.changeset_id AND f.idx = c.file_idx;
INSERT INTO review_thread_messages (id, thread_id, author, body, state, sent_in, created_at)
  SELECT 'tm_' || substr(lower(hex(randomblob(6))), 1, 12), t.id, 'user', c.body, c.state, c.sent_in, c.created_at
  FROM review_comments c JOIN review_threads t ON json_extract(t.snapshot, '$.commentId') = c.id;
DROP TABLE review_comments;
`,
  },
  { version: 4, sql: `CREATE TABLE review_outcomes (scope TEXT PRIMARY KEY, claim TEXT NOT NULL);
ALTER TABLE review_runs ADD COLUMN settled_at TEXT;
UPDATE review_runs SET settled_at = coalesce(ended_at, queued_at) WHERE state NOT IN ('queued', 'running');` },
  { version: 5, sql: `CREATE TRIGGER review_outcomes_remove_swarm AFTER DELETE ON swarms BEGIN
  DELETE FROM review_outcomes WHERE substr(scope, 1, length(OLD.id) + 1) = OLD.id || '/';
END;` },
];
