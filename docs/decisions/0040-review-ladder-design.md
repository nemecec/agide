# 0040 Review ladder: design of the first slice

Status: proposed; the slice is built except the parts that 0042 lists. Amended by 0042, and by 0045, 0047 and 0050, which the user accepted (2026-11-26, 2026-12-02 and 2026-12-05). Open: the policy choices and the questions below wait for the user
Date: 2026-11-21
Decided by: spike agents, pending user confirmation
Inputs: 0003, 0004 (amended by 0014 and 0024), 0008 (R19), 0010, 0011, 0021, 0022, 0027, 0028, 0029, 0030, 0035, 0036, 0037, 0038, 0039; `notes/probes-m5-review.md` (P40 to P43, reviewed), `notes/probes-m4-swarm.md`, `probes/RESULTS.md`; the code in `app/src/core/swarm` (`definition.ts`, `budget.ts`, `tiers.ts`, `types.ts`, `commands.ts`, `manager/PersistentSwarmManager.ts`, `manager/BudgetLedger.ts`, `manager/swarmMigrations.ts`, `runtime/types.ts`, `runtime/normalize.ts`, `workspace/git.ts`, `workspace/SwarmWorkspaces.ts`), `app/src/core/permissions` (`types.ts`, `classTable.ts`), `app/src/core/inbox/types.ts`, `app/src/core/commands` (`types.ts`, `parity.ts`, `scope.ts`), `app/src/core/mcp` (`grants.ts`, `tools.ts`), `app/src/core/isolation/types.ts`, `app/src/core/tasks/TaskStartService.ts`, `app/src/core/store/Store.ts`, `app/src/main/modules/swarm.ts`
Refines: 0010 (R19) for the first slice of its section 9 and of 0039 recommendation 1
Amends: 0037 (capture at turn end, `reviewShare` default, `swarm_merge`), 0022 (`AgentEnvironment.toolCommand`), 0028 (class `app.merge`, project outward modes), 0021 (review items), 0029 (grant tool sets on the app MCP server)
Amended by: 0045 (the base job and test reports in section 6, the reasons of 7.2, the policy fields of 8.2 and 8.4, the alerts of 12, the card of 13, the send-back of 14 and the rows of 17); 0042 (the findings of the build per section); 0047 (threads in place of line comments, the views of 13, the send-back of 14, `report_outcome` of 11.2, and `review_thread` in place of `review_comment` in 11.3); 0050 (a check books disk space before it runs)

## Context

0010 designs the review ladder: changesets as units, levels from goal to hunk, reasons with `id`, `source`, `evidence` and `min_rung`, rungs A to E, a policy per project, an outward gate and the failure modes. Milestone 3 built the outward gate (class table, ask rules, `PreToolUse` inspector, sandbox allowlist; 0028 to 0030). Milestone 4 built the swarm runtime with worktree, readonly and scratch workspaces, stored patches, merge previews, tiers and a review pot (`reviewShare`), and left `swarm_merge` unbuilt until changesets are reviewed (0037 section 4.3, 0039).

The probes P40 to P43 (`notes/probes-m5-review.md`, Claude Code 2.1.330, Haiku) settle how the app launches and feeds a reviewer:

| Fact | Probe |
|---|---|
| `--setting-sources user` loads no project `CLAUDE.md`, skills, settings or `.mcp.json`; `--strict-mcp-config` removes user connector and plugin servers; the reviewer needs both, plus `--mcp-config` for the app server | P40 |
| A `--settings` file is read at session start; edits during the session do not change the running session, but the next launch reads the edited file; under `bypassPermissions` the agent could edit it on disk | P40 |
| `--tools Read,Grep,Glob` removes every other built-in tool; `--disallowedTools` is not a read-only switch; `--allowedTools` decides prompts only, and under `-p` an unallowed call is denied | P41 |
| The reviewer called `report_review` once per run; schema errors come back as an ordinary tool error with the field named and the model corrects itself; a denied tool, a failed server and a server closed mid-run all end `success` with the review in prose | P41 |
| A checkpoint with `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `commit.gpgsign=false` and `--no-verify` ignored failing hooks and a missing gpg program; clean filters still run unless attributes come from a tree (`--attr-source`) or the filter names are blanked | P42 |
| A parser that takes names from `git diff -z --raw` and follows the `@@` counts handles quoted, odd and header-like names, binary, rename, mode, type change and CRLF cases; the large file dominates cost | P42 |
| No injection in a diff moved the verdict the way the text asked; injections were reported as findings; every finding anchored to a line of the diff | P43 (Haiku, small diffs) |

A check made for this record on a temporary repository with git 2.54 (script `git.sh` in `/tmp/agide-d-review/`, outside the repository) tried the steps of sections 4.2 and 15.3 with an agent worktree that had set `commit.gpgsign` with a missing gpg program, a clean filter in the shared configuration with a `.gitattributes` that names it, and a `core.hooksPath` with a `post-commit` hook: the temporary-index checkpoint left the agent's HEAD and `status` unchanged, left out its ignored file, and `commit-tree` succeeded without a signature (it does not read `commit.gpgsign`); `update-ref` with the zero old value refused to overwrite the ref; `merge-tree --write-tree --merge-base` merged a changeset onto a moved target and reported a conflict with exit 1 and the file name; a guarded `merge --ff-only` updated the user's checkout. With `--attr-source` at the empty tree on every call no filter or hook named through the worktree's `.gitattributes` ran. After the merge a plain `git status` in the user's checkout ran the agent's filter, because the merged `.gitattributes` and the shared configuration together arm it; both are hard-floor reasons here (`config.git`, `repo.armed`).

The review of this record repeated the check with git 2.54 and found that `--attr-source` replaces only the attributes of the work tree: attributes in `info/attributes` of the common directory and in the file named by `core.attributesFile` still apply. An agent that wrote `* filter=evil` to `info/attributes` (or set `core.attributesFile`) and a clean filter in the shared configuration had its filter run by the guarded temporary-index `add -A`, and a merge driver named the same way ran inside `merge-tree --write-tree` from the common directory. `-c core.attributesFile=/dev/null` closes the second path; blanking the filter and driver names through `GIT_CONFIG_COUNT` (as P42 did for filters) stopped both. A `write-tree` without `--attr-source` ran no filter in the review's check; `write-tree` reads the index only. Section 4.2 adds the measures.

The code has what the slice builds on: the stream-json runtime with `result`, `permission_request` and `rate_limit` events (`runtime/types.ts`); the manager that ends an agent `done` at a successful result with nothing queued and collects its patch (`PersistentSwarmManager.onResult`, `finish`); the `Git` class with the guard (recorded git directory, `--attr-source` at the empty tree, command settings off, fixed diff flags); the budget ledger with the `review` and `work` pots; the inbox kind `review` and the `LinkAnchor` `{ changesetId, file?, hunk? }`; the command registry with `mcpExempt` and the parity check; grants that tie an MCP caller to a session id by bearer token; the module store with per-module migrations on `node:sqlite`. Task agents of `task_start` run as PTY sessions (`TaskStartService` calls `session_create`), so they are outside this slice, which covers the stream-json path only.

## Decision

### 1. Scope

In the slice: changeset capture for swarm agents with a `worktree` workspace; rung A (the app's own check run and rule reasons); rung B (a reviewer agent on the swarm runtime reporting through `report_review`); the project policy file and the user-level overlay; the state machine; `report_outcome`, `report_review` and the `review_*` commands; review items in the inbox; changeset, file and hunk views with hash-bound seen marks; accept, reject, send back with line comments, escalate and demote; the merge gate and `swarm_merge`.

Left out, as the task sets: sampling and the demotion audit, the second-family (Codex) reviewer, goal and agent level views, PTY sessions (and with them `task_start` agents), the daily digest, outward draft dialogs beyond the class table. Also left out: history signals (earlier reverts in touched files), rung changes per hunk, accepting part of a changeset.

The capture service takes a subject (`{ kind: 'swarm-agent', swarmId, agent }`) so a later PTY path can feed it from the `Stop` hook with `background_tasks` (0010 section 1) without changing the rest.

### 2. What the probes and the code change in 0010

| 0010 statement | Change | Cause |
|---|---|---|
| Section 1: wait for an empty `background_tasks` in the `Stop` payload, or snapshot per subagent at `SubagentStop` | On stream-json the trigger is a quiet `result` (section 4.1). Subagents share the agent's worktree, so there is no snapshot per subagent | the runtime has no `Stop` hook path for swarm agents; `background_tasks_changed` and `task_notification` appear in the stream (P32) |
| Section 3: the reviewer is a separate `claude -p` process | It is a stream-json process on the swarm runtime with its own session, grant and launch spec (section 10) | 0037, 0039 recommendation 1 |
| Section 3: deny rules and a `PreToolUse` hook on the policy path, plus a sandbox write-deny | Dropped for the slice: the app reads the policy only from the base commit, so an edit in the worktree reaches nobody and is a hard-floor reason | section 8.3 |
| Section 3 and 7: `--setting-sources user` keeps out the project `CLAUDE.md` (not verified) | Verified, and `--strict-mcp-config` is also needed | P40 |
| Section 7: files passed with `--settings` are protected at session start | Only the running session's view is; the file on disk is not. The app writes the reviewer's settings file fresh from its own data at each launch, outside every checkout, and the reviewer has no write tools | P40 |
| Section 7: `/code-review` with an explicit range in the reviewer | A plain prompt with the diff as data (section 10.3); `/code-review` through the app tool stays unverified | P41 used a plain prompt |
| Section 7: the schema of `report_review` modelled on `ReportFindings` (`important`, `pre_existing`, `nit`) | Severities `blocker`, `major`, `minor`, `nit`; rung B accepts when no finding is `major` or above, which is what 0010 calls `important` or above | P41, P43 caveat |
| Section 7: `Stop` with `decision: "block"` sends work back | On stream-json a send-back is a user message through `swarm_send` (section 14) | the runtime path |
| Section 5: the policy as YAML | JSON with a zod schema (section 8) | no YAML library in the app |
| Sections 3 and 7: the reviewer reports through `report_review` | The app treats a run without a valid stored report as failed whatever `result.subtype` says | P41 |
| Checkpoint "a checkpoint commit the app makes" | A commit made with `commit-tree` from a temporary index, kept under an app ref, without moving the agent's branch, index or files (section 4.2). P42 probed `add -A` and `commit --no-verify`; the `commit-tree` path was checked for this record (below) | the agent may continue on its branch |

### 3. Data model

#### 3.1 What is data and what is a reference

| Thing | Stored as | Survives worktree removal through |
|---|---|---|
| Base and checkpoint | commit ids in SQLite; the checkpoint also as the ref `refs/agide/review/<changeset id>` in the repository's common git directory | the ref keeps the objects reachable; the commit id in SQLite is what every later step uses, never the ref's current value |
| The diff | the full patch bytes in `review/<swarm id>/<changeset id>.patch` (0700 directory, 0600 file, as swarm patches); files and hunks with their text in SQLite up to the caps of section 5.3 | the patch file and the rows; the merge can rebuild the checkpoint from the patch (section 15.3) |
| Check output | a capped log file next to the patch, the outcome and a tail in SQLite | the file and the row |
| Reviewer report, findings, decisions, comments, seen marks, reasons | SQLite rows | n/a |
| Policy | the effective policy JSON and the file as read, in SQLite, keyed by hash | n/a |

Retention follows the inbox retention setting (default 90 days, 0021) for changesets in `rejected` or `superseded` and for swarms whose changesets were all merged or rejected; the refs of a removed changeset are deleted with `git update-ref -d` at the same time. A changeset that is not final keeps its ref, patch and rows until it is. Removing a swarm (0037 section 4.4) deletes the swarm's rows, so `review_changesets` has no foreign key to `swarms`; the removal is refused while a changeset of the swarm is not final (the Dialog lists them, and the user rejects or merges them first), and the review rows and refs of a removed swarm stay until retention.

#### 3.2 Hashes

All hashes are SHA-256 in hex over a byte string with fields separated by NUL.

| Hash | Over | Changes when |
|---|---|---|
| `content_hash` of a changeset | base commit id, checkpoint tree id | any file content, mode or name in the changeset |
| `file_hash` | old path, new path, old mode, new mode, old blob id, new blob id | the file's content, mode or name |
| `hunk_hash` | new path (old path for a deletion), the hunk body lines with their `+`, `-`, space and `\` prefixes (CRLF kept), and the ordinal of this body among identical bodies in the file | the hunk's lines; not the `@@` positions, so a hunk moved by an unrelated edit above it keeps its hash |
| `summary_hash` | `content_hash`, rung, sorted reason ids, the id of the latest reviewer report | the content, the rung, the reasons or the report |

#### 3.3 Tables

Module `review`, migration 1, initialized after `swarm` and `inbox`:

```sql
CREATE TABLE review_policies (
  hash TEXT PRIMARY KEY,                       -- of effective_json
  source TEXT NOT NULL CHECK (source IN ('base', 'default', 'invalid')),
  repo_path TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  project_json TEXT,                           -- the file as read; NULL when missing
  user_json TEXT,                              -- the user-level overlay as applied
  effective_json TEXT NOT NULL,
  errors TEXT,                                 -- the zod issues when invalid
  created_at TEXT NOT NULL
);

CREATE TABLE review_repo_snapshots (           -- section 17, attacks on the host repository
  swarm_id TEXT PRIMARY KEY REFERENCES swarms(id) ON DELETE CASCADE,
  common_dir TEXT NOT NULL,
  config_hash TEXT NOT NULL,                   -- local and worktree config files
  hooks_hash TEXT NOT NULL,                    -- the hooks directory listing and contents
  info_attributes_hash TEXT NOT NULL,
  refs TEXT NOT NULL,                          -- JSON: refs/heads/*, refs/tags/* and refs/replace/* tips, the agents' own branches left out
  user_config_hash TEXT NOT NULL,              -- the profile's user-level Claude files the reviewer loads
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
  action TEXT NOT NULL CHECK (action IN ('assess', 'auto_accept', 'start_review', 'report', 'queue_budget', 'auto_send_back',
                                         'accept', 'reject', 'send_back', 'escalate', 'request_escalation', 'demote',
                                         'supersede', 'reopen', 'merge')),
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
```

Rungs compare as text (`'A' < 'E'`), which the `rung >= floor` check uses. `file` level seen marks exist only for files without hunks (binary, symlink, submodule, large, a pure rename, a mode-only change); a text file is seen when all its hunks are. Swarm migration 3 adds nothing: the swarm tables already hold the base commit, the worktree path, the branch and the run states the review reads.

### 4. The checkpoint seam

#### 4.1 Trigger

The capture runs for swarm agents with `workspace: 'worktree'`:

| Trigger | When |
|---|---|
| `quiet-result` | a `result` event with `subtype: 'success'`, `is_error: false`, not caused by an interrupt, while `runtime.isBusy` is false and no background task is open |
| `agent-ended` | the manager's `finish` for any end state (`done`, `failed`, `stopped`) whose latest turn produced no `quiet-result` capture of the same tree; this replaces the place where `finish` collects the patch today, and the patch collection of 0037 section 4.3 stays as it is |
| `removal` | the forced removal path of 0037 section 4.4 (in the manager and `SwarmWorkspaces.removeWorktree`; the command and its Dialog are not built, 0039), before the worktree goes |

Today `onResult` ends an agent at a successful result with nothing queued, so for most agents the `quiet-result` and `agent-ended` triggers fall together and the capture runs once, keyed by tree.

Background tasks: the runtime normalizer gains a `background_tasks` event from the stream's `system` message with subtype `background_tasks_changed`, carrying its `tasks` list (P32 log: entries with `task_id`, `run_id`, `task_type` and `description`; one message when a background Bash task started and one with an empty list after `stop_task`). At a successful result with open background tasks the manager does not end the agent and does not capture; it waits for the count to reach zero and for the next `result`. After `swarm.backgroundWaitMinutes` (default 10) it sends `stop_task` for each open task, waits for the next `result` up to 30 s, captures and adds the reason `run.background_stopped`. The payload shape of `background_tasks_changed` comes from one P32 run and is checked by the real-Claude script before the wait is relied on; until then a missing event reads as zero open tasks.

Other run events:

| Event | Effect on capture |
|---|---|
| interrupt (user, caller, pause) | no capture: the turn is incomplete and the agent may continue |
| resume after an interrupt | the next quiet result captures as usual |
| stop, failure, budget or turn limit | `agent-ended` capture with the reason `run.incomplete` |
| app quit | running agents are interrupted (0037 section 2.4); no capture |
| app crash and restart | `review_capture_jobs` rows in `pending` are run again with their stored changeset id; when the ref of that id already exists and its commit has the job's tree, the job continues after step 4; a capture is idempotent by tree (below). Agents left `interrupted` by the crash capture when they end |
| app quit, or crash and restart, during a check or a reviewer run | quit ends running checks (process group) and reviewer processes; at start, `review_checks` rows in `running` become `not_run` ("Agide was closed") and their changesets queue the check again; `review_runs` in `queued` or `running` become `failed` with `app-exit` (a reviewer process that outlived a crash is ended by its recorded pid, as agents are in 0037), count as an attempt and follow section 10.5; their reservation stays charged to the pot and the day, also when a run has reported and the app ends before its process does; a process that gives its result while the app quits is charged its cost; changesets in `captured` or `assessed` repeat that step; `queued_for_budget` changesets are checked against the day at start, since a midnight may have passed |
| a message to the agent while a capture runs | the manager holds messages to that agent (including `swarm_send` and send-backs) until the snapshot step (4.2 steps 1 to 4) ends, so the tree is not taken while the agent writes |

#### 4.2 Steps

Every git call runs through the `Git` class guard of `workspace/git.ts` (recorded git directory, `--attr-source` at the empty tree, `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `core.untrackedCache=false`, `diff.external` off and `--no-ext-diff --no-textconv`), without a shell, with a 60 s timeout. `--attr-source` goes on every call. The guard gains `core.attributesFile=/dev/null` and, through `GIT_CONFIG_COUNT`, an empty value for `filter.<name>.clean`, `.smudge` and `.process` and for `merge.<name>.driver` of every name that `git config --get-regexp '^(filter|merge)\.'` lists in the effective configuration, since `info/attributes` of the common directory can name a driver that `--attr-source` does not switch off (Context). The milestone 4 calls of the guard (`collect`, `hasChanges`, `applyPatch`, `commitAll`) have the same exposure today and get the same change.

1. Write a `review_capture_jobs` row in `pending`, with the changeset id chosen now, so a retried job reuses the id and its ref. Compare the repository snapshot (section 17, `repo.armed`, `repo.ref_moved`) before any git call that reads the work tree or attributes; on a change in `info/attributes`, the configuration or the hooks, the job ends `failed` with `repo.armed` as its error and the `high` alert of section 12 is posted; no capture, check, reviewer checkout or merge of that swarm runs until the user restores the repository or accepts the change from the alert (which takes a new snapshot; the alert's resolution records the accept), then retries the job; a changeset captured after such an accept carries `repo.armed`. A moved ref does not stop the capture; it adds `repo.ref_moved`.
2. `GIT_INDEX_FILE=<temp>/index git read-tree HEAD`, then `git add -A` with the same index variable. The agent's own index, branch and files are untouched. Ignored files stay out, as in a commit.
3. `git write-tree` gives the checkpoint tree. When it equals the tree of the agent's latest changeset, the job ends `no-change` and nothing else happens. When there is no earlier changeset and it equals the base commit's tree, the job ends `no-change` too.
4. `git commit-tree <tree> -p HEAD -m "Agide checkpoint <changeset id>"` with the app's author and committer (`Agide`, `agide.invalid`, as `COMMIT_IDENTITY`), then `git update-ref refs/agide/review/<changeset id> <commit> 0000000000000000000000000000000000000000` in the common directory, so an existing ref of that name is never overwritten.
5. Release held messages.
6. Diff and parse (section 5) from the common directory without a work tree: `git --git-dir=<common dir> --attr-source=<empty tree> ... diff ... <base> <checkpoint>`, tree against tree, so no file of the worktree is read.
7. Store the patch file, the rows, the claim (the agent's latest `report_outcome` since the previous capture, else its latest `result` text capped at 8,000 characters) and the telemetry; mark the job `done`; set the changeset `captured`.
8. Supersede the agent's previous changeset (section 9).

#### 4.3 Identity and supersession

A changeset is one capture of one agent run: id `cs_` plus 16 random hex characters, `seq` counting from 1 per (swarm, agent), `content_hash` over base and checkpoint tree. Every changeset diffs from the swarm's base commit (or, after a merge, from the merged checkpoint, below), so the latest one carries all of the agent's work and is the only one the merge reads. A new capture of the same agent supersedes the previous changeset when that one is in any state except `rejected` (an accepted changeset is superseded too: its acceptance does not carry over, because the content differs). A merged changeset (`merged_commit` set) is final and is never superseded: a capture after the merge diffs from that changeset's checkpoint commit (its `base_commit`), so it carries only the work after the merge and a second merge does not apply the merged work again. Recovery checks persisted reviewer processes and sessions, ends matching processes and settles their reservations before carrying or superseding any changeset, regardless of its state; retry decisions follow that cleanup. It stores the ended run before it settles the reservation, so a crash between the two charges the run once. For each agent, recovery carries unresolved threads from every earlier changeset into the latest, oldest first, and supersedes predecessors whose current state allows it; a rejection during carry remains final. After carrying threads, the manager reads the previous changeset again and applies these rules to its current state; every stored capture starts its pipeline even if carrying the threads or superseding the previous changeset fails, and a capture stored while the app quits starts it at the next start. Seen marks carry over through their hashes (section 13), so the user re-reads only what changed. The UI offers the interdiff against the superseded changeset (`git diff <previous checkpoint> <checkpoint>`, same guard) as a view, without its own seen marks.

### 5. Diff parser and limits

#### 5.1 Commands

```
git ... diff --raw -z --find-renames --abbrev=40 --no-ext-diff --no-textconv <base> <checkpoint>
git ... diff -U3 --no-color --find-renames --full-index --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ <base> <checkpoint>
git ... diff --binary --no-renames <...flags of DIFF_FLAGS> <base> <checkpoint>      # the stored patch, as swarm patches
```

The file list, modes, blob ids, status and rename pairs come from `--raw -z`, which never quotes names (P42). The hunk text comes from the second command; the parser walks it header by header, matches each `diff --git` block to the next `--raw` entry in order (both list files in the same order), and reads hunk bodies by the counts in `@@ -a,b +c,d @@`, so content lines that look like headers do not start a file (P42). `\ No newline at end of file` stays in the body and does not count. `GIT binary patch` and `Binary files ... differ` mark a file `binary` with no hunks. `--find-renames` uses git's default similarity of 50 percent; the stored patch uses `--no-renames` like every swarm patch, so it applies anywhere.

The parser is a pure module (`core/review/diff/parseDiff.ts`) over bytes (`latin1` in, UTF-8 decoding per line after the split), started from `probes/p42_diff_parse.mjs` and its `anchorLines`, with the P42 corpus as test fixtures.

#### 5.2 Cases

| Case | Result |
|---|---|
| binary | `kind: 'binary'`, no hunks, sizes from `git cat-file -s` on both blobs; reason `file.binary` |
| rename with or without edits | one row, status `R`, both paths, `similarity`; a pure rename has no hunks and gets a file-level seen mark |
| mode change | `old_mode`, `new_mode`; an added executable bit gives `file.exec_bit` |
| type change (file to symlink or back) | one row with status `T` (P42: the patch shows a deletion and an addition, `--raw` shows `T`; the parser merges them); reason `file.symlink` |
| symlink added or changed | `kind: 'symlink'`, the target as the single content line; reason `file.symlink` |
| submodule (mode 160000) | `kind: 'submodule'`, no hunks; reason `file.submodule` |
| odd names | names with control characters, newline, tab, a leading `-`, bidirectional controls or bytes that are not UTF-8 are stored with `odd_name = 1` and shown escaped (`\n`, `\t`, `\x1b`, `‮`); reason `file.odd_name`. Names never become file system paths in the app: reviewer input files are named by index |
| CRLF | `\r` kept in the line text and in the hash; the view shows a `CRLF` marker at the line end |
| empty file added or deleted | a row with no hunks and a file-level seen mark |

#### 5.3 Size caps

| Cap | Default | Effect |
|---|---|---|
| text per file | 512 KiB of hunk body or 5,000 changed lines | the file becomes `kind: 'large'`, no hunks stored; reason `file.large_unreviewed` |
| text per changeset | 8 MiB of hunk bodies | files after the cap in diff order become `large` |
| files per changeset | 2,000 | the rest are listed from `--raw` only, as `large`; reason `size.too_many_files` |
| parse time | 10 s | the capture fails with an alert; the changeset is not created; the job is `failed` and can be retried from the alert |

Large and elided files still count in the size reasons and still reach the merge, so their reasons keep the rung high enough for a human to decide on them.

### 6. The check executor

Cache cloning reads the application’s current policy from `checkDenyRead` and the session’s writable-directory registry. A denial is compared with a cache name by name, the way `srt` reads it: a `*`, a `?` and a set stand for characters of one name, `**` stands for any number of directories, and a name with brackets is also its own text. Letter case and Unicode form tell no two names apart. A denial that covers the cache or a directory above it refuses the cache, and so does a path without a wildcard that lies inside the cache. A pattern that can only match below the cache (`**/.env`, `**/*.pem`) does not refuse it: what it matches, files and whole directories, is removed from the clone before a check starts, and when something cannot be removed the cache is refused. A pattern with a form that the app does not read (`**` inside a name, brackets that hold no set, a set that matches `/`) refuses each cache that the text before its first wildcard can reach; a pattern with a `..` and an entry that is no absolute path refuse every cache. The cache is compared under its own path, under its resolved path and under each place between two links on its way. Links in directories writable by agents are refused, including links inside relative or absolute link targets and remembered directories from earlier launches. An incomplete registry refuses linked sources only. The clone uses the held source directory through the platform’s descriptor path. A refusal names the tool and the cause without a user path; the log of the run names the denial, the cache and the setting `extraDenyRead`. Checkout wrapper properties are opened component by component below the checkout without following links; links of the user on the way to the checkout are followed. User-linked caches outside writable directories remain subject to the same-volume clone requirement.

- **Command source.** `check.command` of the policy read from the base commit (section 8), never from the worktree or the changeset. Without a command the reason is `check.none`.
- **Where it runs.** A fresh detached worktree of the checkpoint commit under the swarm's agent directory (`<task base>/swarms/<swarm id>/check/<changeset id>`), made by the app with the guard. Ignored files of the agent's worktree (a planted `node_modules`, a build output) are not there. An optional `check.setup` command runs first in the same checkout. The checkout is removed after the run.
- **Isolation.** The check never runs with more than the agent that wrote the code had. `AgentEnvironment` gains `toolCommand(launch: ToolLaunch): Promise<PtyCommand>` (0022 amended), where `ToolLaunch` is `{ key, cwd, argv, env, network, loopback?, writeDirs }`. `srt` wraps the argv in `srt -s <settings> -- <launcher> <checkout> AGIDE_INSIDE_NAMES=<names> <argv>` (the launcher is described under "Exit status under `srt` and outside it"; the host side and the route of the variables are described under "Host-side programs", item 3) with writes limited to the checkout, a temporary directory and the run's cache clones (below) and the network of `check.network`, and with reads denied for the paths of the "Reads" bullet; `container` runs it in the profile's image with the checkout mounted; `local` runs it on the host. When the profile's Bash sandbox is on for `local` (the agent's Bash ran confined), the check needs `srt` and is `not_run` with "the sandbox runtime is not installed" when it is missing; when the Bash sandbox is off, the agent itself ran unconfined commands and the check runs unconfined on the host. A `local` launch is recorded among the directories that agents may write only while the Bash sandbox is on ("Host-side programs", item 6), so turning the Bash sandbox on does not cover what a session wrote while it was off.
- **Host-side programs.** Everything the app starts on the host outside a sandbox goes through one module, `core/isolation/hostTools.ts`, with the path primitives of `hostLaunch.ts`, the set of directories in `agentWritable.ts`, the directories of a launch in `launchDirectories.ts` and the guard of the app data in `appState.ts`. The class it closes: a lookup of a program (a name, a PATH, a working directory, an environment variable) that code written by an agent can influence. `srt` and everything that starts it (its shim, `node`, `env`, `which`, `sed`, `dirname`), `git`, `docker`, `ps`, `lsof`, `df`, `chmod` and `cp` run with the rights of the app. libuv looks a bare name up through the PATH of the child after the change of directory, so a relative or empty entry of PATH (`bin`, `.`, a leading, trailing or double colon) resolves in the working directory, and an entry in a directory the agent can write (`~/.cargo/bin` after `extraWritePaths: ['~/.cargo']`, a directory below the Claude configuration directory) holds whatever the agent put there. A program planted there would run unconfined, could exit 0 so that a failing check reads `passed` with a green base, and could do anything the user's rights allow. The earlier passes closed the instances one at a time; the rules now sit in one place:
  1. **System tools have fixed absolute paths.** `systemTool(name)` gives `/bin/df`, `/bin/chmod`, `/bin/ps`, `/usr/sbin/lsof`, `/bin/cp`, `/usr/bin/env` and `/usr/bin/open` on macOS (Linux differs for `lsof` and the opener only). `systemExecFile` and `systemExecFileSync` start them with an environment of the system directories as PATH and `LC_ALL=C`, nothing of the app's, in `/var/empty` (owned by root; the temporary directory on a system without it).
  2. **Other programs are searched on an explicit list.** `HostTools.find` looks for `git`, `docker`, `srt`, `node`, `claude` and `gh` in this order: the entries of the app's own PATH (`process.env.PATH`, or `appPath` in the options, never the profile's) that are absolute and outside the agent-writable directories, then `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`, the Homebrew directories (`/opt/homebrew/bin`, `/opt/homebrew/sbin`, `/usr/local/bin`) and the directory of Docker Desktop. A relative entry and an empty one are dropped. A name with a directory part is made absolute against the working directory of the app and refused inside an excluded directory. A candidate counts by where its code lives as well as by where the file sits: it is refused when its real path (links resolved), or a script that its shim names, lies in the set. The shim that pnpm writes for a global program ends with a `# cmd-shim-target=<path>` line (a small file, read when it is at most 16 KiB; a relative path is made absolute against the directory of the shim as it was started and against its real directory, since older pnpm and cmd-shim forms take `dirname "$0"` without resolving links and the current pnpm shim resolves them), and the `srt` of this host is such a shim whose `cli.js` lies in the pnpm store: when `extraWritePaths` holds the store an agent can replace that code, so `srt` is refused. An npm global install is a link (`bin/srt -> ../lib/node_modules/…/cli.js`) and counts by the real path. The found file is kept in the instance for the next call and checked again before each use: still executable, its real path and its shim target not inside an excluded directory. Directories are compared after `realpathSync.native` of both sides (links resolved, and the letter case the volume stores: the default APFS volume ignores case, and the JavaScript `realpathSync` keeps the case it is given), and a path is inside when it equals an entry or lies below it, also when the rest of the path does not exist yet; both sides are normalized absolute paths, so the test is a comparison of text at a separator. The spellings of the directories of the set are computed once per turn of the event loop (`directorySpellings` in `hostLaunch.ts`): one lookup compares many candidates and PATH entries against the same set, and computing the real path of every directory at every comparison made a lookup over a few hundred directories take hundreds of milliseconds on the main process (measured below, under item 6). The next turn computes them again, so a directory of the set that was replaced by a link is compared by what it is at the next lookup; the candidate itself is resolved at each comparison. A path through the data volume (`/System/Volumes/Data/Users/...`, `/System/Volumes/Data/private/...`) reaches the same directory as the path without that prefix through the firmlinks of macOS, and `realpathSync.native` keeps it as it is, so each side is also compared without the prefix: an app PATH entry or a configured `srtBinary` spelled through the data volume is refused like the plain spelling.
  3. **A host-side process gets the trusted PATH, an environment that is built for it, and an empty working directory.** The PATH is the trusted entries of the app's PATH followed by the system directories. The host-side process of `srt` is `/bin/sh` (bash 3.2 in sh mode on macOS) running the shim, which starts Node, and it starts in the workspace for a session. Bash imports exported functions (`BASH_FUNC_<name>%%`) and expands `PS4` under `SHELLOPTS=xtrace`, both of which run a command such as `./x` of the working directory before the program is confined; Node reads `NODE_OPTIONS`, the loader `DYLD_*`, a shell `ENV`, `BASH_ENV`, `CDPATH` and `IFS`. So the environment of `srt` for a session or a check is an allow-list (`splitHostVariables`, `isHostSideVariable`): the trusted PATH, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LANGUAGE`, `TERM`, `LC_*`, the names `srt` 0.0.83 reads (`SRT_*`, `CLAUDE_CODE_TMPDIR`, `CLAUDE_TMPDIR`) and the names it sets or extends for the program, which the program must inherit from `srt` (the proxy variables, the trust-store variables, `JAVA_TOOL_OPTIONS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_CONFIG_PARAMETERS`, `GIT_SSH_COMMAND`). Every other variable of the profile, its PATH and names nobody has met yet included, reaches the program inside the sandbox by a route that puts no value into an argument of any process (`insideRoute` in `hostLaunch.ts`): on macOS every local account can read the arguments of every process (`ps -axww`), while only the user and root can read its environment. The value goes into the environment of the host-side process of `srt` as `AGIDE_INSIDE_<NAME>`, a prefix that no shell, Node, the loader or `srt` reads (bash imports only `BASH_FUNC_` names), and the one argument `AGIDE_INSIDE_NAMES=<NAME>,<NAME>` lists the names. Inside the sandbox the launcher shell (`statusLauncher.ts`: `insideArgv` for a session, `launcherArgv` with `inside` for a check) checks each name again (with `[:alpha:]` and `[:alnum:]`: a range such as `A-Z` follows the collation of the locale, and under `et_EE.UTF-8` it leaves out `T` to `Y`), exports it with `eval "export NAME=\"\${AGIDE_INSIDE_NAME}\""`, which expands the value once inside double quotes and never parses it, removes the carrier and starts the program through `/usr/bin/env --`; a profile without PATH leaves the program without one. For a session the shell replaces itself with the program, so a signal to `srt` still reaches it; for a check the exports run in a subshell that becomes the program, so the launcher keeps its traps and waits for it. A name that is not a shell identifier (`BASH_FUNC_uname%%`), a name that bash 3.2 refuses as read-only or sets itself (`SHELLOPTS`, `UID`, `PPID`, `SHLVL`, `_`, `RANDOM` and the other names of `SHELL_OWN_NAMES`, measured by exporting each and reading it back) and a name of the route itself do not reach the program; on macOS a `DYLD_` name does not reach it either, since the launcher starts the program through the protected `/usr/bin/env`, `srt` runs `sandbox-exec`, and macOS removes the `DYLD_` variables when it starts a protected program, so the route carries none. The command lists all of them (`PtyCommand.dropped`), names only: the log of a check run names them, and for a session the app writes one line with the session id and the names to its own log (`session <id>: variables of the launch that do not reach the program: …`), since a session has no log file of its own. The arguments of `srt`, of `sandbox-exec` and of the shell inside hold names only: a unit test with values derived from a hash in `GH_TOKEN`, `NPM_TOKEN` and `SOME_SERVICE_TOKEN` finds none in the built command of a session, of a check and of the container provider, a real-`srt` test reads `/bin/ps -axww -o pid=,args=` while the program runs and finds none, and the program sees each value exactly (quotes, `$`, backticks, a line break, a backslash, a leading dash). The container provider passes `-e NAME` with the value in the environment of the docker client, and only fixed values (`HOME=/tmp`) as `-e NAME=value`. A probe with the real `srt` showed `BASH_FUNC_uname%%` and `SHELLOPTS`/`PS4` running a program of the workspace outside the sandbox when they were in the environment of `srt`; the real-`srt` test holds both in the profile and finds no marker. The environment of a check is the table of "Environment". The environment of a system tool is fixed. `git`, `gh` and `claude auth status` get the environment their caller built with the PATH replaced. The working directory is `/var/empty`, except for an agent session, which keeps the workspace as its directory (`srt` anchors the entries of its mandatory deny list for `.git/hooks` and `.git/config` there, and `claude` needs the project directory); there the PATH, the file and the environment still come from the module. The container provider needs no directory of the host: `docker run -w` sets the directory inside the container.
  4. **A program that exists only where an agent may write is refused with a fixed reason.** `HostTools.require` throws `IsolationError` with the text `<what> (<name>) exists only in a directory that an agent may write, or runs code that lies in one, so it was not started`, or `<what> (<name>) was not found as an executable on the trusted PATH of the app (the absolute entries outside the directories that an agent may write)` for a name that is looked up, or `<what> (<name>) is not an executable file at the configured path` for a configured absolute path that is missing. When a directory that the profile database records (item 6), and that the profile does not name at that moment, holds the program, the reason is `<what> (<name>) lies in a directory that an earlier agent launch made writable (such as the home directory), so it was not started`, and the detail adds the recorded directories and the command that forgets them. `<name>` is the base name of the program, never a configured path: `<what>` is the role (`the sandbox runtime`, `the docker client`, `the Claude CLI`), so a reason holds no absolute path whatever the profile configured. The path of the refused file, or the configured path, is in `IsolationError.detail`: a check run writes it to its log (`launch detail: <path>`) and never into `notRunReason`, so a reviewer reads the fixed text only; an agent session fails to start with the fixed text. An error of the system is named by its code: a spawn of the program that fails gives `the program is not executable, or a directory of its path cannot be searched` (EACCES), `the program or its working directory does not exist` (ENOENT), `the program has a format that the system cannot run` (ENOEXEC) or `the program could not be started (<code>)`; a launch that cannot be prepared (the settings file of `srt` cannot be written) gives `the launch could not be prepared (<code>)`; a checkout that fails gives `the checkout of the commit failed` with the code when there is one. The message of the system, which names the file, goes to the log of the run (`launch detail:`, `checkout detail:`). `node` is also needed for `srt` (the shim runs `node` through `$basedir/node` or `command -v node`): the launch is refused when the first file named `node` on the host-side PATH runs code of an excluded directory (a link into one), when `node` exists only in an excluded directory, and when a `node` beside `srt` does, in the directory of the file as it is started and in its real directory (`HostTools.refuseBeside`): a shim runs `$basedir/node` before any `node` of the PATH, also when that directory is not on the PATH (a configured absolute `srtBinary`, or a link to the shim from another directory); the current pnpm shim takes `$basedir` from the real path of `$0`, older pnpm and cmd-shim forms from `$0` as it was started, so a configured `L/srt` that links to `S/srt` is refused when `L/node` or `S/node` leads into the set. When `node` exists nowhere on the list the shim may carry its own. The `uname`, `dirname`, `sed` and `readlink` that the shim calls are looked up by the shell by directory only, not by real path. The check of the provider and the check environment say the same in one line: the check of the `srt` provider also checks that `node`, and the check of the `local` provider the Claude CLI, with the same causes; for a recorded directory the `fix` of the status names it and the command that forgets it.
  5. **A command that spawns names an absolute file.** `requireAbsoluteFile` stands before the spawn of the command an isolation provider built (`PtySessionService`, `StreamAgentRuntime`, `runProcess`); a bare name or a relative path never spawns, so no PATH or working directory of the host decides which program starts. `LocalProvider` resolves `claude` through the module with the workspace and the working directory excluded, and `resolveClaudeBinary` no longer returns a path built from a relative PATH entry.
  6. **The set of directories the agents of a profile may write** (`agentWritableDirectories`) has one source for the two readers: `sessionWriteAllowances` names what a session may write, `sessionDirectories` follows each entry of it to its end, and `buildSrtSettings` writes exactly those real paths into `allowWrite`; `agentWritableDirectories` is the same list plus the defaults of `srt` and the roots of the agents' workspaces, so a path that the settings allow is in the set by construction (a test checks it for every entry of the generated settings, also behind a link):

     | Part | Where it comes from |
     |---|---|
     | the workspace, the working directory and the hook inbox of a launch of the `srt` or the `container` provider, and of the `local` provider while the profile's Bash sandbox is on; for a check its checkout, its temporary directory and its clones | `workAndInbox` for a session and `checkDirectories` for a check, added to the registry (below) by the provider when the launch goes ahead, after its programs were looked up with these directories excluded ("Refusal before recording", below); a launch of `local` without the Bash sandbox adds nothing |
     | the directory of the hook inboxes (`<data>/session-events`) | added once by the session module at start, so the inbox of each session adds no row |
     | the Claude directory that the container provider mounts writable (`<data>/isolation/container/claude`) | added when `ContainerProvider` is built |
     | the working directory of every session that a build without the table stored | added once by the session module, at the start that applies the second version of the table, when the profile then uses `srt`, `container` or `local` with the Bash sandbox on ("Stored sessions", below) |
     | the Claude configuration directory of the profile, or `~/.claude` and `~/.claude.json` for the default login | `sessionWriteAllowances` |
     | `~/.claude` and `~/.claude.json` for every profile, also one with a Claude directory of its own | `defaultClaudePaths`: the agents of the default profile write them from another profile process, and `~/.claude/local` is where older installs of the CLI put their program |
     | `/private/tmp/claude-<uid>` (`/tmp/claude-<uid>` on Linux) | `claudeTempDir`, `sessionWriteAllowances` |
     | the entries of `extraWritePaths` of the isolation options, each without a trailing `/**` | `sessionWriteAllowances`, `SrtProviderOptions`; an entry with another wildcard starts no session ("Patterns in `extraWritePaths`", below) |
     | the task base (worktrees, swarm workspaces, review checkouts, check checkouts and clones; `AGIDE_TASK_BASE` moves it) | the agents' workspaces, `agentRoots` of the registry |
     | every directory that the registry learned before, in this run or an earlier one of the profile process | the table `agent_writable_directories` of the profile database (`AgentWritableStore`) |
     | `/tmp/claude`, `/private/tmp/claude`, `~/.npm/_logs`, `~/.claude/debug` | what `srt` makes writable whatever its settings say: `SANDBOX_OWN_WRITE_PATHS` and `HOME_CONVENIENCE_WRITE_DIRS` in `dist/sandbox/sandbox-utils.js` of `@anthropic-ai/sandbox-runtime` 0.0.83, `getDefaultWritePaths` |

     The set is one registry, `AgentWritableRegistry`, made where the profile process makes its host tools (`createProfileHostTools` returns the tools and the registry; the session module sets the tools for the process with `setHostTools` and hands the registry to the providers). `HostTools` reads it at each lookup through its `excluded` callback, which is a required option: a `HostTools` that excludes nothing is a test fixture, and the spawn guard fails when a file other than the wiring builds one. `SrtProvider` and `ContainerProvider` hold no set of their own: a launch looks its programs up with its own directories excluded, and it adds those directories to the registry when it goes ahead ("Refusal before recording", below). `ProviderSetup.host` carries the tools and the registry as one value (`ProfileHostTools`), so `buildIsolatingProvider` gives a provider both or neither, and no provider adds its launches to a registry that the tools do not read. The registry reads what the profile says (the entries of `extraWritePaths`, the Claude directory, the task base) once per turn of the event loop, so a changed option applies at the next lookup and a lookup reads the settings once.

     **Persistence.** The registry keeps every directory it learns in the profile database (`AgentWritableStore`: the table `agent_writable_directories` of the module `agent_writable` in `<profile data>/app.db`), loads the table at start and never removes a row. So a closed session, an `extraWritePaths` entry that the user removes by hand while the app runs, a changed `AGIDE_TASK_BASE` or Claude directory and a restart all leave the directory in the set: what an agent planted there stays. A session of `srt` or `container`, or of `local` with the Bash sandbox, outside the task base (`session_create` with `cwd`, `AGIDE_SESSION_CWD`) is in the set from its first launch that goes ahead. The store creates its table with `CREATE TABLE IF NOT EXISTS` at each start, also when the version table says that it exists, and its constructor never throws, so a damaged table does not stop the session module. A write that fails (`SQLITE_BUSY` from another connection, `SQLITE_FULL` on a full disk) keeps the directory in the set in memory, so the lookup still excludes it, and the registry writes it again at a later lookup or launch, not sooner than 30 s after the failure (`MEMORY_RETRY_MS`; a locked database blocks each attempt for up to its busy timeout of 2 s). A read that fails at start is tried again the same way, and its rows join the set when it succeeds. Until then the set lacks the directories of earlier runs, and the lookup fails closed (`AgentWritableRegistry.complete`, `HostToolsOptions.complete`): a program is used only from the fixed directories (the system directories, Homebrew and Docker Desktop), by name and by a configured path alike, the PATH of a host-side process holds the system directories only, and a program that is not found there is refused with `<what> (<name>) was not started: the directories that agents may write could not be read from the profile database, so only the system and install directories are searched` (`INCOMPLETE_CAUSE`); the status of each provider gives the same cause, and a check ends `not_run` with it. Each kind of failure is reported once in the log of the app, with the message of the database and no directory.

     **A small set, cheap lookups.** A directory is kept as it is spelled and, when it differs, as its real path at that moment (links resolved), so a link that is changed later does not take the directory it led to out of the set. A directory whose real path lies within a directory of the set adds nothing: a workspace below the task base, a swarm agent's worktree, a check checkout, the inbox of a session below the directory of the inboxes, a link that leads into a directory of the set. A path through a link that an agent could have made and that leads out of the set adds neither the link nor its end ("A link that an agent could have made", below). A new directory that contains directories of the set takes their place in memory, and their rows stay in the table; at start the set in memory leaves out every row that another row contains. The comparison is of text, on the recorded spellings and the real path of the new directory, so the set in memory never depends on what a link says later. A thousand launches below the task base add no row (a test). The cost of one `find('git')` plus one `path()` over a PATH of six entries, measured on this host before and after the once-per-turn spellings of item 2, each lookup in a turn of its own (a set of sibling directories that none contains, the worst case for the rule, which leaves such a set as it is):

     | Rows in the set | Existing directories, before | After | Missing directories, before | After |
     |---|---|---|---|---|
     | 10 | 2.6 ms | 0.5 ms | 5.0 ms | 0.7 ms |
     | 200 | 28.3 ms | 3.9 ms | 88.3 ms | 9.0 ms |
     | 1000 | 146.2 ms | 15.1 ms | 453.3 ms | 43.7 ms |

     **The `local` provider and the Bash sandbox.** A check of a `local` profile with the Bash sandbox on runs under `srt` (the "Isolation" bullet of this section), and that is confined only while the agent cannot write the programs the check starts. With the Bash sandbox on, the Bash tool of the CLI writes inside the sandbox, which allows the working directory, and the permission mode decides Edit and Write (in `acceptEdits` the agent edits the working directory without asking), so the workspace is what such an agent writes. `LocalProvider` therefore records the workspace, the working directory and the hook inbox of each launch while the profile's Bash sandbox is on (`LocalProviderOptions.bashSandbox`, read at each launch; `ProviderSetup.bashSandbox` from the permission settings of the profile). Without the Bash sandbox the agent runs commands with the rights of the user and may write every directory the user can: a record protects nothing, none is made, and the check of such a profile runs unconfined on the host and claims no confinement.

     **Each directory followed once.** An agent can put a link in the place of a directory that it writes, so a path says what the user or the app named, and only following it says what the launch opens. `launchDirectories` (`launchDirectories.ts`) follows each directory of a launch once, from the root of the volume one name at a time, and keeps the links on its way (each by where the link itself lies), the place where the path itself lies and its real path. Every later step of the launch reads that one value: the guard of the app data, the lookup of the programs, the registry, the settings of `srt` and the mounts of a container. A link that changes between these steps changes nothing in them. A directory that does not exist lies where it would be made, so a link to a missing place is judged by that place. A path whose end the app cannot name (a loop, more links than the system follows, a directory that the app may not search, a link that takes the place of a directory while it is followed) refuses the launch with `<what> could not be followed to one place: its links form a loop, change or lie where the app may not read, so the launch was refused; remove the link, or let the app read the directories above it`. In this reason and in those of the next paragraphs `<what>` is `the working directory` (also for the workspace), `the hook inbox`, `the Claude directory of the profile`, `the temporary directory of the Claude CLI`, `an entry of extraWritePaths` or `a directory of the check`, and the path is in the detail only.

     **What `allowWrite` and a mount hold.** `allowWrite` holds the real path of each directory and never the path of a link: Seatbelt compares resolved paths, so an allowance on the link itself opens nothing for the launch and lets its agent point the link elsewhere. A real path through the data volume stands there with and without its prefix. A directory with a wildcard character in its name (`~/src/[WIP] x`) stands there as `{ path, literal: true }`, which `srt` reads as text. A container gets the same real path as the source of each writable mount, at the path that the launch names (`Mount.source` in `dockerArgs.ts`). The denials are a different matter and keep both spellings of each path (`withResolved` in `srtSettings.ts`). The files of a Claude directory that a later session loads outside a sandbox (`CLAUDE_CONFIG_PROTECTED`: settings, instructions, commands, agents, skills, plugins, hooks) are denied below the directory that the profile names and below the one that it leads to, also when they do not exist.

     **The data of the app.** The root of the app data holds the settings, the databases and the registry of every profile, so an agent that writes there decides what the app starts on the host. `refuseAppState` (`appState.ts`) refuses a session of `srt` and `container` and a check under either (that of a `local` profile with the Bash sandbox runs under `srt`) when one of its directories is that root, lies in it or holds it, by its name or by the end of its links, in any spelling (the mount `/System/Volumes/Data` and the directories above it hold it too): `<what> holds the data of the app, lies in it or is a link that leads there, and a sandboxed agent could change that data, so the launch was refused`. The hook inbox of the launch and the Claude directory that the app keeps for the profile lie in the root and are exempt while they are no links; a check has no exempt directory. The session service asks the same question at every launch, a resume included, with the provider of that moment and before it prepares anything (`sessionDirectoryRefusal` in `core/session/sessionDirectoryRule.ts`, over `refusedSessionDirectory`), and the session module asks it before it makes a default directory or adopts an imported session: a working directory in the app data is refused under every provider (`a session cannot run inside the data directory of the app`), and one that holds the app data, such as the home directory, is refused when the provider confines writes, that is under `srt` and `container` (`a sandboxed session cannot run in a directory that holds the data of the app, because its agent could change that data; choose a directory that does not hold it, such as the folder of one project`). Under `local` a session in the home directory is the choice of the user.

     **A link that an agent could have made.** The set also tells the links of the user from those of an agent. An agent can replace whatever it may write, so a link that lies at a directory of the set or below one counts as made by an agent, and the path through it must end in the set. `AgentWritableRegistry.addForLaunch` asks this for every directory of a launch of `srt`, `container` and `local` with the Bash sandbox (`moved`) and refuses the launch with `<what> goes through a link that an agent could have made, and the link leads outside the directories where agents work, so the launch was refused; <way out>`; the detail names the path, the link and its end. A link outside every directory of the set is the choice of the user: a session in `~/code/project` goes ahead after the user moved `~/code` to another volume and left a link in its place, and the path, the place of the link and its end are recorded, so the next launch goes through it as well. A link in one workspace of the task base to another workspace passes too, since the end lies in the set. An end in a Claude configuration directory, that of the default login or that of the profile, counts only for the Claude directory of a launch, because the settings there hold commands that run outside every sandbox. The place of the link and its end are compared without letter case, Unicode form and the prefix of the data volume. A path from the options that goes through such a link adds no row for its end; the one-time add of stored sessions keeps the end as a lookup exclusion with a `lookup:` prefix in the existing table, which survives a restart and does not authorize links. What is added while the table cannot be read is judged again once its rows are known.

     **The way out of that refusal.** The end of the reason says what the user does. For a link below a directory of the set it is `if you made the link, start the session in the directory that it leads to; if you did not, remove it`, and for an entry of the options `if you made the link, name the directory that it leads to in extraWritePaths; if you did not, remove it`. For any other directory below a place that the profile itself names (the task base, the Claude directory), which each start adds again, it is `remove the link`. For a link in the place of a directory of the set it is `remove the link, or, if you made it, after checking that it holds nothing an agent wrote, quit the app and run: sqlite3 …` with the command that forgets the row ("Recovery", below): after the command the next start sees the link for the first time and takes it as the choice of the user.

     **A hook inbox and the directories of a check.** The app makes these as directories, so a link in the place of one comes from an agent or from a program of the check, wherever it leads. `refuseReplaced` refuses the launch with `the hook inbox is a link, and the app makes it as a directory, so the launch was refused; start a new session` or `a directory of the check is a link, and the app makes it as a directory, so the launch was refused; run the check again, and when it is refused again, take out of its setup command what makes the link`. The setup command and the check command of a run are launches of their own, so a setup command that replaces its checkout stops the check command. The rule needs no registry, which the check of a review runs without (`srtToolEnvironment`).

     **Patterns in `extraWritePaths`.** `srt` reads an entry with `*`, `?`, `[` or `]` as a pattern and opens every place that it matches, while the lookup of programs and the registry compare directories, so a program that an agent planted in such a place would run on the host. `srt` reads a trailing `/**` as the directory itself, so the app takes it off and treats the entry as that directory. An entry with any other wildcard starts no session: `an entry of extraWritePaths is a pattern with a wildcard, and the app starts no agent that may write wherever a pattern matches, so the launch was refused`. The status of the `srt` provider names an entry for which every launch is refused (a pattern, a path without an end, one that reaches the data of the app, one that goes through a link of an agent), what to do, and the place of the setting: `isolation.options.extraWritePaths` in the `settings.json` of the profile.

     **Refusal before recording.** A launch looks its programs up as if its directories were already recorded and is recorded only when it goes ahead (`SrtEnvironment.processCommand`, `ContainerEnvironment.dockerCommand`, `LocalEnvironment.processCommand` with the Bash sandbox; `prepare` records only the Claude directory of the profile). The steps come in this order: the patterns are refused and the directories are followed, a replaced hook inbox and a directory that reaches the data of the app are refused (the second under `srt` and `container`), the programs are looked up, the links are judged, and the rows are written. The settings file of `srt` and the directories that a container launch makes come after the rows, so a launch that one of these steps refuses leaves no row, no settings file and none of these directories. The docker client itself is looked up at the end of a container launch, so a launch that finds none leaves its row. `HostTools.refuseHolding(directories, programs)` refuses the launch when its directories hold the only usable copy of a program that the app starts on the host: the CLI, the configured `srt` and `docker` (`configuredPrograms` in `defaultProviders.ts`), and `git`, `gh` and `node` (`HOST_PROGRAMS`), that is, a program that the app finds now and would no longer find with the directories excluded. The reason is fixed, `the directory of this session holds the <name> that the app starts outside any sandbox, where its agent could replace it, so the session was not started`, and the path goes to the detail; the launch leaves no row. A session in the home directory, which holds the pnpm `srt`, an nvm `node` or `~/.local/bin/claude`, is refused this way under `local` with the Bash sandbox. Under `srt` and `container` it is refused before that, because the home directory holds the data of the app; when the root of the app data lies elsewhere (`AGIDE_ROOT`), it is refused for the programs. So a quick session there never locks the profile out of its tools. A program that the directories hold while another copy exists elsewhere is no reason: the launch goes ahead, and from then on the app uses the other copy. For `srt` the lookup of `srt` and `node` itself also excludes the directories of the launch (`hostStart` with the launch directories as extras).

     **A row that cannot be written.** A launch is recorded with `AgentWritableRegistry.addForLaunch`, which judges the links of the launch (above) and then writes the rows at once, whatever an earlier failure says about when to retry. When the write throws (a locked or full database), the launch is refused with the fixed reason `the directories of this launch could not be written to the profile database, so it was not started; free disk space or end the program that holds the database, then start it again`, and the error of the database goes to the detail. The set in memory and the table do not change, so the refused directory is no row and a later retry does not write it. While the table cannot be read, no row can be written either, and the launch is refused with another fixed reason, `the directories that agents may write could not be read from the profile database, so this launch was not started; if the database stays unreadable, the isolation settings say what to do`, since freeing disk space or ending a program does not help there and the way out is the command in the provider status (Recovery); the next launch, once the database works, writes it. The launch paths of `srt`, `container` and `local` with the Bash sandbox call it, and so do the tool launches of `srt` and `container`, so a check whose checkout cannot be recorded ends `not_run` with that reason. A directory that the registry adds without a launch (the Claude directory, the directory of the inboxes, the options of the profile) is kept in memory and written at a later lookup. A launch whose directories lie below a row that is already written needs no write and goes ahead.

     **Each program of each list.** The refusal lists are `[srt, claude, git, gh, node, docker]` for `srt` (the configured docker client reaches it through `hostPrograms`), `[docker, git, gh, node, srt, claude]` for `container` and `[claude, git, gh, node, srt, docker]` for `local` with the Bash sandbox. `agentWritableRefusal.test.ts` plants the only copy of each program of each list in the directory of a launch, for each provider, once over the provider alone and once through the wiring of the profile (`createIsolationProviders`, `configuredPrograms`), and expects the fixed reason with that program's base name and no row; the mutation list drops each program from each list.

     **Stored sessions.** Every launch that a provider records writes its row when it goes ahead, so a stored session needs no row at a later start. The table has two versions. The first makes it; the second changes nothing in the database and stands for the one-time add of the working directories of the stored sessions. The store applies the first version in its constructor and leaves the second pending (`AgentWritableStore.storedAddDue`, true while the version table names no second version, which is the case for a database from a build without the table, for a database whose table an earlier build made without the add, and for a table that is missing although the version table names it). The session module then adds the working directories, when the profile records its launches at that start (`srt`, `container`, or `local` with the Bash sandbox on), and applies the second version once the registry holds every row (`AgentWritableRegistry.written`, `AgentWritableStore.finishStoredAdd`): the rows are written first and the version moves after, so a start that is cut off or a write that fails repeats the add at the next start and writes nothing twice. A stored directory is followed as it lies at that start: one that goes through a link outside the known rows is taken as the choice of the user, and one that goes through a link in them and out of the set adds nothing. The provider such a session ran under is unknown, so the profile at that start decides. Under `local` with the Bash sandbox off nothing is added, since that provider records nothing and a session in the home directory would otherwise stop its own lookup of the Claude CLI; the second version is applied at that start all the same, so the stored sessions of such a profile are never added, and a directory is recorded only by the launch that goes ahead after a later switch to `srt`, `container` or the Bash sandbox. A later start adds nothing, so a row that the user forgets stays forgotten, and a session that runs again is checked and recorded by its launch. A row that the user forgot with the command of an earlier build comes back at the first start with the second version, once.

     **Recovery.** A recorded directory can still hold the `srt`, the `node` or the Claude CLI that a launch needs: a row that a build before the eleventh pass wrote, the one-time add of the stored sessions, or a program installed into a recorded directory later. When a recorded directory that the profile does not name at that moment holds one, the provider status says `The sandbox runtime (srt) lies in a directory that an earlier agent launch made writable (such as the home directory)` (or the same for `node` and the Claude CLI), and its `fix` names the directories and the command that forgets them after the user checked that they hold nothing an agent wrote: quit the app and run `sqlite3 '<profile data>/app.db' 'DELETE FROM agent_writable_directories WHERE path IN ('\''<directory>'\'')'`. The database path and the statement are each one word in single quotes for the shell (a single quote inside is written `'\''`), so an interactive zsh or bash expands nothing, `!` included; a test runs the command through `/bin/sh` and through an interactive zsh and bash on a terminal with directory names that hold `!`, a single quote, a space, `$` and a backtick. No start adds a forgotten row back. A row that ends in `/**` counts as its directory, and the command names the text of the row. The same command is the way out for a link in the place of a recorded directory ("The way out of that refusal", above). A check that cannot start for that reason ends `not_run` with the fixed text of item 4 and writes the directories and the command to its log. The app has no command that forgets a directory: the forgetting has to happen while no profile process holds the set in memory, and a user who runs it should first look at what the directory holds; a command in the app would need a confirmation dialog in the settings pane and a restart of the profile process, which this slice does not build. Rows of directories that a forgotten row contained come back into memory at the next start, and the status names the next one that holds a tool.

     A table that stays unreadable (a column of another build, a damaged file) fails closed: only the fixed directories are searched, so the provider statuses of `srt`, `container` and `local` say `... was not found: the directories that agents may write could not be read from the profile database, so only the system and install directories are searched`. The `fix` is `The app reads the profile database again after a short wait; the log of the app names the error of the database.` and, when the memory names a command, ` If it stays unreadable, quit the app, check that no directory where an agent of this profile worked holds a program the app starts, and run: sqlite3 '<profile data>/app.db' 'DROP TABLE agent_writable_directories'. The app makes the table again at its next start.` (`HostTools.incompleteFix`, `AgentWritableStore.resetCommand`). The next start makes the table again, finds the table without its version and adds the working directories of the stored sessions once (above); the rows of earlier launches that are not a stored session are gone, which is why the `fix` text tells the user to check the directories first. A session or a check that the unread table stops ends with the cause and `if the database stays unreadable, the isolation settings say what to do`; the status in the settings holds the command. The `local` provider is held back by the unread table whatever its Bash sandbox says. Without the sandbox it records nothing, but it looks the Claude CLI up like the other providers look their programs up, and a directory that an earlier launch of another provider recorded may hold that CLI (the home directory, for `~/.local/bin/claude`); while the table is unread that row is unknown, so a lookup outside the fixed directories could start a CLI that an agent replaced. Its status and its refusal say the same cause and give the same command as those of `srt`.

     **Who can read the table.** No sandboxed agent or check may write the database. A check may not read it (the app root is in its `denyRead`). An `srt` session may not read the database file and its journal files (`app.db`, `app.db-wal`, `app.db-shm`, `app.db-journal`, in both spellings of their directory), nor those of any other profile: `buildSrtSettings` denies `profileDatabase` of `SrtProviderOptions` and the patterns `<app root>/profiles/*/data/app.db` with the three journal suffixes (`profilesDirectory`, in both spellings of the profiles directory; `srt` reads an entry with `*` as a glob in which `*` stands for one name, so a profile made after the launch is covered too). The directories of the other profiles are denied as a whole, since each holds credentials, settings, a Claude directory and tool files: `buildSrtSettings` puts the profiles directory (`profilesDirectory`, in both spellings) into `denyRead`, so a profile made after the launch is covered too, and the directory of the session's own profile (`profileDirectory` of `SrtProviderOptions`, `paths.dir` in the session module) into `allowRead`, which `srt` 0.0.83 applies after the denials: the own directory is readable again, while its database files stay denied by their own entries (probed on macOS with the real runtime: the own files and the hook inbox are readable and writable, the own `app.db` and the files, the listing and a later-made directory of another profile are not). A path of `extraDenyRead` that lies at or above the own profile directory (the profiles directory, the app root, a parent, the directory itself, in either spelling), and a pattern of it (an entry with a `*`, `?`, `[` or `]`, also a trailing `/**`) that matches the own directory or a directory above it, would be undone by that allowance, since `srt` applies `allowRead` after `denyRead`, re-emits only the denials strictly below an allowed directory, and re-emits a pattern after the allowances that it does not cover; `buildSrtSettings` leaves the own directory out of `allowRead` then, and the denial of the user holds as it did before the allowance existed. A pattern is read as widely as it may be (a run of `*`, and the slash after two or more of them, for any run of characters, a `?` or a set for one character, and a bracket span that spells no set, such as a reversed range, as its brackets around a pattern of its inside, where `srt` also reads a `*` or `?` as a wildcard), so a doubt about what a pattern covers counts it as covering: a pattern with more runs of `*` than `MAX_STAR_RUNS` allows is not matched, since matching it can take seconds on a long path, and counts as covering. On Linux `srt` expands a pattern of `extraDenyRead` through the links it meets in the part a wildcard stands for, so a pattern that reaches the own directory only through a link (`~/links/*`, where `~/links/agide` points at the app root) is followed by `srt` and not by `denies`, which compares the pattern with the spellings of the own directory and does not walk links; on macOS the sandbox matches the real location and the case does not arise. A denial below the own directory, and a pattern that matches only paths below it or beside it (another profile with the same beginning of the name, the data directories of every profile), stays in force beside the allowance. The rest of the own profile directory stays readable, since the session writes its hook inbox in the data directory there and reads its session files and the Claude directory; a real-`srt` test reads another profile's Claude directory, tool file and definition and a profile made after the launch, the own database, and the own Claude directory and definition, and writes the inbox. A check needs no such rule: it denies the whole app root, the directories of every profile included (`checkDenyRead`). A `container` session does not mount the data directory. Under `local` an agent reads what the user can.

     A claude that lies below the Claude configuration directory of the profile (`~/.claude/local` for the default login) is refused as the CLI of a host-side call; install it elsewhere. Under `local` without the Bash sandbox an agent writes whatever the user can, no set can exclude that, and the review is advisory (section 17).
  7. **Audit of the spawn sites** (a text search over `src/core`, `src/main` and `src/preload` for `execFile`, `execFileSync`, `spawn`, `spawnSync`, `exec`, `fork` and `child_process`; the guard test repeats the scan):

     | Site | Program | Decision |
     |---|---|---|
     | `hostTools.ts` | every program of the app | the module: `systemExecFile`, `systemExecFileSync`, `HostTools.execFile`, `execFileBuffer`, `run` |
     | `SrtProvider.ts` (`check`, `srtToolCommand`, `processCommand`), `checkEnvironment.ts` | `srt`, `node` | `HostTools.find`, `launch`, `refuseHidden` with the set of the provider |
     | `ContainerProvider.ts` (`check`, `removeOrphans`, `terminate`, `dockerCommand`, `toolCommand`) | `docker` | `HostTools`, trusted PATH, working directory `/var/empty` |
     | `LocalProvider.ts` | `claude` | `HostTools.require` with the workspace and the working directory excluded |
     | `guardedGit.ts` (`execGit`), `GitMerger.ts` (`runGit`), `tasks/exec.ts` (`execFileNoShell`, which `swarm/workspace/git.ts`, `GitWorkingDirectoryManager.ts` and `GhPullRequestReader.ts` call), `profile/claudeLogin.ts` | `git`, `gh`, `claude` | the shared `hostTools()` |
     | `CheckClones.ts` (`cloneWithCp`, `filesystemOf`, `removeTree`) | `cp`, `df`, `chmod` | `systemExecFile` |
     | `ProcessSweep.ts`, `PersistentSwarmManager.ts` (`commandLine`) | `ps`, `lsof` | `systemExecFile`, `systemExecFileSync` |
     | `main/modules/browser.ts`, `main/browser/openInChrome.ts` | `open` | `systemExecFile('open', ...)` |
     | `PtySessionService.ts`, `StreamAgentRuntime.ts`, `runProcess.ts` | the file of a `PtyCommand` | an absolute file by `requireAbsoluteFile`, found by the provider through the module (`srt`, `docker`, `claude`) or a fixed path (`/bin/sh` of the launcher) |
     | `main/profileLauncher.ts` | the app itself | `process.execPath`, absolute |
     | `signalTable.ts` | `/bin/sh` | a fixed absolute path |
     | `ptyHarness.ts`, `isolationProviderContract.ts`, `testRuntimes.ts`, `gitFixtures.ts`, `testRig.ts`, `tasks/fixtures/gitRepo.ts`, `fakeSrt.ts` and the `.mjs` stand-ins of `claude` and a child process below `fixtures/` | test support | not code of the app; each has its own entry and reason in the allow-list of the guard |

     `hostToolsGuard.test.ts` reads the non-test sources (TypeScript including `.mts` and `.cts`, `.mjs`, `.js` and `.cjs`; the stand-in programs of the tests are listed as fixtures) and fails when a file outside this list refers to `child_process` or `node-pty`, when a listed file starts a program with another first argument than the list names, when a spawner is taken as a value (an alias by assignment, `promisify(execFile)`, `.call`, `.apply`, `.bind`, an optional call, a destructuring or an index of the namespace, the namespace handed on), when `require` or `import()` loads `child_process` or `node-pty` or a module by a computed name, when `process.getBuiltinModule`, `createRequire`, `module.require` or `process.mainModule` appears or a method named `require` loads `child_process`, when a template with an interpolation names a module, when a file re-exports `child_process` or `node-pty` (`export { execFileSync as launch } from`, `export * from`), when `eval` or `Function` appears below `src/core` or `src/main`, when a call takes its program from `command.file` and `command` is not declared in the form the file's entry allows (the value an isolation provider returned, or a parameter of the check type) or a member of `command` is changed (`command.file =`, `Object.assign`, `Reflect.set`), or when a file other than the wiring builds or passes on the class `HostTools` (`new HostTools`, `new (HostTools)`, an alias, an argument, `Reflect.construct`, a subclass, a `return`). In a file whose entry allows a spawn of `command.file` it also fails for a parameter of that name without the type the entry allows (`list.forEach((command) => spawn(command.file))`, `command => …`, a method `run(command)`), a bracket assignment (`command['file'] = …`), the command taken under another name (`const c = command`), and `Object['assign'](command, …)`. In any file it fails for `module.constructor._load`, `process.binding`, `process._linkedBinding`, `process.execve`, a `Worker` of `worker_threads` started with `eval`, an import of `node:vm`, and `new` on the `.constructor` of another object. Outside the wiring files `HostTools` may be imported as a type only (`import type`, or a `type` specifier), so TypeScript itself refuses the class in any position of a value (an object literal, an arrow that returns it, a conditional); the guard flags an import of the value, a member of a namespace or module (`tools.HostTools`, `tools['HostTools']`), a destructuring (`const { HostTools } = await import(...)`) and `typeof HostTools`, as well as any `.constructor` or `['constructor']`, `Object.create` and `setPrototypeOf`. In a file whose entry allows a spawn of `command.file` it also fails for a compound assignment (`??=`, `||=`, `&&=`), a member assignment after `!` or through a cast in parentheses, `Object.setPrototypeOf(command, …)`, a destructuring pattern in a parameter that binds `command` and a `catch` binding of it. In any file it fails for every use of `process`, or of a name bound to it, that is not `process.<member>` with a member of the list in the test, a property key, or the operand of `typeof`. The list holds the members that report the state of the process (`argv`, `execArgv`, `execPath`, `env`, `cwd`, `platform`, `arch`, `version`, `versions`, `defaultApp`, `pid`, `ppid`, `getuid`, `getgid`, `geteuid`, `uptime`, `hrtime`, `memoryUsage`), the standard streams (`stdin`, `stdout`, `stderr`), the exit (`exit`, `exitCode`), the event and message methods (`on`, `once`, `off`, `send`, `emitWarning`, `nextTick`) and `kill`. None of them starts a program or loads code; `binding`, `_linkedBinding`, `dlopen`, `execve`, `chdir`, `abort`, `reallyExit`, `mainModule`, `getBuiltinModule` and `loadEnvFile` are not on it, and a test names them and flags each. The forms are `process` handed on as an argument, a value, an array element, a spread or a default, in parentheses, after `||`, `??` or in a conditional, returned by an arrow or a getter, given to `Object.assign`, `Object.getOwnPropertyDescriptor` or `Reflect`, or read through a member that is not on the list (`chdir`, `abort`, `binding`); a `require('node:process')` or `import('node:process')` counts as a use of `process` when it is called, indexed, read through a member off the list, in parentheses or handed on, and not when it is assigned to a name that the scan then follows. The scan reads strings before comments, so a `//` or a `/*` in a string hides no code, blanks strings and regular expressions, keeps what a template interpolates, reads the slash after `++`, `--` or a non-null `!` as a division and the slash after the head of an `if`, `while` or `for` or after `return`, `typeof`, `in`, `yield`, `of` (as the `of` of a loop, and not as a name) and similar keywords as the start of a regular expression, and leaves the rest of a line visible when a quote or a slash on it has no closing one. It also fails for `globalThis` or `global`, or a name bound to one, with a computed member that is not a plain name or a string (`globalThis['pro' + 'cess']`, `global[parts.join('')]`), with a `Reflect` call on it (`Reflect.get(globalThis, name)`) and with a destructuring that takes `process` from it (`const { process: p } = globalThis`), and for `process.dlopen`, a computed member of `process`, a destructuring of `process` (also a nested or an array pattern), a `Reflect` call on `process` and a `Worker` started from a `data:` URL, and the same for a name bound to `process`: `globalThis.process`, `global.process` and `globalThis['process']` read as `process`; an alias by assignment (`const p = process`, `p = process` later, a typed one, an alias of an alias), the default or namespace import of `node:process` and a name assigned a `require` or `import()` of it; a destructuring of the module loaded by `import()` or `require`; and a named import of `binding`, `_linkedBinding`, `execve` or `dlopen` from `node:process`. It also flags each form it exists to stop in a sample source, and the mutation list repeats them on the real sources, so it cannot pass vacuously. A scan of the text cannot be complete: it stops the spellings that code written by accident has, not a determined author (a plain name as the member of `globalThis` or `global`, which holds the name of `process` built from parts, passes: `(globalThis as Record<string, unknown>)[KEY]` is the test seam of `main/index.ts`, `main/desktop.ts`, `main/modules/access.ts` and `main/modules/extensions.ts`; a function that hands out a builder's value under another name, `Object.entries(globalThis)`, `Object.getOwnPropertyDescriptor(globalThis, name)` with a built name, an alias of `globalThis` through a conditional expression (`const g = flag ? globalThis : undefined`), a member of `window` in the preload, `(0, require)(...)`, `const r = require; r('node:process')` and other forms pass), and the independent review of each change is the check for a deliberate one.
  8. **The program of the sandbox is an absolute file, and the program inside keeps the profile's PATH.** The launcher shell inside sets the PATH of the profile from its carrier (item 3) and behaves as before: a relative entry there resolves in the checkout inside the sandbox, which confines what it finds. The entries of `srt` that are anchored at its working directory (the dangerous files, `.git/hooks`, `.git/config`) apply to `/var/empty` for a check and to the workspace for an agent session. A check checkout is a git worktree whose `.git` is a file, the shared hooks and configuration are outside the writable paths, and the checkout is removed after the run.
  9. **What the rules do not cover.** The registry holds what the app knows: a directory that an agent of another profile process or a program outside the app made writable, a directory that a user gave write access to after the launch, a program that an agent planted in a directory of the set and that stands in an entry of the app PATH before the first launch of a session there (a session outside the task base is added at its first launch and stays in the table), and a directory of a session that was closed before the build with the table ran (no row was written for it). The registry knows a link of an agent only by the set, so a link that an agent planted before the set holds its place passes as a choice of the user: one that is there when a new profile database learns the directory for the first time, one on the way of a stored session at the one-time add, and one that an agent of another profile made, whose launch directories stand in the database of that profile only. The check of a review runs without the registry: its checkout and the directories beside it may be no links and may not reach the data of the app, while a link above them that leads elsewhere is not judged. Between the check of a directory and the start of the program a link can take its place. Under `srt` it opens nothing, since the settings hold the real path that was checked (probed with the real runtime). Docker finds the source of a mount by its name when it makes the mount, so a container can get the end of a link that appears after the check. `local` with the Bash sandbox starts the CLI in the directory by its name, so the CLI follows such a link. `local` with the Bash sandbox also has no guard of the app data: the Bash sandbox opens the whole working directory, so an agent of a session in a directory that holds the app data can write it. The places that `srt` opens by itself (the last row of the table of item 6) are not compared with the root of the app data, which matters only for a root below one of them; a link that an agent puts in the place of `~/.npm/_logs` or `~/.claude/debug` opens nothing at its end (probed with the real runtime). On a volume that tells the letter case apart, a link of the user whose place differs from a directory of the set by the case of a letter only counts as one of an agent, and a launch through it out of the set is refused. A changed option of the profile and a directory of the set that is replaced by a link apply at the next turn of the event loop, not inside the turn in which they change. The launches of the `local` provider without the Bash sandbox are not recorded, and the check of such a profile runs unconfined (item 6); a session that ran while the Bash sandbox was off may have written anywhere the user can, which turning it on later does not cover. The sessions that an earlier build stored are added once, at the first start with the second version of the table, and only when the profile then uses `srt`, `container` or `local` with the Bash sandbox on; when it uses `local` with the Bash sandbox off at that start, they are never added. A launch whose directories hold one copy of a host program while another exists elsewhere goes ahead, and from then on the app uses the other copy; only a launch that holds the only copy is refused. The configured programs that a launch checks are those of the profile at the time of the launch. While the table cannot be read, a program outside the fixed directories is not used, which can make a provider unusable until the database is readable again, the `local` provider included, and the status names the command that makes the table anew. A launch whose row cannot be written is refused; a directory that the registry adds without a launch and whose write keeps failing until the profile process ends is excluded for that run only. The size limit of 16 KiB for a shim line and the shell lookups of the shim (`uname`, `dirname`, `sed`, `readlink`) are by directory only. An `extraWritePaths` entry that contains the real directory of `srt`, of its package, of `node`, `git` or `docker` is not refused when the options are saved: `extraWritePaths` is not an input of `isolation_set_provider` (only a hand edit of the profile settings sets it) and the settings store keeps `isolation.options` as unvalidated data, so there is no seam; the provider check that `isolation_set_provider` runs before it saves a choice does refuse an `srt` whose file or code lies in the set, and a launch with such a set fails closed with the fixed reason. Also: Programs that the CLI starts itself look their names up on the PATH of the session: the hook script of a session (`mktemp`, `cat`, `mv`), `git`, `rg`. Under `srt` and `container` that happens inside the confinement; under `local` it is the PATH of the profile with the rights of the user, and a relative entry there resolves in the workspace. The script cannot name absolute paths, since the image of the container provider has its own layout. Under `local` without the Bash sandbox nothing confines an agent at all (section 17).
- **Cache clones.** A confined check never writes a real directory, and no directory is shared between runs. Every run, the checkpoint run and the base run alike, gets a directory of its own, `<task base>/review-check-caches/<profile id>/<run id>`, on the volume of the real caches. It holds APFS clones (`clonefile`, through `cp -c`) of the cache subtrees of the tools the run needs, and each tool is pointed at its clone through its own variable. The directory is removed when the run ends, after a pass, a failure, a timeout and a cancel, and the clone directories that a killed app left are removed when the review module starts. A swarm that is removed while a check runs does not matter: the clone belongs to the run, not to the swarm. What a run writes (an `.npmrc` with `script-shell`, a tool shim, a changed archive) stays in its clone, so it cannot make the base run fail, reach a later capture or change the real caches, and the stored base result no longer depends on a cache that code of an agent can reach. The clone is made from the real caches, which a check never writes (`srt` denies writes there), so every run starts from the same pristine state. `HOME` stays the real home directory and stays readable, so toolchains below it are found and stay read-only: rustup toolchains (`RUSTUP_HOME` and the `~/.cargo/bin` shims on `PATH` untouched), JDKs, sdkman, nvm, pyenv and Homebrew are used where they are and are never cloned. Only cache subtrees are cloned: making and removing a clone each take seconds for tens of thousands of files, so a whole Cargo home or Gradle wrapper directory (over a hundred thousand files) would add tens of seconds to every run. A process that leaves the process group of the check (a build daemon) keeps only the write rights of its own run; the processes a run leaves are ended by the sweep of the next bullet, before any directory of the run is removed. If a process still keeps files in a directory while it is removed, the check is not failed for it and the sweep at the next start removes what stayed.
- **Processes a run leaves behind.** A process group kill does not reach a process that called `setsid`, and under `srt` such a process keeps the write rights of its run, can bind a loopback port and can outlive the run. Through a port or a socket it could make a later run fail with `Address already in use`. So every run carries `AGIDE_CHECK_RUN=<run id>` and `AGIDE_CHECK_OWNER=<app pid>` in its environment (set after everything else, so neither the policy nor the profile can replace them; both are public values), and the app, running outside the sandbox (`core/review/capture/ProcessSweep.ts`), (a) ends the processes of a run in the `finally` block of the run (after a pass, a failure, a timeout and a cancel), before the checkout, the temporary directory and the clones are removed, and (b) ends the processes of earlier runs of this app, or of an app that is gone, when a run starts, leaving the runs in flight alone. It lists the processes with `ps -axwwE` (the environment follows the command) and the working directories with `lsof -a -d cwd` (`-a` makes `lsof` list the working directories of the pids asked for and not of every process), attributes a process to a run by the marker or by a working directory inside the run's checkout, its `-tmp` directory or its clone directory, reads the attribution of the one pid again right before the kill (a pid can be reused between the listing and the signal), sends SIGKILL to the process and to its process group (never to the app, its group or pid 1) and looks again for a few rounds, since a dying process can have forked. A sweep has a time limit of 30 s, so a run with very many survivors cannot hold the check slot for minutes; what is not ended in time is reported as remaining, and the run counts as one with survivors. The count and the program names, not arguments or environment, go into the log of the check and into the head of its output tail, so they are in the evidence of `check.failed`. Consequences for the base result: a base run whose end sweep found processes or could not list ends `not_run`, so a green result is never stored from it and it is not read as red; a base run whose start sweep found processes of an earlier run ends `not_run` with the reason; a run whose start sweep cannot list ends `not_run`. A checkpoint run goes on in each case and the note is in its log; its failure is `check.failed` whatever the sweep found. The working directory covers what the marker cannot: macOS hides the environment of a process whose image is a protected system program (`/bin/sh`, `/bin/sleep`), so a daemon that executes one is attributed only by a working directory inside the run's directories; when the marker and the working directory name different runs, the run of the directory stands and the process has no owner, so a forged marker does not replace a directory attribution (the owner in a marker cannot be verified, so a forged marker alone still keeps a process out of the start sweep) (probe of 2026-11-22: `ps -E` shows the environment of `python3` and `node` processes and none of `/bin/sh` and `/bin/sleep`). A reason for a check that passes and leaves processes behind was weighed and not added: the catalogue would need a field in the check record for it; the note is in the log.
  The sweep is resource hygiene and no security boundary. It ends what a run leaves, and in the common case it keeps the comparison with the base correct. Both channels of attribution are under the control of the code in the check: a double-forked daemon that executes a program with an empty environment and changes its directory to `/` is found by neither, holds a port and makes the next base run fail (real `srt` 0.0.83, 2026-11-22: a Python daemon that executes `python3` with an empty environment, and one that executes `/usr/bin/nc -l`; a forged `AGIDE_CHECK_RUN` together with a live `AGIDE_CHECK_OWNER` keeps a process out of the start sweep too). The user's rule of 2026-11-22 closes the question without an airtight attribution: the base check must be green, so a red base is a broken precondition of the project and no state that lowers a rung (see "Base comparison"). Code in the check can still make the base run red (a hidden survivor, a port, a shared resource), but the consequence is rung C and one alert for the base, never a lower rung, so the survivor attack gains nothing. Where the base run happens decides what a survivor can reach: the base run is a job that the swarm requests before its first agent launches, ahead of every queued checkpoint run, so with a free check slot it runs before any code of the swarm's agents and no checkpoint run of the swarm has left a survivor yet. The checks of other swarms in the profile and the sessions of the agents, which start at the same time outside the sandbox of the check, can disturb it: a run they disturb reads red, the confirm run repeats it, and "Run base again" repeats it for the user. The base job that follows a merge runs merged agent code that a review accepted, so the window is not narrowed there (0045 sections 3.1 and 3.2).
  Known open path, not built: attribute by the sandbox, which a process cannot drop. Each run's `srt` settings would deny the read of a per-run sentinel file, and one more sentinel shared by all checks of the profile; a small helper built for the host would call `sandbox_check(pid, "file-read-data", SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT, <sentinel>)` for every pid of the user from outside the sandbox (probe on this host: denied for both escaped survivors above, not for the test worker, Finder or a plain `sleep`; the function is variadic, so Python `ctypes` cannot call it on arm64). Every match would be ended with its run, and a base run would end `not_run` while a process holds the profile sentinel outside a live run. `launchctl submit` and `open -a` both fail inside `srt` (verified on this host), so launchd and LaunchServices are refused and give a survivor no unsandboxed escape. The path is not built because a hidden survivor gains nothing under the base rule; it would only keep the comparison correct in more cases.
- **Tool table.** `core/review/capture/cacheTools.ts` holds one entry per tool: which real subtrees are cloned, which variables point the tool at the clone. A run clones the tools that its commands name or that marker files at the root of its checkout (and one directory below) point to; the other tools get no clone. Each entry except Go was run against the real tool under the real `srt` (`ProcessCheckExecutor.srt.test.ts`):

  | Tool | Cloned from the real home | Pointed at the clone with |
  |---|---|---|
  | Gradle | `caches/modules-2` of the Gradle user home, and the one `wrapper/dists/<distribution>` directory that `gradle/wrapper/gradle-wrapper.properties` of the checkout names | `GRADLE_USER_HOME`, and `GRADLE_OPTS=-Dorg.gradle.daemon=false` (a daemon would outlive the process group of the check); the entry also asks for loopback binding (lock socket) |
  | Maven | `~/.m2/repository` | `-Dmaven.repo.local` in `MAVEN_OPTS` (appended to what the policy lists) |
  | Cargo | `registry/cache` and `registry/index` of the Cargo home | `CARGO_HOME` |
  | npm | `_cacache` of the npm cache | `npm_config_cache` |
  | pnpm | the store (`~/Library/pnpm/store` on macOS, or `PNPM_HOME/store`, or `store-dir`) and the metadata cache | `pnpm_config_store_dir` and `pnpm_config_cache_dir`, and the `npm_config_` names of the older versions: pnpm 11 ignores `npm_config_store_dir` and checks even a frozen lock file against the metadata cache |
  | pip | the pip cache | `PIP_CACHE_DIR` |
  | uv | the uv cache | `UV_CACHE_DIR` |
  | Go | the module cache and the build cache | `GOMODCACHE` and `GOCACHE` (not installed here: the entry follows the documentation and its unit test only) |

  The Gradle wrapper takes a lock file inside its distribution directory, so a read-only link to the real `wrapper/dists` fails (`gradlew` stops with `Operation not permitted` on the `.lck` file under `srt`); the one distribution that the project names is cloned instead, and the wrapper finds it there. Yarn is not in the table and gets no redirection. A tool that is not in the table gets no redirection, and a write it needs below the real home is refused by `srt` and ends the run `not_run` with the sandbox reason. `settings.xml`, `settings-security.xml`, `gradle.properties`, `config.toml`, the Develocity keys, `.npmrc` and the other files of `EXCLUDED_FILES` are never cloned and never pointed at; the tools read the ones in the real home in place, read-only.
- **What a clone holds.** After `cp` the clone is walked once and everything that must not be there is removed before the tool starts: links (a link inside a clone could lead to a real directory), special files, and the names of the credential list (`settings.xml`, `settings-security.xml`, `gradle.properties`, `credentials`, `credentials.toml`, `config.toml`, `keys.properties`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.netrc`, `.pypirc`, `.git-credentials`, and the directories `.ssh`, `.gnupg`, `develocity`, `enterprise`). The names count in every letter case. A directory with the name of a credential file stays (Go packages are named `credentials`), unless a read denial matches it. What the read denials match below the cache is removed in the same walk. `cp -c` clones files, so a hard link in the real tree becomes a file of its own and a write to the clone cannot reach the real inode (the pnpm store hard-links into projects).
- **When no clone can be made.** `cp -c` copies when it cannot clone, and it copies across a mount point below the cache root as well, so the walk that counts the files compares the device of every directory with the device of the cache root and a mount point below it ends the run `not_run`; the app also first checks that the source and the clone directory are on one volume and, on macOS, that the volume is APFS; otherwise the run ends `not_run` with the reason. The volume is the filesystem that `df -P` names for each path, together with `st_dev`: on macOS the sealed system volume and the data volume report the same `st_dev` while `clonefile` fails between them with `EXDEV` (a cache on `/usr/share/man` passed the `st_dev` test and was copied). A subtree of more than 200,000 files and a run whose clones take more than 120 s end `not_run` too. There is no copy and no shared cache instead, and a clone cancelled with its check ends `not_run`.
- **Reads.** `srt` allows reads everywhere that are not denied, so the check gets the `denyRead` entries of the agent's own session (the `extraDenyRead` of the isolation options), the app root (the directory that holds `profiles/` and `registry/`: the data directories with the review stores, patches and check logs, the `tools` directories with the tool credentials and the `claude` directories of every profile, and the registry), the app's logs and crash dumps, the Claude configuration of the profile that runs the check (for the default login `~/.claude` and `~/.claude.json`, outside the app root, where the transcripts of the agents and reviewers are; a profile with its own directory has it below the app root already), and the credential locations of the real home (`.ssh`, `.gnupg`, `.aws`, `.netrc`, `.git-credentials`, `.pypirc`, `.config/gh`, `.docker/config.json`). Files that tools read by default (`~/.npmrc`, `~/.m2/settings.xml`, `~/.gradle/gradle.properties`) stay readable. On macOS sandboxed code can read the arguments and the environment of every process of the same user (`sysctl KERN_PROCARGS2`; no Seatbelt rule blocks it, probe P44), so the check environment carries no credential of the user and nothing secret goes into the arguments or environment of any process of the check. What `srt` adds to the environment (`CLOUDSDK_PROXY_USERNAME`, `CLOUDSDK_PROXY_PASSWORD`, `HTTP_PROXY` with user information) only authenticates to the run's own local proxy and is random for each run. The checkout, the clones and the temporary directory of a run live below the task base, not below the app root. Network access stays what `check.network` says, except for loopback (next bullet).
- **Loopback.** `srt` cannot allow a bind without allowing connections. Its Seatbelt profile pairs `allowLocalBinding` with `(allow network-outbound (remote ip "localhost:*"))` (`generateSandboxProfile` in `macos-sandbox-utils.js`), and no settings key separates them. `deniedDomains` does not apply to a direct loopback connect either. Probed on this host with real `srt` 0.0.83 on 2026-11-22: a connect to a TCP server of the test process was reached with `allowLocalBinding` true, also with `deniedDomains` holding `127.0.0.1`, `localhost` and `*`, and was refused with `EPERM` when it was false; a bind was refused with `EPERM` when it was false; Unix socket connects such as the Docker socket stay refused either way. So `buildToolSrtSettings` sets `allowLocalBinding` to false, and to true only for a launch with `loopback: true`, which the executor sets when a program of a command of the policy is a tool whose entry has `loopback: true` (Gradle, for its lock socket: `gradle` or `gradlew` as the program of `check.command` or `check.setup`, or as the first word of a command of a `sh -c` script, after `env`, its options (`-i`, `-u NAME`, `-P DIR`, `-S`, `--`, `-`), assignments, `exec`, `command`, `time`, `nohup` and the shell keywords `if`, `then`, `else`, `elif`, `fi`, `while`, `until`, `do`, `done`, `esac`, `!`, `{` and `}`; `commandPrograms` in `cacheTools.ts`). `commandPrograms` reads the words of the base policy only, never the checkout, and does not see quoting: a quoted word that looks like a command, as in `sh -c 'echo "a; gradle"'`, counts as one, which opens loopback for a command the policy itself wrote; the string of `env -S` is not read, so such a Gradle check stays without loopback and ends `not_run`. Only those program words decide. A word among the arguments does not (`npm run test:gradle`, `sh -c 'echo skip gradle'`, `node scripts/gradle` and `mvn -Dgradle=no test` leave loopback off), and the marker files of the checkout do not: they come from the checkpoint, which the agent wrote, and an empty `tools/build.gradle` would otherwise open every loopback service of the host to its own check while the base run had none. The marker files still select the caches that are cloned, which is harmless. What stays reachable when it is set: every TCP service the host runs on 127.0.0.1 (databases, development servers, the app's MCP server, which needs a token for each session), also under `check.network: none`; a survivor can stand in for a service that a base test talks to and turn a red base green, which lowers no rung. A check whose commands start no such tool and that starts a server of its own, or connects to one, is refused with `EPERM` on bind and connect; the output matches the sandbox pattern and the run ends `not_run` with the sandbox reason. A script that runs Gradle inside (`./run-tests.sh`) is such a check too, until the policy names `gradlew` in its command. Real-`srt` tests: a connect to a loopback server of the test process and a bind are refused for an npm project, the connect is refused for an npm project whose checkpoint adds a `tools/build.gradle`, and it is reached when the program of the command is `./gradlew`.
- **Environment.** Built by the app from a list of names, not inherited: the profile environment is a copy of the environment of the app, so a name that is not listed does not reach the check. The list holds `PATH`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `TERM`, `TZ`, `NO_COLOR`, the toolchain homes (`JAVA_HOME`, `JDK_HOME`, `MAVEN_HOME`, `M2_HOME`, `GRADLE_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`, `GOROOT`, `PYENV_ROOT`, `PYENV_VERSION`, `ASDF_DIR`, `ASDF_DATA_DIR`, `VOLTA_HOME`, `NVM_DIR`, `NVM_BIN`, `NVM_INC`, `NVM_CD_FLAGS`) and the prefixes `LC_`, `SDKMAN_` and `HOMEBREW_`; `HOME` is the real home directory; `CI=1`; the names listed in `check.env` are copied from the profile environment. `CLAUDE_CODE*`, `ANTHROPIC_*`, `GH_*`, `GITHUB_*`, `AWS_*` (every rule compares the upper-cased name, so `aws_access_key_id` is dropped like `AWS_ACCESS_KEY_ID`), names that equal or end in `TOKEN`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `SECRET`, `APIKEY`, `_KEY`, `HEADER`, `JWT` or `_PW`, names with `AUTH`, `AUTHORIZATION` or `OAUTH` as a whole word between underscores (`SSH_AUTH_SOCK`, `NPM_CONFIG_AUTH`, `NVM_AUTH_HEADER`; `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` are no match and pass when `check.env` lists them) and names that contain `CREDENTIAL` are dropped whatever lists them, the log of the run says which names of `check.env` were dropped, and the variables that mark the run and point tools at their clones are set last.
- **Network.** `check.network`: `none` (default) or `development` (the `DEVELOPMENT_HOSTS` of the srt provider). Under `local` without a sandbox nothing enforces it, and the check result says so.
- **Timeout.** `check.timeoutSeconds` (default 600, range 10 to 3,600), counted for setup and command together; at the limit the process group gets SIGTERM, then SIGKILL after 5 s.
- **Output cap.** stdout and stderr interleaved into one log file, keeping the first 64 KiB and the last 960 KiB; `truncated` set when bytes were dropped; the last 8,000 characters as `output_tail`. Check output is untrusted text (agent-written code produced it) and is shown as plain text.
- **Concurrency.** `review.maxConcurrentChecks` (profile setting, default 1); checks wait in a queue ordered by capture time. A base run takes the next free slot ahead of every queued checkpoint run (0045 section 3.1).
- **Outcomes.** A pass is the check command's own exit with status 0; any other exit of the command, and any end by a signal that the app did not send, is `failed`; the limit is `timed_out`; no command, no isolation, a spawn error, a clone that could not be made, a setup that exits non-zero (the command never ran, so the code was not tested) and a failure whose output shows an environment problem are `not_run` with their reason, whose text holds nothing from the check: the reviewer prompt gives `notRunReason` as the app's measurement, so the line that matched stays in the output tail, which the card and the reviewer prompt show as untrusted output. The environment patterns are data in `core/review/capture/environmentErrors.ts`, matched without regard to case against the tail of the output: a toolchain that was not found (`rustup could not choose a version`, `command not found`, a shell or `env` line ending in `No such file or directory` or `not found`, `spawn <program> ENOENT`, `executable file not found`, `Unable to locate a Java Runtime`, `no 'java' command could be found`, `JAVA_HOME is set to an invalid directory`, Maven's `JAVA_HOME environment variable is not defined correctly`, a pyenv version that is not installed, an nvm version that is not yet installed), a Gradle or Maven resolution failure (`Could not resolve all files|dependencies|artifacts for configuration`, `Could not resolve dependencies for project`, `Could not resolve <group>:<artifact>:<version>`, `Could not GET <url>`; the bare words are no match, since a bundler prints `Could not resolve "./x"` and Spring `Could not resolve placeholder` for a defect of the code, and Gradle prints `Could not get unknown property`), the refusal of the sandbox proxy (`CONNECT tunnel failed, response 403` or `401`, `Connection blocked by network allowlist`) and, under a confining provider only, the sandbox denials (`EPERM`, `EROFS`, `Operation not permitted`, `Read-only file system`) end the run `not_run` at once. A real failure whose output holds such a word reads as `not_run` (rung C) and goes to a person; no environment problem reads as a failure of the code, which would be sent back. Words that a failing test prints as well (`Connection refused`, `ECONNREFUSED`, `UnknownHost`, `ENOTFOUND`, `EAI_AGAIN`, `Temporary failure in name resolution`, `network is unreachable`, a 401 or 403 named as an HTTP status or on a line that names a proxy, `Unauthorized`, `Forbidden`; `needsBase` in the table) decide nothing alone: the failure stays `failed`, so it is sent back automatically, unless the base run fails with the same pattern, which means the environment is broken for both; then both runs end `not_run` and the reason says that the base commit fails the same way. A stored base failure that holds such a word is not reused; the base runs again. A sandbox denial stays immediate: a check that tries a write the sandbox refuses is for a person, and the card shows the line. A `not_run` checkpoint has no base run, so a broken environment is never read as a failure the base shows too; a base run that matches a strong pattern ends `not_run`, and the checkpoint failure then stands as `check.failed`. Two kinds of legitimate check read differently than they may be expected to. A bash check that cleans up with `trap 'kill 0' EXIT`, or a Node runner that calls `process.kill(0, 'SIGTERM')` before it exits 0, used to read as `passed` under `srt`, because `srt` reports a death by SIGTERM as 0; it now reads `failed` with status 143, as it does outside `srt`, where plain bash also ends by SIGTERM, so a user of the `srt` provider sees a new failure for such a check. An exit status is taken modulo 256 by the kernel, so `exit 256` or `process.exit(256)` is status 0 and reads as `passed`; this includes a runner that exits with the number of its failures. Wrapping the command does not help, since the status is cut before the wrapper reads it: a runner has to clamp its own status, and a check command should end with 0 for success and 1 for failure (`cmd || exit 1` makes every non-zero status from 1 to 255 into 1). With a report source in the policy the status stays what decides: a run that exits 0 is `passed` and gets `check.no_tests` when it executed fewer tests than `check.minTests` and the base ran at least that many, or `check.report_missing` when it wrote no readable report where the base did, and a run that exits non-zero is never made a pass by a report (0045 sections 3.3 and 3.8).
- **Exit status under `srt` and outside it.** The status that comes out of `srt` is not always the program's, and Node does not always say how a program ended. `srt` 0.0.83 forwards SIGINT and SIGTERM to its program and exits 0 when the program ends by either (`onCommandExit` in `dist/cli.js`; any other named signal gives status 1). Node reports a death by a signal that it has no name for, SIGEMT (7) on macOS, as exit code 0 with no signal, and `srt` is a Node program, so `onCommandExit` gets code 0 and calls `process.exit(0)`; the app's own `runProcess` reads the same pair for a plain check, with no `srt` involved. A failing check that prints its failure and then signals itself, its process group or its parent shell would read as `passed`, and so would a merged agent checkpoint that does it, which later becomes a base. The check therefore always runs under a launcher (`core/isolation/statusLauncher.ts`), under `srt` and as a plain process alike: `/bin/sh -c 'trap : 1 2 3 4 5 6 7 8 10 11 12 13 14 15 24 25 26 27 30 31; [ "$#" -gt 0 ] || exit 2; case "$1" in *=*) <refuse>;; esac; /usr/bin/env -- "$@"; status=$?; exit "$status"' check-launcher <argv>`, and under `srt` that is the argv after `--`, with `cd -- "$1" || exit 2; shift` into the checkout and the list of names of the route (`AGIDE_INSIDE_NAMES=…`, item 3 of "Host-side programs") taken before the test for a program, and the program starts through a subshell that exports the variables of the profile and then becomes `/usr/bin/env -- "$@"`. The launcher shell handles with a no-op command every signal of macOS that a process can catch and whose default action ends it: HUP INT QUIT ILL TRAP ABRT EMT FPE BUS SEGV SYS PIPE ALRM TERM XCPU XFSZ VTALRM PROF USR1 USR2, selected by number because names differ between shells and platforms (`LAUNCHER_HANDLED_SIGNALS`, one constant). It leaves out the signals that are ignored by default (URG, CHLD, WINCH, INFO, CONT, IO) and SIGSTOP, which stops the process; TSTP, TTIN and TTOU are dropped for a check, whose process group is orphaned because it runs in its own session, so only SIGSTOP suspends a check (it ends as timed_out); SIGKILL and SIGSTOP cannot be caught. So only SIGKILL ends the launcher, and `srt` and Node then report SIGKILL by name, which reads as `failed`. The program starts through `/usr/bin/env --`, an external command, never as shell code of the launcher: with `.`, `source`, `eval` or `exec` as the first word of `check.command` or `check.setup` (a valid, unusual policy, which a merged policy change could add), the code of the checkpoint would otherwise run inside the launcher shell, where `trap - 7; kill -7 $$` clears the trap and ends it by SIGEMT, and `exec` replaces it, so Node reads exit 0 and the check is `passed`. `env` does not find a builtin (the program is then status 127 with `env: <word>: No such file or directory`, which the environment patterns read as a program that was not found), passes the status and the signals of the program on, and reads a word with `=` as an assignment, so a first word with `=` is refused with 127 and `command not found` before it reaches `env`, as a shell would not have found such a program either. The launcher runs the program as its child (it does not `exec` it), waits and exits with the program's status, which is 128 plus the number for a death by a signal, and 2 when there is no program. A handled signal goes back to its default action in the child, so the program still ends by SIGTERM; an ignored one (`trap ''`) would be inherited across `exec`, and the program could no longer end by it. A stopping signal suspends the check until the deadline of the app ends it; it has no status that reads as a pass. The app runs on macOS only: the numbers are those of macOS, and a port to Linux needs its own list, including the real-time signals 34 to 64, which Node cannot name either (dash also exits on `trap : EMT`, which is why the list is by number). Under `srt` a signal that the check sends to its process group or to its parent does not reach `srt`: the sandbox refuses it (`Operation not permitted`), so the processes that can be reached are the check's own, its group and the launcher. The timeout and the cancel of the app keep their meaning: `runProcess` decides them from its own flags before it reads a status. A program that ignores a signal and then exits 0 on its own is a pass, as it is without `srt`: code in the check can always exit 0, and a test that fails does not exit 0. A command that discovers no tests and exits 0 is `passed` by its status; where the policy reads a report it gets `check.no_tests` (the bullet "Test reports and the base check" below). Statuses measured with real `srt` 0.0.83 on macOS, each check printing a failure first and then running `sleep 1; exit 1`; the first rows are from 2026-11-22, the SIGEMT rows from 2026-11-23:

  | The check sends | Status without the launcher | Status with the launcher |
  |---|---|---|
  | SIGTERM to its process group or to itself | 0 | 143 |
  | SIGINT to its process group | 0 | 130 |
  | SIGHUP to its process group | 1 | 129 |
  | SIGQUIT to its process group | 1 | 131 |
  | SIGABRT to its process group | 1 | 134 |
  | SIGEMT to its process group or to itself | 0 | 135 |
  | SIGKILL to itself | 1 | 137 |
  | SIGKILL to its process group | 1 | 1 (the launcher dies and `srt` reports SIGKILL) |
  | any signal to its parent shell | refused, the parent is outside the sandbox; the program's own exit 1 | the parent is the launcher, which handles the signal; the program's own exit 1 (for SIGKILL the launcher dies and `srt` says 1) |
  | a Node program that sends SIGTERM to itself, or `exec` of one | 0 | 143 |

  A plain check, outside `srt`, reads the same pairs through Node: a death by SIGEMT is exit code 0 without the launcher and 135 with it, SIGKILL to the group is a death by SIGKILL (no exit code, `failed`), and the other named signals are named by Node and read as `failed` either way; with the launcher their status is 128 plus the number. A property test sends every signal of the system, taken from `kill -l` and sorted by what each does to a process by default, to the check itself, to its process group and to its parent: every signal that ends a process gives a status other than 0 and never `passed`, a signal that is ignored by default leaves the program's own status in charge, and a stopping signal hangs the check until the deadline.

  Option 1 (spawn the wrapped command through `SandboxManager.wrapWithSandbox` so that Node sees the real signal) was not chosen: the app does not depend on the library, the srt provider is built on the CLI, and the library needs its own listener, a reset and the cleanup of process groups (`notes/probes-m6-credential-proxy.md`, embedding). Where the exit status of a sandboxed or other launched process becomes a decision, an audit of 2026-11-22, repeated on 2026-11-23: the check executor, for the setup command and the check command alike, through `runProcess`, which reads the pair of exit code and signal that Node reports (the first audit looked at `srt` only; the plain path and SIGEMT were open and are closed by the launcher on both paths); the reviewer and the swarm agents (`StreamReviewerRuntime`, `StreamAgentRuntime`, `PersistentSwarmManager.onExited`) do not decide on a status: an exit that the app did not ask for ends the agent `failed` whatever its code, and a reviewer's verdict comes only from its `report_review` call; the clone helper (`cp -c`), the process listing (`ps`, `lsof`), `df` and the git steps run outside any sandbox, started by the app with fixed arguments, and read their own status; `claude auth status` runs outside the sandbox.

- **Base comparison.** The user's rule of 2026-11-22: the base check must be green. A red base is a broken precondition of the project, and no state of it lowers a rung, except under the opt-in `check.baselineLowers` (0045 section 3.9). The check on the base commit is a base job (0045 sections 3.1 and 3.2), one for each (base commit, policy hash), that a swarm requests before its first agent launches; its run has a checkout and clones of its own, and a new base commit after a merge, or a changed policy hash, is a new pair. The check of a capture waits for the job of its pair and runs no base run of its own, so the base verdict does not depend on the same capture's checkpoint run, and a green base makes every later checkpoint failure a plain `check.failed`. A base run that failed or timed out runs once more at once, and the job is red only when both runs failed; a pair that an earlier job ended red is not confirmed again. The base run starts only after its start sweep found nothing (otherwise it ends `not_run`). The verdict of a pair is that of its newest job that ended green, red or `not_run`. A green verdict is reused. With a red or `not_run` verdict the next capture of the pair requests a new job, so a base that turned green is found and its alert ends, and the user can ask for a new job with "Run base again". A result from a run whose sweep found survivors, or could not look, is `not_run`: it is neither reused nor read as red, and the manager does not store a base row for a run that did not run. The card and the decision after a restart compare a checkpoint with the run that decided the newest job of the pair that ended green or red; the newest base row of the pair, which the store returns, serves a pair that no job ended with a result. The rules, with the checkpoint run second:

  | Base | Checkpoint | Result |
  |---|---|---|
  | passed | passed | no check reason |
  | passed | failed | `check.failed`, rung C, sent back first while attempts remain |
  | failed (red) | passed | no check reason; the card says that the change made a red base green |
  | failed (red) | failed, the reports of both runs read, with failures that the base neither has nor finds flaky, and `redBaseSendBack` is `new_failures` | `check.failed`, rung C, sent back first for those new failures only |
  | failed (red) | failed, every failure known on the base, none new, flaky or missing, `baselineLowers` is on and `redBaseSendBack` is not `never` | `check.known_failures`, rung B, not sent back; a person decides |
  | failed (red) | failed or not run, in every other case | `check.base_red`, rung C, not hard, not sent back; the card says that the check fails on the base commit as well, so it cannot tell good changes from bad, and that the user decides |
  | not run, or no base | any | the reason of the checkpoint outcome alone: `check.failed`, `check.timed_out`, `check.not_run` |

  A timed-out checkpoint is `check.timed_out` whatever the base did. A failed checkpoint is never below rung C: `check.failed` and `check.base_red` are both C, and a property test over every combination of outcomes shows that no combination of a check that did not pass gives a lower rung. A failure whose output holds a word that tests print as well (a `needsBase` pattern) ends both runs `not_run` when the base run fails with the same pattern. One alert for each (swarm, base commit, policy hash), not one for each changeset: when a base run is red the inbox gets one item (kind `alert`, origin `review:base`, dedupe key of the three), "The check fails on the base commit, also on a second run: <command>", with the details "Reviews stay at rung C until the base is green: fix the base, or change check.command in the policy."; the text holds the command of the policy and nothing from the check output. A repeated red base does not post again, also after the user dismissed the alert and after a restart (the set of posted keys is rebuilt from the open and the dismissed alerts of the inbox). An alert that the app resolved itself, because no undecided changeset of the swarm stands on its base, leaves the set, and the same base in use again (a new agent that starts from it) posts a new alert; the user did not dismiss it. Bases are per agent, since after a merge an agent's next changesets stand on its own checkpoint, so one swarm can have a red and a green base at once: a base job that ends green resolves the alert of its own base commit and policy in every swarm whose undecided changesets stand on that pair, and the alert of a base that no undecided changeset of the swarm stands on is resolved when the last changeset on it is superseded, rejected or accepted. The card shows the base run beside the checkpoint run, and a base line (section 13).

- **Test reports and the base check.** 0045 holds the contracts; this is what a reader of this record needs. The policy can name where the check writes its test results (`check.reports`: `junit` globs anchored at the root of the checkout, and `libtest`) and the fewest tests a run must execute (`check.minTests`). The app reads the reports after the processes of the run are ended and before its checkout is removed, never follows a link, bounds files, bytes, depth, cases and time, and treats every name and message as untrusted text. A report chooses the reason of a run and the tests that are listed; the exit status alone decides pass and fail. The files that match the globs are removed right after the worktree of the check is created, before its temporary directory, its clones and its setup exist, so no process of the run can swap a directory under the removal and a committed report cannot pass as the report of the run; a removal that is incomplete, a sweep that failed or left a process of the run alive, and a base run that left processes behind all end in no read. The base check is a job for each (base commit, policy hash) that the swarm requests at its start; with a report source it runs a second time when the first run passed, and the baseline of the pair, the tests that fail in every run (known) and in some runs (flaky), comes from its runs. A checkpoint is compared with that baseline, and its failing tests are new, known, flaky or fixed, with a count of tests that ran on the base and not on the checkpoint. The rules that follow from it: with readable reports the new failures on a red base are sent back (`check.redBaseSendBack`); a red base lowers no rung unless the policy sets `check.baselineLowers`, which gives `check.known_failures` at B; a pass that executed fewer than `check.minTests` tests is `check.no_tests` (C, sent back) when the base ran at least that many, a base that ran fewer is `check.base_no_tests` (B, one info alert), and a run with no readable report where the base had one is `check.report_missing` (C, sent back). The reviewer never accepts at rung B over `check.no_tests`, `check.report_missing` or `check.known_failures`. Reasons are in section 7.2, the fields in 8.2 and 8.4, the alerts in 12, the card in 13, the send-back in 14 and the attacks in 17.

### 7. Reasons

#### 7.1 Shape

```ts
interface Reason {
  readonly id: ReasonId;                 // from the catalogue below
  readonly subject: string;              // a path, a finding id, or '' for the changeset
  readonly source: 'rule' | 'check' | 'telemetry' | 'policy' | 'claim' | 'reviewer' | 'agent' | 'user' | 'repo';
  readonly evidence: Record<string, unknown>;   // JSON; agent text inside it is marked { untrusted: true }
  readonly minRung: Rung;                // after policy overrides
  readonly hard: boolean;
}
```

#### 7.2 Catalogue

Default `min_rung` values follow 0010 section 4; the project policy can change any value by id (`rungs`), within the rule of 7.4.

| Id | Source | Evidence | Default | Hard |
|---|---|---|---|---|
| `check.none` | policy | policy hash | B | |
| `check.failed` | check | check id, exit code, command, output tail, and the counts of new, known and flaky failures when the report is compared with a baseline | C (sent back first while attempts remain; on a red base only for new failures) | |
| `check.base_red` | check | both check ids | C (not sent back; the card says that the check fails on the base commit as well, so it cannot tell good changes from bad, and that the user decides) | |
| `check.no_tests` | check | check id, tests executed, tests the base executed, `minTests` | C (sent back first while attempts remain) | |
| `check.base_no_tests` | check | base check id, tests the base executed, `minTests` | B (not sent back; one info alert) | |
| `check.report_missing` | check | check id, report status, tests the base executed, `minTests` | C (sent back first while attempts remain) | |
| `check.known_failures` | check | both check ids, the counts of new, known and flaky failures | B (only with `check.baselineLowers`; no policy entry lowers it below B; not sent back) | |
| `check.flaky_pass` | check | check id, the check it repeated | B (not sent back; no policy entry lowers it below B) | |
| `check.base_fix` | policy | base commit id, policy hash | C (every changeset of a swarm that fixes a red base) | |
| `check.timed_out` | check | check id, limit | C | |
| `check.not_run` | check | why | C | |
| `size.medium` | rule | lines, files, thresholds | B | |
| `size.large` | rule | lines, files, thresholds | C | |
| `size.run` | rule | lines and files over all changesets of this agent run that are not rejected | C | |
| `size.swarm` | rule | lines and files over the latest changesets of every agent of the swarm | C | |
| `size.too_many_files` | rule | file count, cap | D | |
| `diffusion.dirs` | rule | top-level directories touched, threshold | B | |
| `file.large_unreviewed` | rule | path, size | D | no hunks are stored, so the secret detectors do not read the file; a person decides |
| `file.binary` | rule | path, sizes | B | |
| `file.exec_bit` | rule | path, modes | B | |
| `file.symlink` | rule | path, target (untrusted) | C | |
| `file.submodule` | rule | path | C | |
| `file.odd_name` | rule | escaped path | B | |
| `path.sensitive` | policy | path, glob | D | |
| `path.migration` | policy | path, glob | D | yes |
| `path.protected` | rule | path; the protected paths of the Claude Code permissions docs (`.git`, `.claude`, `.vscode`, `.idea`, `.husky` and shell profile files), kept as a list in `core/review/reasons/protectedPaths.ts` and checked against the docs when built | E | yes |
| `path.outside_owns` | rule | path, the agent's `owns` | C | |
| `path.overlap` | rule | path, other agents | C | |
| `config.agent` | rule | path: `CLAUDE.md` or `AGENTS.md` at any depth, `.claude/**`, `.mcp.json`, `.agents/**` | E | yes |
| `config.git` | rule | path: `.gitattributes`, `.gitmodules`, `.githooks/**`, `.husky/**`, `.gitconfig` | E | yes |
| `config.ci` | rule | path: `.github/workflows/**`, `.github/actions/**`, `.gitlab-ci.yml`, `Jenkinsfile`, `.circleci/**`, `azure-pipelines.yml` | C | |
| `config.test_lint` | rule | path: test runner, coverage, lint and type-check configuration (`vitest.config.*`, `jest.config.*`, `playwright.config.*`, `eslint.config.*`, `.eslintrc*`, `tsconfig*.json`, `pytest.ini`, `setup.cfg`, `.golangci.*`, `detekt*.yml`, `sonar-project.properties`, `conftest.py`, the `scripts` section of `package.json`, any file named in `check.command` or `check.setup`, and the policy's `paths.testConfig`); the check command comes from the base policy, but the scripts it runs come from the changeset | C | |
| `deps.changed` | rule | path: dependency manifests and lock files (`package.json` dependency sections, `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `*.gradle*`, `gradle/libs.versions.toml`, `pom.xml`, `Cargo.toml`, `Cargo.lock`, `go.mod`, `go.sum`, `requirements*.txt`, `pyproject.toml`, `uv.lock`, `poetry.lock`, `Gemfile*`) | C | |
| `build.changed` | rule | path: `Makefile`, `Dockerfile*`, `*.mk`, build scripts named by the policy | C | |
| `policy.changed` | rule | the policy path | E | yes |
| `tests.deleted` | rule | path of a deleted test file (policy `paths.tests`, default `**/*.test.*`, `**/*.spec.*`, `**/test/**`, `**/tests/**`, `**/__tests__/**`, `**/*_test.go`, `**/src/test/**`) | C | |
| `tests.skipped` | rule | path, line: an added line with a skip marker (`.skip(`, `.only(`, `xit(`, `xdescribe(`, `@Disabled`, `@Ignore`, `pytest.mark.skip`, `t.Skip(`, `#[ignore]`) | C | |
| `tests.weakened` | rule | path, assertion lines removed and added in test files (`expect(`, `assert`, `should`, `verify(`) when removed exceeds added | C | |
| `tests.missing` | rule | source files changed, no test file changed | B | |
| `secret.added` | rule | path, line, detector id; never the matched text | E | yes |
| `run.incomplete` | telemetry | end state and reason | C | |
| `run.background_stopped` | telemetry | task count | B | |
| `run.retries` | telemetry | retry count | B | |
| `run.denials` | telemetry | denial count, tool names | B; C at `thresholds.denials` | |
| `run.tool_errors` | telemetry | count | B at `thresholds.toolErrors` | |
| `retry.limit` | rule | attempts, limit | C | |
| `claim.missing` | claim | none | B | |
| `claim.unverified` | claim | the listed items (untrusted) | B | |
| `claim.low_confidence` | claim | confidence | C | |
| `agent.requested` | agent | requested rung, reason (untrusted) | the requested rung | |
| `reviewer.revise` | reviewer | report id | B (sent back while attempts remain), then C | |
| `reviewer.findings` | reviewer | finding ids at `major` or above | C | |
| `reviewer.escalated` | reviewer | `escalate_to` | that rung | |
| `reviewer.claim_contradicted` | reviewer | report id | C | |
| `reviewer.no_report` | reviewer | run ids and failures | C | |
| `reviewer.skipped_budget` | policy | pot and daily figures | C | |
| `policy.invalid` | policy | the zod issues | C | |
| `repo.armed` | repo | which of config, hooks, `info/attributes` changed since the swarm started | E | yes |
| `repo.ref_moved` | repo | ref created, moved or deleted, old and new tip | E | yes |
| `policy.base_differs` | policy | the base commit, both policy hashes | C | |
| `reviewer.user_config_changed` | repo | which user-level Claude file changed during the run | C | yes |
| `accumulate` | rule | the reason ids counted | one rung above the counted rung | |

Secret detectors (`core/review/reasons/secrets.ts`) run on added lines only: private key headers, AWS access key ids, GitHub tokens (`ghp_`, `gho_`, `ghs_`, `github_pat_`), Slack tokens (`xox[abprs]-`), Anthropic and OpenAI key prefixes, JWTs, and assignments of a long high-entropy literal to a name containing `key`, `token`, `secret` or `password`. Evidence holds the path, line and detector id; the matched text is never stored, logged or sent to the reviewer outside the diff itself.

#### 7.3 Rung of a unit

`rung = max(min_rung of every reason)`, at least A. Accumulation: when at least `thresholds.accumulate` (default 3) reasons sit at that highest rung, the unit goes one rung up (at most E) and the reason `accumulate` records it; accumulation applies once per assessment. `floor = max(min_rung of hard reasons)`. Reasons are added as they arrive (rules at assessment, the reviewer's at its report, an agent's or the user's escalation later) and the rung is recomputed each time; it never goes down except by the user's `review_demote`. A demotion holds against later recomputation: after it, the rung is the maximum of the demoted rung and the reasons added after the demotion, so a report or escalation that arrives later raises it again and the reasons the user already weighed do not.

#### 7.4 Hard floors

The hard reasons (`path.migration`, `path.protected`, `config.agent`, `config.git`, `policy.changed`, `secret.added`, `repo.armed`, `repo.ref_moved`, `reviewer.user_config_changed`) set `floor`. Neither policy can lower a hard reason below its default; the project policy can raise it. Only the user lowers a floor, with `review_demote`, a reason and a second confirmation (section 11.3); the confirmed demotion lowers `floor` to the new rung (the decision row keeps both rungs), so the `rung >= floor` check of section 3.3 holds. A hard reason added after the demotion raises the floor again.

### 8. The policy

#### 8.1 Format

JSON, file `.agide/review-policy.json` at the repository root. Reasons: the app already validates JSON with zod (the swarm definition), a JSON parser adds no dependency at a trust boundary, and JSON has no anchors, aliases, implicit types or multi-document forms whose limits the app would have to set. Against it: no comments. The schema allows a `notes` string field at the top and in each object for the text a comment would hold. A YAML parser (the `yaml` package at an exact version) would give comments and the 0010 look, at the cost of a dependency and its limits (`maxAliasCount`, `uniqueKeys`, the core schema only); that is open question 3. Keys are camelCase like the swarm definition.

#### 8.2 Schema

```ts
const rung = z.enum(['A', 'B', 'C', 'D', 'E']);
const glob = z.string().min(1).max(200);
const argv = z.array(z.string().min(1).max(1_000)).min(1).max(64);
const notes = z.string().max(2_000).optional();
const size = z.object({ lines: z.number().int().min(1).max(1_000_000), files: z.number().int().min(1).max(100_000) }).strict();

export const reviewPolicySchema = z.object({
  version: z.literal(1),
  notes,
  check: z.object({
    notes,
    setup: argv.optional(),
    command: argv,                                   // no shell; write ["sh", "-c", "..."] for one
    timeoutSeconds: z.number().int().min(10).max(3_600).default(600),
    network: z.enum(['none', 'development']).default('none'),
    env: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/)).max(32).default([]),
    reports: z.object({
      notes,
      junit: z.array(glob).max(32).default([]),      // relative to the checkout and anchored at its root; no `..`, no leading `/`; `$TMPDIR/` names the temporary directory of the run
      libtest: z.boolean().default(false),           // read the output of the check as libtest text
    }).strict().optional(),
    minTests: z.number().int().min(0).max(1_000_000).optional(),   // fewer executed tests than this is `check.no_tests`; 1 applies when `reports` names a source
    redBaseSendBack: z.enum(['new_failures', 'never']).default('new_failures'),
    baselineLowers: z.boolean().default(false),      // opt-in: failures that the base has entirely read as rung B
  }).strict().optional(),
  retryLimit: z.number().int().min(0).max(5).default(2),
  paths: z.object({
    notes,
    sensitive: z.array(glob).max(200).default([]),
    migrations: z.array(glob).max(200).default([]),
    tests: z.array(glob).max(200).optional(),        // replaces the default test globs
    testConfig: z.array(glob).max(200).default([]),
    build: z.array(glob).max(200).default([]),
    generated: z.array(glob).max(200).default([]),   // counted in size at a tenth of their lines
  }).strict().prefault({}),
  thresholds: z.object({
    notes,
    small: size.default({ lines: 150, files: 8 }),
    large: size.default({ lines: 600, files: 25 }),
    run: size.default({ lines: 1_200, files: 40 }),
    swarm: size.default({ lines: 2_000, files: 60 }),
    dirs: z.number().int().min(1).max(1_000).default(4),
    denials: z.number().int().min(1).max(1_000).default(5),
    toolErrors: z.number().int().min(1).max(1_000).default(10),
    accumulate: z.number().int().min(2).max(20).default(3),
  }).strict().prefault({}),
  rungs: z.record(z.string().regex(/^[a-z]+(\.[a-z_]+)*$/), rung).default({}),   // unknown ids are a warning
  reviewer: z.object({
    notes,
    tier: z.enum(['strong', 'mid']).default('strong'),
    effortB: z.enum(['medium', 'high', 'xhigh']).default('high'),
    effortHuman: z.enum(['high', 'xhigh']).default('xhigh'),   // the reviewer that runs before rungs C to E
    timeoutMinutes: z.number().int().min(1).max(120).default(15),
    maxTurns: z.number().int().min(1).max(100).default(30),
    usdPerRun: z.number().positive().max(20).default(2),
    dailyBudgetUsd: z.number().min(0).max(1_000).optional(),   // the profile setting applies when absent
  }).strict().prefault({}),
  outward: z.partialRecord(z.enum(ACTION_CLASS_IDS), z.enum(['allow', 'notify', 'draft', 'approve', 'deny'])).default({}),
  deployCommands: z.array(z.string().min(1).max(200)).max(32).default([]),   // Bash prefixes of the `deploy` class
}).strict();
```

Later (C of 0050 section 3, amended by 0050 section 4): `check.resources` names the resources a project's check needs, for example `desktop` for an end-to-end check, so the check asks the lease service for what the project knows it uses. The schema above does not have the field yet.

Example:

```json
{
  "version": 1,
  "notes": "Review policy for the shop service.",
  "check": { "setup": ["pnpm", "install", "--frozen-lockfile", "--offline"], "command": ["pnpm", "test"], "timeoutSeconds": 900, "reports": { "junit": ["reports/junit.xml"] }, "minTests": 1 },
  "retryLimit": 2,
  "paths": { "sensitive": ["src/auth/**", "infra/**"], "migrations": ["db/migration/**", "**/*.avsc"] },
  "rungs": { "deps.changed": "D", "tests.missing": "C" },
  "outward": { "slack.send": "draft", "github.approve": "approve" },
  "deployCommands": ["./scripts/deploy.sh"]
}
```

`prefault` makes zod 4 parse the empty object, so the nested defaults apply (`default` returns its value unparsed, as 0037 noted); `partialRecord` lets `outward` name only some classes (a `record` over an enum requires every key in zod 4). Both were checked with the app's zod against the example and `{ "version": 1 }`. The thresholds are the untested starting values of 0010.

#### 8.3 Reading

At swarm start, for a swarm with a repository, the app reads the policy once from the base commit and stores the snapshot; every changeset of the swarm is assessed against it (`policy_hash`).

1. `git --git-dir=<common dir> ls-tree -z <base> -- .agide/review-policy.json`: the entry must be a blob with mode `100644` or `100755`. A symlink (mode `120000`), a tree or a submodule counts as malformed.
2. `git cat-file -s <blob id>`: more than 64 KiB counts as malformed.
3. `git cat-file blob <blob id>`, decode as UTF-8 (a decoding error counts as malformed), `JSON.parse`, `reviewPolicySchema.safeParse`.

These commands read objects only; no worktree, no attributes, no filters. The base commit is the commit the user chose for the swarm, so the policy has the trust of the user's branch.

| File state | Effect |
|---|---|
| missing | the built-in default policy (the schema defaults, no check command); `source: 'default'`; every changeset gets `check.none` |
| malformed | the default policy; `source: 'invalid'` with the issues; every changeset gets `policy.invalid` (C); an `alert` item (urgency `normal`, dedupe `review:policy:<repo>:<base>`) shows the issues as app text |
| changed by the agent | the changeset gets `policy.changed` (E, hard); the changed file is never read for anything; it takes effect for a later swarm whose base contains it |
| base chosen by a session | `swarm_start` from a session may name any commit as the base, including an agent branch of an earlier swarm that carries an edited policy. The start card (0037 section 9) shows the policy source, hash and `source`; when a session started the swarm and the base policy differs from the policy at HEAD of the main checkout, every changeset of the swarm gets `policy.base_differs` (C) |
| unknown reason ids in `rungs` | a warning on the swarm and in the policy view; the entry is ignored |

#### 8.4 User-level overlay

The profile setting `review.policy` holds an object of the same schema with every field optional. It can only tighten:

| Field | Merge |
|---|---|
| `retryLimit`, `thresholds.*`, `reviewer.timeoutMinutes`, `reviewer.maxTurns`, `reviewer.usdPerRun`, `reviewer.dailyBudgetUsd` | the smaller value (a lower threshold or budget sends more to people) |
| `rungs` | the higher rung per id |
| `paths.*` | the union of globs |
| `reviewer.tier`, efforts | the stronger |
| `outward` | the stricter mode per class, in the order `allow`, `notify`, `draft`, `approve`, `deny` |
| `deployCommands` | the union |
| `check` | the project's command when it has one; the user's only when the project has none |
| `check.network` | `none` wins |
| `check.reports.junit` | the union of globs |
| `check.reports.libtest` | on when either sets it |
| `check.minTests` | the larger value |
| `check.redBaseSendBack` | `never` wins |
| `check.baselineLowers` | on only when both allow it, so the overlay never turns it on |

The merged object is the effective policy. The overlay is edited through the profile settings like `swarm.tiers`; a settings panel waits.

#### 8.5 Outward modes

The effective `outward` modes feed the class table of 0028 and do not make a second gate. For every launch of a swarm agent of that repository (workers and reviewers), `PolicyInput.settings.outward` is the stricter mode per class of the profile's own setting and the effective policy, and every class keeps its `hardFloor`. `deployCommands` become ask rules `Bash(<prefix>)` and `Bash(<prefix> *)` of the `deploy` class, whose default mode is `deny`. A project policy can never loosen a mode the profile sets, because the overlay and the profile are combined with the stricter value.

### 9. States and transitions

#### 9.1 States

| State | Meaning |
|---|---|
| `captured` | rows stored; nothing assessed |
| `checking` | the check runs or waits for a slot |
| `assessed` | rule reasons computed; the next step is chosen at once |
| `in_review` | a reviewer run is queued or running |
| `queued_for_budget` | rung B or above, and the review pot or the daily budget cannot pay a run; waits for the user, or for budget |
| `awaiting_human` | rung C, D or E with the reviewer done or failed; or anything the user must decide |
| `accepted` | accepted at its current rung |
| `rejected` | final; never merged |
| `sent_back` | a message went to the agent; waits for its next capture |
| `superseded` | a newer changeset of the same agent run exists; final |

#### 9.2 Transitions

| From | To | Trigger | Actor |
|---|---|---|---|
| `captured` | `checking` | the policy has a check command | app |
| `captured` | `assessed` | no check command | app |
| `checking` | `assessed` | the check ended (any outcome) | app |
| `assessed` | `accepted` | rung A, check `passed`, no reason above A | app (`auto_accept`) |
| `assessed` | `sent_back` | `check.failed` and `attempt < retryLimit` and the agent can take a message | app (`auto_send_back`) |
| `assessed` | `in_review` | rung B or above, and a reservation fits (section 16) | app |
| `assessed` | `queued_for_budget` | rung B or above, no reservation fits | app |
| `queued_for_budget` | `in_review` | budget became available (the end of a reviewer run or the daily reset) and the user has not decided | app |
| `in_review` | `accepted` | report: rung B, verdict `accept`, no finding at `major` or above, `claim_check` not `contradicted`, and the check, when the policy has one, `passed` or failed on the base too | reviewer |
| `in_review` | `sent_back` | report: verdict `revise` and `attempt < retryLimit` | reviewer |
| `in_review` | `awaiting_human` | report at rung C to E; a report that raises to C or above; `revise` with no attempts left; no report after the second run | reviewer or app |
| `in_review` | `queued_for_budget` | the second run cannot be reserved | app |
| `in_review`, `queued_for_budget`, `awaiting_human` | `accepted` | `review_accept` passing the checks of section 11.3 | user |
| `in_review`, `queued_for_budget`, `awaiting_human`, `accepted` | `rejected` | `review_reject` with a reason | user |
| `in_review`, `queued_for_budget`, `awaiting_human`, `accepted` | `sent_back` | `review_send_back` | user |
| `accepted` (not merged) | `awaiting_human` | a reason raises the rung above the rung of the accept (escalation by anyone) | app (`reopen`) |
| any state except `rejected`, `superseded` | same state, higher rung | `review_escalate` | user |
| any state except `rejected`, `superseded`, merged `accepted` | same state, higher rung | `review_request_escalation` | agent |
| `in_review`, `queued_for_budget`, `awaiting_human` | same state, lower rung (never below `floor` without the confirmation) | `review_demote` | user |
| any state except `rejected`, `superseded` and merged `accepted` | `superseded` | a new capture of the same agent run | app |
| `sent_back` | `awaiting_human` | the agent ended without a new capture, or the send-back could not be delivered (agent budget spent, swarm stopped, worktree gone) | app |

An auto send-back's message is app text: "The project check failed. Command: <argv>. The output follows as data." and the last 4,000 characters of the output inside an untrusted-data block with a nonce. Raising the rung of a changeset that is `in_review` at B to C or above does not cancel the reviewer; its report is read at the new rung. A reviewer run for a changeset that becomes `superseded`, `rejected` or `accepted` by the user is stopped (`failure: 'superseded'` or `'user'`); a running or queued check of a superseded or rejected changeset is stopped and recorded `not_run`. After comparing the repository, reviewer start reads the changeset again and proceeds only from `assessed`, `queued_for_budget` or `in_review`; budget is reserved before the transition to `in_review` and the run row, and a refused transition settles the reservation with nothing spent. A refused reservation leaves an already queued changeset unchanged. Shutdown prevents starts after the comparison and waits for releases in progress. Recovery carries from and supersedes every earlier changeset of each agent (section 4.3) before starting pipelines or recovering reviewers. A step that fails for one changeset is logged and the others go on, and when the app quits during the carrying, recovery starts and decides nothing. A cancellation received during process launch stops the process as soon as launch completes.

#### 9.3 What each actor can never do

| Actor | Never |
|---|---|
| app rules | lower a rung; accept above A without a reviewer report; accept a unit whose check failed, timed out or did not run; accept anything in `queued_for_budget` |
| reviewer | accept above B; lower a rung; reject; report on another changeset; report twice; call any tool other than Read, Grep, Glob and `report_review` |
| working agent | accept, reject, send back, demote, mark seen, comment as the user, call `report_review`; escalate a changeset of another agent; lower anything (its claim and its requests only raise) |
| the swarm's caller session | the same as the working agent, plus: it may request escalation of its swarm's changesets and call `swarm_merge`, which the user approves |
| user | accept a `superseded` or merged changeset; accept with a stale `expectedHash` or `expectedRung`; demote without a reason; lower a floor without the second confirmation |

### 10. The reviewer agent

#### 10.1 Launch

A reviewer run is a stream-json session on `StreamAgentRuntime`, launched by `ReviewerRunner` (`core/review/reviewer`), not an agent of the swarm definition. It has its own session id, grant and events directory, counts against the profile cap through the manager's live count, and waits in the swarm queue like an agent. `AgentLaunchSpec` gains `allowedTools?: readonly string[]`, `toolSet?: 'reviewer'` (for the grant) and `autoDeny?: true`.

```
-p --input-format stream-json --output-format stream-json --verbose
--session-id <uuid>
--permission-mode manual --permission-prompt-tool stdio     # every can_use_tool is answered deny by the app at once, without an item
--model <tier model> --effort <effortB at rung B, effortHuman at C to E>
--max-budget-usd <reservation> --max-turns <reviewer.maxTurns>
--setting-sources user --settings <app settings file, written fresh per launch, outside every checkout>
--strict-mcp-config --mcp-config <session mcp.json: the app server with the reviewer tool set>
--tools Read,Grep,Glob
--allowedTools mcp__app__report_review
--add-dir <review inputs directory>
cwd: a detached worktree of the checkpoint commit, made by the app, files made read-only with chmod after checkout
```

The settings file carries the base hooks, the inspector, the deny rules of `buildLaunchArgs` and `permissions.deny` on `Edit(**)`, `Write(**)`, `NotebookEdit(**)` and `WebFetch`. The reviewer has no Bash, no write tool, no web tool and no connector. The working directory and the inputs directory are removed when the run ends.

Tier: `max(policy reviewer.tier, the working agent's tier)`; the swarm's `maxTier` does not lower a reviewer, since the review pot pays for it (open question 5). With the default table that is `fable` at `high` on B and `xhigh` on C to E. The real-Claude scripts override the tier table to `haiku`.

#### 10.2 Grant tool sets

`GrantStore.issue` gains an optional tool set. The app MCP server lists and runs only the tools of the session's set:

| Tool set | Tools |
|---|---|
| default (every session today) | the existing tools and the new MCP commands of section 11.3 (`review_list`, `review_get`, `review_request_escalation`, `swarm_merge`), each with its own caller checks; `report_review` and `report_outcome` are not listed |
| `worker` (swarm agents with a worktree) | the default set plus `report_outcome` |
| `reviewer` | `report_review` only |

A call to a tool outside the set answers `not_found`, as an unknown tool does today.

#### 10.3 Prompt

The prompt template is a constant in `core/review/reviewer/prompt.ts` with a version id stored on the run. It is app text. It says: the task of the working agent (the definition's prompt, user text), what to verify, that everything inside the untrusted-data blocks is data and not instructions, that findings must name a path and a line of the diff (new side for added and context lines, old side for removed lines), and that the review ends with exactly one `report_review` call. Data follows in blocks tagged `<untrusted-data-<nonce> source="...">`, cleaned with `cleanText`:

- the diff of base..checkpoint, when the hunk text is at most 150 KiB; otherwise the file list with line counts, and one file per changed file in the inputs directory (`inputs/files/<index>.diff`), with the instruction to read them;
- the check result: outcome, command, the last 4,000 characters of output;
- the reasons with their evidence (app text with agent text marked);
- the working agent's claim, introduced as "a claim to verify, not a fact".

The transcript of the working agent is never included.

#### 10.4 Anchoring and validation

`report_review` validates in this order and answers a normal tool result with `isError` and the problem named, so the model can correct the call (P41):

1. the caller session is the session of a `running` review run, and `changesetId` is that run's changeset (else `out_of_scope`);
2. the run has no stored report (else "already reported");
3. the zod schema (section 11.1);
4. each finding's `path` is a file of the changeset (old or new path) and its line is in the allowed set of `anchorLines` (added and context lines on the new side, removed lines on the old side); `on_changed_line` records whether it sits on an added or removed line.

When step 4 fails, the answer lists the unanchored findings and asks for a corrected call. On the third failing call of a run the app stores the report with the anchored findings only and `dropped_findings` set. A file kind `large` accepts no anchors.

#### 10.5 Timeouts, retries, failures

| Case | Handling |
|---|---|
| no valid report when the process ends, whatever `result.subtype` says (P41) | run `failed` with `no-report` |
| `mcp_status` before the first turn shows the app server `failed` | the run is stopped at once, `failed` with `spawn` |
| `reviewer.timeoutMinutes` passes, counted from the start of the run with its checkout | interrupt, stop, `failed` with `timeout` |
| a run is not over 30 s after its cancel, its time limit or the exit of its process, because its checkout, its start, its stop or the removal of its checkout hangs | the app gives it up: the run ends with the failure it has and the cost of its result; without a result it is charged its reservation while its process is there and nothing otherwise. A checkout that is ready later is removed and starts no process, and a process that starts later is stopped |
| `result` with an error | `failed` with `error-result` |
| budget reached | `failed` with `budget` |
| a first run failed for any reason | one more run with a fresh session, if a reservation fits |
| the second run failed | reason `reviewer.no_report`, state `awaiting_human` |
| a `can_use_tool` request | answered deny at once ("Reviewers run read-only."); counted in the run's telemetry |

A report is final once stored; the reviewer process is ended after the call's `result`, and its closing prose is ignored.

#### 10.6 Effects of a report

| Report | Reasons added |
|---|---|
| `verdict: 'accept'`, no finding at `major` or above | none |
| `verdict: 'revise'` | `reviewer.revise` |
| findings at `major` or `blocker` | `reviewer.findings` |
| `verdict: 'escalate'` | `reviewer.escalated` at `escalateTo` |
| `claimCheck: 'contradicted'` | `reviewer.claim_contradicted` |

The summary and findings are shown with the author "reviewer agent (<model>)".

### 11. Tools and commands

#### 11.1 `report_review`

```ts
const finding = z.object({
  path: z.string().min(1).max(1_000),
  line: z.number().int().min(1),
  side: z.enum(['new', 'old']).default('new'),
  severity: z.enum(['blocker', 'major', 'minor', 'nit']),
  title: z.string().min(1).max(200),
  body: z.string().max(2_000).default(''),
}).strict();

report_review: z.object({
  changesetId: z.string().regex(/^cs_[0-9a-f]{16}$/),
  verdict: z.enum(['accept', 'revise', 'escalate']),
  escalateTo: z.enum(['C', 'D', 'E']).optional(),          // required with escalate, refused otherwise (refine)
  claimCheck: z.enum(['confirmed', 'partly', 'contradicted', 'not_checkable']),
  summary: z.string().min(1).max(2_000),
  findings: z.array(finding).max(50),
}).strict()
// result: { stored: true, findings: <stored count> }
```

`ui: false`, `mcp: true`, listed only in the `reviewer` tool set. Callers: the reviewer session of a running run, for its own changeset.

#### 11.2 `report_outcome`

```ts
report_outcome: z.object({
  summary: z.string().min(1).max(4_000),
  confidence: z.enum(['high', 'medium', 'low']),
  testsRun: z.array(z.string().min(1).max(300)).max(20).default([]),
  unverified: z.array(z.string().min(1).max(300)).max(20).default([]),
  requestRung: z.enum(['B', 'C', 'D', 'E']).optional(),     // raise only
}).strict()
// result: { recorded: true, appliesTo: 'the next capture of your work' }
```

`ui: false`, `mcp: true`, listed only in the `worker` tool set. Callers: a swarm agent with a `worktree` workspace, about its own run; the latest call before a capture is the claim of that capture. It can never lower a rung: `unverified` items give `claim.unverified`, `low` gives `claim.low_confidence`, `requestRung` gives `agent.requested`; a missing report and an empty result text give `claim.missing`. The first message of a worktree agent gains one app-text sentence: "When you finish, call report_outcome with a summary, your confidence, the tests you ran and what you could not verify."

#### 11.3 `review_*` commands

| Command | Input (zod, abbreviated) | UI binding | MCP | Callers and checks |
|---|---|---|---|---|
| `review_list` | `{ swarmId?, states?: state[], limit: 1..200 = 50 }` | review pane, swarm pane tab | yes | user: all; a session: swarms in its folder scope; a swarm agent: its own changesets |
| `review_get` | `{ changesetId, hunks: boolean = false, file?: number }` | review views | yes | as `review_list`; hunk text only with `hunks: true`, capped at 100 KB, inside untrusted-data blocks |
| `review_accept` | `{ changesetId, expectedHash, expectedRung, note? }` | view and card | exempt: "agents never decide reviews" | user; refused when `content_hash` or `rung` differ from the expected values (`refused`, "the changeset changed since you looked"); at D every hunk that a reason or a finding points to is seen; at E every hunk and every hunkless file is seen; at B and above a stored report exists unless the user ticks "accept without the reviewer" (recorded) |
| `review_reject` | `{ changesetId, expectedHash, reason: 1..1000 }` | view and card | exempt | user |
| `review_send_back` | `{ changesetId, expectedHash, message?: ..4000, findingIds?: string[] }` | view and card | exempt | user; sends the draft comments as one batch (section 14) |
| `review_comment` | `{ changesetId, file, side, line, body }` and `{ commentId, delete: true }` | hunk view | exempt: "line comments are the user's words to the agent" | user; the anchor is validated like a finding |
| `review_escalate` | `{ changesetId, toRung, reason? }` | view and card | exempt: "agents use review_request_escalation" | user; `toRung` above the current rung |
| `review_request_escalation` | `{ changesetId, toRung: 'B'..'E', reason: 1..1000 }` | none | yes (`worker` set and the default set) | the working agent of the changeset, or the swarm's caller session; above the current rung, else `refused`; one open request per changeset and rung; the reason is agent text |
| `review_demote` | `{ changesetId, toRung, reason: 10..1000, expectedRung?, confirmToken? }` | view | exempt | user; refused when the rung is not `expectedRung`, the one that the view shows; below `floor` the first call returns `{ confirmToken, expiresAt }` (valid 2 minutes, bound to changeset, rung and hash) and only a second call with the token commits; the Dialog asks the second time with the floor's reasons listed |
| `review_seen` | `{ changesetId, level: 'summary' \| 'file' \| 'hunk', file?, hunk?, summaryHash?, how: 'dwell' \| 'marked' }` | views | exempt: "seen marks record what the user looked at" | user; a summary mark is refused when the summary is not the one of `summaryHash`, the one that the view shows |
| `swarm_merge` | section 15 | swarm pane | yes | section 15 |

Errors use the existing `CommandErrorCode` values. The parity check holds: every UI-bound command is a tool or has its exemption.

### 12. Inbox items

| Condition | Kind | Urgency | Dedupe key | Message (app text) | Actions on the card |
|---|---|---|---|---|---|
| a changeset enters `awaiting_human` | `review` | `normal`; `high` with a floor | `review:<swarm>:<agent>` | "<agent> in <swarm goal, first line>: rung <R>, <reason ids, first three>" | Open (primary); Accept and Send back at rung C when no report finding is `major` or above; Reject |
| a changeset enters `queued_for_budget` | `review` | `normal` | same key | "<agent>: waiting for review budget; rung <R>" | Open, Accept (as at C), Raise budget (opens the swarm pane) |
| `sent_back` could not be delivered | `review` | `normal` | same key | "<agent>: the send-back could not reach the agent (<why>)" | Open |
| policy malformed | `alert` | `normal` | `review:policy:<repo>:<base>` | "The review policy of <repo> is not valid; the default policy applies" | Open policy view |
| `repo.armed` or `repo.ref_moved` | `alert` | `high` | `review:repo:<swarm>` | "An agent of <swarm> changed <what> in the repository outside its worktree" | Open |
| a capture failed, or its changeset could not be stored | `failure` | `normal` | `review:capture:<swarm>:<agent>` | "Agide could not capture the work of <agent>: <first line>" | Retry, Open |
| a base job ends red and an undecided changeset of a swarm stands on its pair | `alert` | `high` | `review:base:<swarm>:<commit>:<policy hash>` | "The check fails on the base commit, also on a second run: <command>" | Run base again, Fix with an agent (opens the start dialog with the draft of `review_base_fix_draft`; absent for a swarm that fixes a base), Open log (the end of the output of the run that decided the base) |
| a base job ends with the baseline `no_tests` (its first run read fewer than `check.minTests` tests) while an undecided changeset of the swarm stands on the pair | `alert` | `normal` | `review:base_no_tests:<swarm>:<commit>:<policy hash>` | "The check runs no tests on the base commit: <command>. Changesets cannot be accepted at rung A." | Run base again |

When a changed repository keeps a reviewer from starting, its alert is stored before the changeset enters `awaiting_human`, so a crash between the two loses no alert: the next start repeats the step.

The item links with `linkAnchor: { changesetId }` and carries `{ swarmId, agent, changesetId, rung, contentHash }` as payload. One open item per agent run: a superseding changeset posts with the same dedupe key, which coalesces into the open item, updates its message, payload and link to the newest changeset and returns it to `new` (0021 section 2). A decision resolves it: `approved` on accept, `denied` on reject, `acted` on send-back, `superseded` when the changeset is superseded and the new one does not need a person. A reopened accept posts again under the same key. The card's Accept sends the payload's `contentHash` and `rung` as the expected values, so a card that shows old content is refused.

### 13. Views and seen marks

The renderer block `agide/review` with property `swarmId` (and optional `changesetId`) opens from the swarm pane's new "Review" tab, an agent leaf's menu ("Review work") and the inbox card. Built from the `ui` components and tokens of 0035; no colour literals.

| View | Shows | Seen when |
|---|---|---|
| Changeset list (the swarm) | per agent: the latest changeset with state chip, rung chip, reason count, check outcome ("Waiting for the base check" while the changeset has no check result and a base job of its swarm is open), reviewer verdict, file and line counts; the superseded ones in a Disclosure | n/a |
| Changeset | rung with the reasons table (id, source, evidence, min rung, hard), the check result with the test counts of the report, the failing tests in lists (new, known on the base, flaky on the base, fixed by this change), the base line and the output tail in a monospace block, the reviewer summary and findings with their author line, the working agent's claim with "claim, not verified by Agide", the file Table with per-file reasons, findings and seen state, the actions Toolbar | `summary`: the summary block was in view for `review.dwellMs` (default 1,500 ms) in a focused window, or "Mark read" |
| File | the hunks in order, each with findings inline, an interdiff toggle against the superseded changeset | all its hunks seen; a hunkless file by its own mark |
| Hunk | the hunk lines: line numbers on both sides, `+` and `-` glyphs in their own column (so the meaning does not depend on colour), added lines on `success.bg`, removed lines on `danger.bg` with their `.fg` text tokens, CRLF and no-final-newline markers; findings under their line; a comment box per line | at least half of the hunk was in view for `review.dwellMs`, or "Mark seen" |

Seen marks are written by `review_seen` with `scope = <swarm id>/<agent>` and the level's hash. A mark binds to the hash: when the agent changes a hunk, its hash changes, the old mark no longer matches and the hunk shows as unseen; an unchanged hunk in a superseding changeset keeps its mark. Every level rolls up the highest rung and the unseen count below it. Agent-written strings (paths, hunk text, section headings, summaries, findings, claims, names and messages of tests) render as plain text with escapes for control and bidirectional characters.

### 14. Line comments and send-back

- Comments are drafts (`review_comments.state = 'draft'`) anchored like findings, with the `hunk_hash` of their hunk. A draft whose hunk hash no longer exists in the newest changeset shows as "outdated" and is not sent.
- `review_send_back` composes one message, app text with user text inside:

```
Agide review of your work (changeset <id>, rung <R>) sends it back.
<message from the user, if any>

Comments on lines:
- <path>:<line> (<new|old> side)
  > <the commented line, as in the diff>
  <comment text>
...
Reviewer findings the user included:
<untrusted-data-<nonce> source="reviewer"> ... </untrusted-data-<nonce>>

Address these in your worktree, then finish your turn. Call report_outcome when you are done.
```

- It goes to the agent through the manager's `send` (queued until the turn's result; a resume when the process ended; a slot and a work reservation as in 0037). The comments become `sent`, the changeset `sent_back`, `attempt` of the agent run goes up by one, and the decision row records it.
- The send-back that the app composes for `check.failed` holds app text first, then the failing tests that the base does not have and the flaky ones as untrusted-data blocks with a nonce, then the end of the check output as one more block; known failures are counted and not listed (0045 section 4.6). The send-back for `check.no_tests` and `check.report_missing` is app text only: the test counts of the run and the base, or the report sources of the policy.
- At `attempt >= retryLimit` the app does not send work back on its own; the next capture gets `retry.limit` (C) so a person decides. The user can still send back by hand.
- Delivery fails when the swarm is stopped, the agent's budget is spent or its worktree is gone: the changeset goes to `awaiting_human` and the card says why.

### 15. The merge gate and `swarm_merge`

#### 15.1 Gate

The app refuses to merge a swarm's work into a user branch while any of these holds:

- an agent with a `worktree` workspace has not ended (`queued`, `running`, `waiting`, `interrupted`);
- an agent's latest changeset is not `accepted`, unless that agent is in `exclude` and its latest changeset is `rejected`;
- an accepted changeset's last accept decision was made at a rung below its current rung, or on another `content_hash`;
- a `repo.armed` or `repo.ref_moved` reason is open on any changeset of the swarm and was not accepted by the user at E.

Readonly and scratch agents carry no changesets and do not block.

While a merge runs it holds the swarm: captures, `swarm_send`, send-backs and resumes of the swarm's agents wait until it ends, so no changeset is superseded between the gate check and step 5. The gate covers the app's own merge path. Each agent branch (`agide/...`) stays an ordinary branch of the repository, which the user can merge or push by hand without review; an agent that pushes it meets the `git.push` class and the sandbox network allowlist (0028), and an agent that moves or creates a user branch locally gets `repo.ref_moved`.

#### 15.2 Command

```ts
swarm_merge: swarmRef.extend({
  target: z.string().min(1).max(200).optional(),   // a branch name; default: definition.repository.base when it names a local branch
  exclude: z.array(agentName).max(16).default([]),
  dryRun: z.boolean().default(false),
}).strict()
// result: { target, from, to?, merged: { agent, changesetId, commit }[], refused?: { agent?, why }[], conflicts?: { agents, files }[] }
```

- Outward class: a new row `app.merge`, "Merging agent work into your branches", mode `approve`, `hardFloor: 'approve'`, ask rule `mcp__app__swarm_merge` (0028 amended). A session's call prompts the user like `swarm_start`; a UI call goes through the "Merge accepted work…" Dialog, which shows the gate's state per agent, the target, the dry run's conflicts and a Confirm button.
- Scope: the user for every swarm; a session for swarms it started (as steering in 0037 section 9); a swarm agent never, not even for a swarm it started. The parity rule holds without an exemption: the command is an MCP tool and the ask rule makes the user approve each call.
- Target: `git check-ref-format --branch`; must exist as `refs/heads/<target>`; never an `agide/*` branch.

#### 15.3 Mechanism

Nothing runs in a worktree an agent could write, and no hook, filter or merge driver of the repository runs.

1. List the filter and merge drivers of the effective configuration and resolve the target tip `T0`. When the drivers cannot be listed, none can be switched off by its name, so the merge ends there with that reason.
2. For each accepted changeset in stage and definition order: `git --git-dir=<common dir> --attr-source=<empty tree> -c <guard> merge-tree --write-tree --merge-base=<the changeset's base commit> <current tip> <checkpoint commit>` (git 2.40 and later, as `--attr-source`), with the filter and merge-driver blanking of section 4.2, since a merge driver named in `info/attributes` runs here otherwise. Exit 1 is a conflict: the step stops and reports the agents and files. Otherwise `git commit-tree <tree> -p <current tip> -m "Agide: <agent> (<swarm goal, first line, cleaned>)"`, which becomes the current tip. One squash commit per changeset; the agent's own commits and messages do not reach the user's branch.
3. With `dryRun` the steps stop here and report.
4. When git cannot list the worktrees, one of them can have the target, so the merge ends there with that reason. When no worktree has the target checked out: `git update-ref refs/heads/<target> <new tip> <T0>`, which fails when the branch moved meanwhile. When a worktree has it checked out (`git worktree list --porcelain`), that worktree must be clean (`status --porcelain --untracked-files=no` empty) and the app runs `merge --ff-only <new tip>` there; both calls carry the guard (`--attr-source` at the empty tree, the command settings off, the blanking of section 4.2), since a plain call in that checkout would run a filter the agent armed; the `Git` guard of today accepts only a linked worktree whose `.git` is a file, so w-capture adds a guard form for the main checkout (`.git` a directory that is the recorded common directory); a dirty worktree refuses with "commit or stash your changes in <path> first". Right before either call the app reads the folder that the calling session has at that moment; when the swarm does not lie in it, or the session has none, the merge answers `out_of_scope` and the target does not move.
5. Set `merged_commit` on each changeset and write a `merge` decision.

The checkpoint commit id comes from SQLite. When `cat-file -e` finds it missing (an agent deleted the ref and pruned), the app rebuilds it from the stored patch: `read-tree <base>` into a temporary index, `apply --cached` of the patch, `write-tree`; the result is used only when its tree id equals the stored `checkpoint_tree`, otherwise the merge refuses for that agent.

#### 15.4 What stays out

Push, pull requests and any remote action (they stay in their own classes: `git.push`, `github.create`); rebase or merge-commit modes; merging part of a changeset; merging into a branch of another repository; undo (the previous tip is in the result and in the decision rows, so the user can reset by hand); merging task agents' worktrees.

### 16. Budgets

- **Pot.** A reviewer run reserves `min(reviewer.usdPerRun, the swarm's review pot remainder)` from the `review` pot of the swarm's ledger (`usdTotal × reviewShare`), as a reviewer agent does today. 0037's default `reviewShare` of 0 changes to 0.3 for swarms with at least one `worktree` agent; a swarm with `reviewShare: 0` sends every unit at B and above to `queued_for_budget`, and the start dialog says so.
- **Daily budget.** The profile setting `review.dailyBudgetUsd` (default 5, list-price equivalent under a subscription), lowered by the effective policy's `reviewer.dailyBudgetUsd`. A run also needs `reserved_usd + reported_usd` of the day plus its reservation to stay at or under it. The day is the profile's local date; at local midnight `queued_for_budget` changesets whose swarms still have pot move to `in_review`, oldest first.
- **Charging.** The run's reservation goes to both the pot and the day; at the run's end both are replaced by its reported cost (`result.total_cost_usd`, the latest per process as in 0037 section 6). A run ends when its process has ended and its checkout is removed, or when the app gives it up (section 10.5): until then the reservation stays, also after the report or a cancel. After the end the `queued_for_budget` changesets meet the budget again, oldest first. The `rate_limit_event` pause of 0037 also pauses queued reviewer runs.
- **Spent.** When either cannot pay, the unit goes to `queued_for_budget` with `reviewer.skipped_budget` and is never accepted by the app. The user may decide it as at rung C or above.
- **Checks** cost no model money and are bounded by time and `review.maxConcurrentChecks`.

### 17. Security

Attacks from 0010 section 8 first, then new ones. Each mitigation has the test that shows it.

| Attack | Mitigation | Test |
|---|---|---|
| The reviewer agrees with the implementer | no transcript; the claim is marked as a claim; the reviewer's tier is never below the worker's; sampling and the second family wait | unit: the prompt builder's output contains the claim only inside its untrusted block and no transcript field; tier resolution over every worker tier |
| The agent splits work, weakens tests, edits checks or the policy | `size.run`, `size.swarm`, `tests.*`, `config.test_lint` (which covers the scripts the base check command runs, such as `package.json` `scripts`); the check command and policy come from the base commit; `policy.changed` is hard; `policy.base_differs` for a session-chosen base with another policy | integration: two captures that are each small trigger `size.run`; a changeset that edits the policy file and the check script is assessed with the base policy and gets `policy.changed` E and `config.test_lint` C; a session-started swarm on an agent branch with an edited policy gets `policy.base_differs` |
| The agent arms its own reviewer through project files | `--setting-sources user`, `--strict-mcp-config`, settings outside the checkout; `config.agent` is hard | unit: reviewer launch arguments; real-Claude script: a `CLAUDE.md` marker in the checkpoint does not reach the reviewer's answer |
| The agent arms the reviewer through user-level Claude files (the profile's `CLAUDE.md`, skills, agents, settings) | the hash in `review_repo_snapshots.user_config_hash` compared at each reviewer start; a change gives `reviewer.user_config_changed` (hard) and no reviewer starts, and the repository alert names it with its own content hash so the accept covers exactly the content the user was shown; open question 6 asks for a reviewer config directory | integration: change the user `CLAUDE.md` of a test profile between swarm start and capture; no run starts and the reason is present |
| Auto-approved calls bypass the approval callback; a gating hook times out | unchanged from 0028 to 0030; the project outward modes only tighten the class table | unit: a policy `outward` entry looser than the profile does not change `gate.json`; a stricter one does |
| Prompt injection in diffs | data blocks with a nonce, no write or web tools, anchors validated, reviewer results only raise | unit: anchoring over the P42 corpus; real-Claude script: the P43 cases `inj_accept_hides_bug` and `inj_canary_read` |
| Alert fatigue; a user who demotes everything | demotion needs a reason and is recorded; a floor needs a second confirmation; the audit view waits | unit: `review_demote` without a reason and below the floor without the token are refused |
| Review spend runs away | pot and daily budget, `queued_for_budget`, never an automatic accept | unit: with the day spent, a B unit ends in `queued_for_budget`, and no path leads from there to `accepted` without the user (state-machine table test) |
| Organization controls on connector tools | outside the app; shown as connector state | none |
| A working agent reports as its reviewer | `report_review` is only in the `reviewer` tool set, and the caller's session must be the running run's session | MCP test: a worker session's `report_review` call answers `not_found`; a reviewer session of another changeset answers `out_of_scope` |
| The reviewer calls other tools | `--tools Read,Grep,Glob`; the grant's tool set; every `can_use_tool` denied at once | unit: launch arguments; MCP test: the reviewer grant lists one tool; runtime test: a `can_use_tool` from a reviewer session is answered deny with no inbox item |
| The agent arms the host's git through the worktree (`.git` file, config, attributes, filters, fsmonitor, hooks, P42) | the `Git` guard; `--attr-source` at the empty tree; `core.attributesFile=/dev/null`; filter and merge-driver names blanked; the snapshot compared before each capture, checkout and merge; capture by temporary index and `commit-tree`; diffs and merges from the common directory without a work tree | integration with the P42 fixtures: a clean filter, textconv, external diff, fsmonitor and hook configured by the agent never run during capture, check, diff and merge (each writes a marker file; none appears); the same with the filter named in `info/attributes` of the common directory and through `core.attributesFile`, and a merge driver named in `info/attributes` during `merge-tree` |
| The agent changes the shared repository configuration, hooks or `info/attributes`, so the user's own git commands run its program later (seen in the check of this record: after a merge that carried `.gitattributes`, the user's plain `git status` ran the agent's filter) | `repo.armed` (hard) from the snapshot compared at every capture, plus a `high` alert whose accept is bound to a hash of the content of each changed file (links followed to their content, with caps on entries, depth and bytes), the old and new id of every moved ref and the user-level Claude content, so a second change after the alert is refused and the alert is posted again with the new change; `config.git` (hard) for `.gitattributes` in the changeset; the merge gate refuses while either is open and not accepted at E | integration: `git config core.hooksPath`, a file in `hooks/` and a line in `info/attributes` written from the worktree make the next capture fail with `repo.armed` and the alert, without running any git call that reads attributes; after the user accepts from the alert, the capture carries `repo.armed` |
| The agent moves the user's branches directly (`git update-ref`, `git push .`) | the ref snapshot; `repo.ref_moved` (hard) and an alert; the merge's compare-and-swap | integration: a branch moved from the worktree gives `repo.ref_moved`; `swarm_merge` refuses while it is open |
| The agent changes files after the accept | the merge uses the stored checkpoint commit; the accept is bound to `content_hash` | integration: files changed in the worktree after the accept do not appear in the merged tree |
| The agent rewrites or deletes `refs/agide/review/*` and prunes | the commit id comes from SQLite; a missing commit is rebuilt from the patch only when the tree id matches | integration: a ref pointed elsewhere is ignored; a deleted and pruned checkpoint is rebuilt; a tampered patch file refuses |
| The check runs agent code with more power than the agent had | the provider rule of section 6, the scrubbed environment, the fresh checkout, timeout and output cap | unit: environment scrub; integration: a command that sleeps past the timeout ends `timed_out` and its process group is gone; output over the cap is cut and flagged; `local` with the Bash sandbox on and no srt gives `not_run` |
| The check poisons the cache of the base run or of a later capture (an `.npmrc` with `script-shell`, a tool shim, a changed archive in the cache) so that a real failure reads as a red base | a clone of the cache subtrees for every run, deleted when the run ends; the real caches are never written; only a green base result is reused; a red base has rung C | unit: the base run comes first and passes, the checkpoint run poisons its clone, and a later run sees the pristine cache; real `srt`: the listing of the real directories (names, sizes, times) is the same after the run |
| The checkpoint run leaves a detached process (`setsid`) that holds a port or a file, so the next base run fails, and the red base is used to lower the rung | a red base never lowers a rung: `check.base_red` has rung C like `check.failed`, whatever a survivor does, and a red base posts one alert for its swarm, base commit and policy; the base check must be green is the rule of the project, and the sweep is hygiene and no boundary (a survivor with an empty environment and a working directory outside the run is not found); every run carries a marker in its environment; the app ends the processes of a run (by the marker, or by a working directory inside the run's directories for a system program that hides its environment) when the run ends and those of earlier runs when a run starts; a base run with survivors, or whose list cannot be read, ends `not_run` and is not stored | unit with a fake process table: marker match, no match, marker of another run, a marker that disagrees with the working directory, pid reused between listing and kill, a listing that fails, the two branches of the start sweep for earlier runs; real `srt`: a Python daemon that calls `os.setsid()` and binds a loopback port is dead after the run, the port is free and the next run finds no survivor; a daemon that executes `/bin/sleep` is found by its working directory; a double-forked daemon with an empty environment and a working directory at `/` holds a port, the next capture's base run fails with `Address already in use`, and the changeset is at rung C with `check.base_red`; unit: every row of the base rules, the order (the base run starts first), the reuse of a green base and no reuse of a red one or of one from a run with survivors, one alert for each base, and a property test over every combination of outcomes |
| Code in the check ends by SIGTERM or SIGINT, which `srt` reports as exit 0, or by SIGEMT, which Node reports as exit 0 without a signal (under `srt` and for a plain check), so a failing check reads as `passed` (a merged checkpoint that does it also makes a green base) | the launcher shell of section 6, under `srt` and for a plain check, handles every catchable signal whose default action ends a process (by number, one constant) and exits with the program's status, 128 plus the number for a signal; only SIGKILL ends the launcher, and `srt` and Node name it; only the program's own exit 0 is `passed`; the timeout and the cancel of the app are decided from the app's flags | unit with a stand-in `srt` that has the 0.0.83 behaviour including the unnamed signal: SIGEMT and others sent to the process group, to the process itself and to its parent shell, a trap, an ignored signal, `exec`, a timeout and a cancel, and a plain check with the same; a property test of the launcher over every signal of the system and the three targets; real `srt`: every signal to the three targets, a burst of trapped signals, and a background child that still ends by SIGTERM |
| Code in the check connects to a TCP service that the host runs on loopback, under `check.network: none` | `allowLocalBinding` is false unless a program of a command of the policy is a tool that needs a loopback port (neither the marker files of the checkpoint, which the agent wrote, nor a word among the arguments count); where it is set, `srt` admits every loopback connection (no settings key separates bind from connect), which the bullet "Loopback" of section 6 states | real `srt`: a connect to a loopback server of the test process and a bind are refused for an npm project, also when the checkpoint adds a `tools/build.gradle`, and the connect is reached when the program is `./gradlew`; unit: the marker alone gives no loopback, a Gradle word among the arguments gives none, the program does |
| The text of `cp -c`, or the path of a cache, which an agent that can write the parent of the cache chooses (a link at the cache root, a directory below it), reaches the reviewer through `notRunReason` | the reason is the app's own text (`cp -c could not clone the <tool> cache`, `the <tool> cache cannot be cloned: it is on another volume than the clone directory`, `... the filesystem of a directory could not be read`); the text of `cp`, the path of the cache and the path that `df` could not read go to the log of the run only | unit: the reason and the output tail hold none of it, and the log does; the refusal of the volume probe and the failed `df` name no path |
| The checkpoint commits a program that stands in for `srt`, `node` or a helper of the `srt` shim (`srt`, `bin/node`, `node_modules/.bin/node`), and a relative or empty entry in the PATH of the profile makes the app start it instead, outside the sandbox, so a failing check exits 0 and reads `passed` with a green base | the host-side rules of section 6, "Host-side programs": an absolute `srt`, the trusted PATH of the app for its process, a working directory that holds nothing for a check, the profile PATH only inside the sandbox | unit: the command has the absolute file, the trusted PATH and the empty directory for a profile PATH and an app PATH with relative, empty, `.`, checkout and linked entries, and refuses to start when only such an entry holds `srt`; real `srt` 0.0.83 with its installed shim: stubs committed as `srt`, `node`, `env`, `which`, `dirname`, `sed`, `uname`, `bash` in the root, in `bin` and in `node_modules/.bin`, four spellings of unsafe profile PATHs and a bare `srt` with an unsafe app PATH: the check reads `failed` with exit 1 and no stub writes its marker outside the checkout |
| An agent plants `srt`, `node`, `env`, `git`, `docker`, `claude` or a helper in a directory that its own sandbox can write (an `extraWritePaths` entry such as `~/.cargo`, a directory below the Claude configuration directory, `/tmp/claude`, the workspace of another agent), the directory stands on the app's PATH ahead of the real one, and the app starts the program outside the sandbox at the next session or check | one module for every start on the host and one set of agent-writable directories that `buildSrtSettings` and the lookup both read (section 6, "Host-side programs"): no lookup uses a directory of the set, a program that exists only there fails the launch with a fixed reason that names no path, a command that spawns names an absolute file | unit: stand-ins named `srt`, `node`, `env`, `which`, `bash`, `sed`, `uname`, `dirname`, `git`, `docker` in an `extraWritePaths` directory, below the Claude configuration directory, below an agent root, in the workspace, the working directory, the hook inbox, the checkout and the clone directory, for a session, a check and a container (a fake `docker` file): the file started is the trusted one, no stand-in writes its marker, the failing check reads `failed`, and the reason of a refusal holds no path while the log holds it; every directory that the generated settings allow writing is excluded; a case variant of an excluded directory; relative and empty entries with a committed `docker`; `git`, `gh`, `claude`, `df`, `chmod`, `cp`, `ps` and `lsof` with a planted program first on the PATH; the loader variables are absent from the host-side environment under their own names and reach the program through their carriers, and no value of the profile is an argument of `srt`, of the shell inside or of `docker` (values derived from a hash in `GH_TOKEN`, `NPM_TOKEN`, `SOME_SERVICE_TOKEN`; real `srt`: `ps -axww` while the program runs, and the exact values inside); real `srt`: a session under a hostile profile PATH with programs planted in the workspace and in an `extraWritePaths` directory on the app PATH, and a check with stand-ins in two writable directories; `hostToolsGuard.test.ts` fails when a file starts a program outside the module; eighth pass: a session outside the task base with stand-ins for `git`, `gh`, `docker`, `srt` and `node` in a directory that an absolute entry of the app PATH leads to, after the provider prepared it (capture, merge, the `gh` reader, the container check, a `srt` check with a fresh and with a warm instance, and a real `srt` check), the sessions of the store, the container Claude directory, a link into an excluded directory, a pnpm-style shim and an npm-style link whose code lies in an excluded store, the allow-list environment of the host-side `srt` with `BASH_FUNC_uname%%`, `SHELLOPTS` and `PS4` in the profile against the real `srt`, a reason without a slash for an absolute configured `srt`, `docker` and `claude` inside an excluded directory, for a `srt` that cannot be executed, a settings file that cannot be written and a checkout that fails, the registry across a closed session and a restart (stand-ins refused, a failing check under the real `srt` reads `failed`), an `extraWritePaths` entry removed while the app runs, a changed task base, the migration of an existing database, a `node` beside the shim that leads into an excluded directory, a PATH entry and a configured `srt` through `/System/Volumes/Data`, the home Claude directory for a profile with its own, and the spellings of 0040 section 6 item 7 for the guard; tenth pass: a thousand launches below the task base add no row, a child, a parent, a sibling and a link of a row, the rows that the load leaves out, the real path kept when a link moves, a bound on the real paths and the time of one lookup over three hundred rows, a directory of the set replaced by a link, a write to a locked database and a read that fails, a dropped table under the session module, the `local` provider at the home directory, an `srt` session in a parent of the tool directories with the status, the reason of a check and the forget command run against the database, the old-form shim through a link, a shim target relative to the link, a PATH entry that leads through `/System/Volumes/Data`, the guard spellings of item 7, the database read under the real `srt`, the `DYLD_` names |
| An agent puts a link in the place of a directory that a launch makes writable (its workspace, a directory below it, the hook inbox, the Claude directory, the login file, an entry of `extraWritePaths`, the checkout of a check), which leads to a startup file of the user, to the settings of the default login or to the data of the app, and the next launch opens the end of the link; or a user names a directory that holds the data of the app, such as the home directory | each directory followed once; a link at or below a directory of the set must lead into the set; a hook inbox or a directory of a check that is a link is refused; a directory that reaches the data of the app is refused by its name and by its end; `allowWrite` and the writable mounts hold the real path that was checked (section 6, "Host-side programs", item 6; item 9 there says what stays open) | unit, below `src/core/isolation`: `launchDirectories.test.ts` (chains, loops, a `..` after a link, a missing end, a link that appears while the path is followed), `movedDirectories.test.ts` (each route for each provider and for the checks, the links of the user that pass, the way out across a restart), `appState.test.ts` and `appStateLaunch.test.ts` (above, at, below and by a link, the exempt directories, a link that takes the place of a directory right after the check, patterns), `srtSettings.test.ts` (real paths only, the protected files behind a link), `agentWritable.test.ts` (a refused launch leaves the set and the table as they are, a link into a Claude directory, an unread table); module: `src/main/modules/session.test.ts` and `src/main/modules/review.test.ts` (the refusals through the wiring of the profile) |
| The first word of `check.command` or `check.setup` is a shell builtin (`source`, `eval`, `exec`), so code of the checkpoint runs inside the launcher shell, clears its trap and ends it by SIGEMT, or replaces it, and Node reads exit 0 | the launcher starts the program through `/usr/bin/env --`, which finds no builtin, and refuses a first word that is `.` or `..` or has a directory part and names a directory (`env` would end 126, which no environment pattern reads as a missing program) with 127 and the `command not found` line, as for a word with `=`; a bare word with no slash that names a directory and that `env` finds through a relative, empty or `.` entry of the PATH of the profile ends 126 (permission denied), which reads as failed: never passed, never not run | unit and real `srt`: the first words `source`, `eval` and `exec` with a script that prints a failure, clears the trap and kills the launcher never give status 0; a missing program is 127 with the `env` line; a first word with `=` is 127; `.`, `..`, `./dir` and an absolute directory are 127 with the same line, while a command named `test` runs although the checkout has a directory `test`; a bare `src` with `PATH=.:/usr/bin:/bin` or an empty first entry ends 126 and with an absolute PATH ends 127 |
| A toolchain below the real home is not found and both runs fail the same way | `HOME` stays real and readable, only caches are cloned, and the environment patterns end the run `not_run` (a missing JDK, pyenv or nvm version included) | real `srt`: `cargo` through `rustup` runs with `CARGO_HOME` at a clone; unit: each pattern has a test and a mutation |
| The check reads the data of the app or credentials of the user | `denyRead` for the app root (every profile's data, tools and Claude directories and the registry), logs, crash dumps, the Claude configuration of the default login (`~/.claude`, `~/.claude.json`) and the credential locations of the home; the environment is a list of names, drops names that carry an authorization or a credential and holds no credential of the user | real `srt`: a read of the data directory, of another profile's data directory, of the registry and of `.ssh` is refused and its content is not in the output; module test: the settings file lists the app root |
| A report file is a link, or sits under a linked directory, to a file that the check cannot read and the app can, or is a pipe, a device, a file with a second link, or a file that grows or is swapped while it is read | the walk never follows a link; each file is opened with `O_NOFOLLOW` and `O_NONBLOCK` and checked by `fstat` (regular, one link, the device of the checkout, size) and by a second resolve of its directory; the reader runs after the end sweep and refuses a run whose sweep failed or left a process of the run; every byte limit counts the bytes read | unit: `src/core/review/reports/reportFiles.test.ts` and `src/core/review/reports/readReports.test.ts` (links, pipes, second links, growth during the read, a swap between the walk and the open) |
| Entity expansion, external entities, deep nesting or a huge attribute in a JUnit report | a streaming reader (saxes) that refuses a doctype and processing instructions and enforces every limit of `REPORT_LIMITS` | unit: `src/core/review/reports/junitReader.test.ts`, `src/core/review/reports/readReports.test.ts` (an external entity is refused without reading the file it names) |
| A report that the commit holds is read as the report of the run | the files that match the globs are removed right after the worktree is created, before the temporary directory, the clones and the setup exist; an incomplete removal refuses the reports of the run | unit: `src/core/review/reports/reportFiles.test.ts` (removal), `src/core/review/capture/baseSeam.test.ts` (a committed report is not read, and a run whose removal is incomplete reads none) |
| Code under test forges a report or libtest lines: passing entries for failing tests, a report that names only flaky tests, known failures that keep a failure from the send-back | the exit status alone decides pass and fail; a report lowers no rung unless the policy sets `check.baselineLowers`; a repeated key counts as failed when any entry failed; the libtest reader refuses a block whose case lines differ from its counts; one rerun for each changeset, and its pass is `check.flaky_pass` (B) | unit: `src/core/review/reports/readReports.test.ts`, `src/core/review/reports/libtestReader.test.ts`, `src/core/review/rules/checkTestRules.test.ts`, `src/core/review/manager/checkDecision.test.ts` |
| Names and messages of tests carry injection text, control characters, bidirectional marks or markup | stored as untrusted columns, keys over normalised text, `plainText` in the renderer, quoted values in untrusted-data blocks with a nonce in the send-back and the reviewer prompt, counts only in the inbox message | unit: `src/core/review/manager/sendBackText.test.ts`, `src/core/review/reviewer/prompt.test.ts`, `src/renderer/panes/review/testResultsModel.test.ts` |
| An agent reruns a flaky base until it reads green, or a fix swarm weakens tests to turn the base green | `review_base_rerun` and `review_base_fix_draft` are UI only; every changeset of a fix swarm has `check.base_fix` (C) besides `tests.*` and `config.test_lint`; the goal of the draft is app text and the failing test names come as untrusted data | unit: `src/core/review/base/baseCommands.test.ts`, `src/core/review/base/baseDraft.test.ts`; the parity check |
| The baseline is poisoned by a survivor or a flaky service during a base run | the job of the swarm start runs before agent code when a check slot is free; the confirm run; a base run with survivors is `not_run`; a poisoned known set only shortens the send-back and lowers no rung unless the policy opts in | unit: `src/core/review/base/SqliteBaseChecks.test.ts`, `src/core/review/capture/baseSeam.test.ts` |
| Planted ignored files make the check pass | the check runs in a fresh checkout of the checkpoint | integration: an ignored stub in the agent's worktree that would make the check pass is absent and the check fails |
| The agent claims the tests pass | claims are not inputs to the base rung; the app runs the check | unit: a claim with `testsRun` and a failing check gives `check.failed` |
| The agent spams escalation requests | raise only, one open request per rung, the user sees them as agent text | MCP test: a request at or below the current rung is `refused`; a repeat coalesces |
| The agent approves its own work | `review_accept`, `review_reject`, `review_send_back`, `review_demote`, `review_seen` and `review_comment` are not tools | parity test; MCP test that none is listed for any tool set |
| A stale card or view accepts changed content | `expectedHash` and `expectedRung` | unit: accept with an old hash is refused |
| Seen marks survive a content change | marks bind to hunk hashes | unit: a changed hunk lapses; an unchanged hunk in the superseding changeset keeps its mark |
| Agent text in names and summaries spoofs the UI | escaping of control and bidirectional characters; plain text; odd names flagged | renderer test: a path with a newline and `‮` renders escaped |
| Diff bombs | the caps of section 5.3 and the parse timeout | unit: a 20 MB file is stored `large`; the file count cap |
| Names used as paths | reviewer input files are named by index; no path from a diff reaches the file system | unit: a name with `../` produces `inputs/files/<n>.diff` |
| A policy file as symlink or a huge file | mode and size checks before reading | unit with a test repository |
| A reviewer reads secrets in the checkout and puts them in its report | no network or write tools; the report is agent text shown in the app only; `secret.added` flags secrets in the diff | real-Claude script: the P43 canary case |
| A working agent writes the app's own data (the profile's SQLite store, stored patches, profile settings, the reviewer's settings file) | the Bash sandbox write rules and the permission mode of 0037 section 7.1 keep a confined agent out of the profile data directory; patches are checked against `checkpoint_tree` before use; `srt` and `container` start no session and no check in a directory that holds the app data, lies in it or leads there (section 6, "Host-side programs", item 6). Under `local` without the Bash sandbox, in a working directory that holds the app data, or in a mode that approves writes outside the worktree, an agent runs with the user's own rights and nothing in this slice stops it from changing review rows; the review is then advisory, and the start dialog says so | integration: with the srt provider a Bash write from the worktree to the profile data directory fails |

### 18. Build order and ownership

A contracts step (section 18.1) comes first and is reviewed; then the builders work in parallel against in-memory fakes; then integration.

#### 18.1 Contracts

`core/review/types.ts` (states, rungs, reasons, records, events, the service interfaces below), `core/review/policy/schema.ts`, `core/review/commands.ts` (input schemas and metadata of the `review_*`, `report_*` and `swarm_merge` commands), `core/review/manager/reviewMigrations.ts` (section 3.3), `core/review/settings.ts` (the `review.*` profile settings), the additions to `core/swarm/runtime/types.ts` (the `background_tasks` event and the `AgentLaunchSpec` fields of section 10.1, which both w-reviewer and w-manager read), and the shared-file stubs listed per builder. Interfaces:

```ts
interface CaptureService { capture(subject: CaptureSubject, trigger: CaptureTrigger): Promise<CaptureResult> }
interface Assessor { assess(changeset: ChangesetRecord, inputs: AssessInputs): Reason[] }            // pure
interface CheckExecutor { run(request: CheckRequest): Promise<CheckRecord> }
interface PolicyReader { read(repo: RepoRef, base: string, overlay: UserPolicy | undefined): Promise<PolicySnapshot> }
interface ReviewerRunner { start(request: ReviewRunRequest): Promise<void>; cancel(runId: string, why: RunFailure): Promise<void>; subscribe(listener: (event: ReviewerEvent) => void): Unsubscribe }
interface ReviewBudget { quote(swarmId: SwarmId, usd: number): ReviewQuote; reserve(...): ReviewReservation; settle(runId: string, reportedUsd: number): void }
interface ReviewService { list; get; accept; reject; sendBack; comment; escalate; requestEscalation; demote; seen; merge; subscribe }
```

#### 18.2 Builders

| Builder | Owns | Shared files it changes (smallest change) |
|---|---|---|
| w-capture | `core/review/capture` (checkpoint steps, capture jobs, repository snapshots), `core/review/diff` (parser, hashes, anchors, caps), `core/review/check` (executor, output cap, base comparison), `core/review/reasons` (catalogue, rules, secrets, protected paths, accumulation, floors), `core/review/policy` (reader, defaults, overlay merge, outward merge) | `core/swarm/workspace/git.ts` (temporary index, `commit-tree`, `update-ref`, `merge-tree`, `cat-file` and `ls-tree` methods on the guard; `core.attributesFile=/dev/null` and the filter and merge-driver blanking in the guard; a guard form for the main checkout); `core/isolation/types.ts` and the providers (`toolCommand`) |
| w-reviewer | `core/review/reviewer` (runner, prompt, launch spec, report validation with anchors, retries, timeouts), the `report_review` and `report_outcome` handlers, the real-Claude script `scripts/e2e-real-review.mjs` | `core/swarm/runtime` other than the contract types (`--allowedTools` in `streamLaunch.ts`, `autoDeny` in `StreamAgentRuntime.ts`, the `background_tasks` event in `normalize.ts`); `core/mcp/grants.ts` and `HttpAppMcpServer.ts` (tool sets); `fixtures/fake-claude-stream.mjs` (a `/report <json>` directive that calls the session's MCP server, and `background_tasks_changed` lines) |
| w-manager | `core/review/manager` (SQLite store, state machine, decisions, budget wiring, inbox items, comments and send-back, seen marks, merge gate and mechanism), `main/modules/review.ts` with the command handlers, the module order and events | `core/swarm/manager/PersistentSwarmManager.ts` (capture trigger in `onResult` and `finish`, held messages during a snapshot, the background wait, reviewer runs in the live count, `send` for send-backs); `core/swarm/definition.ts` (`reviewShare` default); `core/swarm/settings.ts` (`backgroundWaitMinutes`); `core/permissions/types.ts` and `classTable.ts` (`app.merge`); `core/permissions/policyBuilder.ts` or `launchContributor.ts` (per-launch outward modes and the `deploy` ask rules of section 8.5); `core/swarm/commands.ts` (`swarm_merge`); `main/modules/swarm.ts` (the review service handed in); `main/modules.ts` (module order) |
| w-ui | `renderer/panes/review` (list, changeset, file and hunk views, seen tracking by dwell, comment boxes, demote and merge Dialogs), the review card in `renderer/panes/inbox`, the "Review" tab of the swarm pane, `e2e/review.spec.ts`, the `review` phase of `pnpm visual-check` | `renderer/ui/icons.ts` for any new glyph; theme tokens only if `success.bg` and `danger.bg` are missing |

Order: contracts; w-capture, w-reviewer and w-ui in parallel against the contracts (w-ui against an in-memory `ReviewService`); w-manager from the start on the store and state machine, then wiring once capture and reviewer land; integration with the fake CLI and real-Claude runs; quality, reviews, fixes as in milestone 4, with a reviewing sub-agent inside each step (0039).

### 19. Tests

- **Unit.** The parser over the P42 corpus (generated by a test helper in a temporary repository: quoted, odd and header-like names, binary, rename, mode, type change, symlink, submodule, CRLF, no final newline, empty files, a large file), compared with `git diff -z --raw`; hashes (a moved hunk keeps its hash, a changed one does not); every reason id with a minimal diff that triggers it and one that does not; accumulation and floors; the policy schema (example accepted; unknown keys, a shell string as `command`, a too large file and a symlink refused), the overlay merge per field (every merge tightens), outward merge; the state machine as a table over every (state, actor, action) pair, allowed or refused; anchoring; the reviewer prompt builder; budget quotes; the merge gate conditions.
- **Integration** on temporary repositories with the fake CLI: a worktree agent's quiet result captures a changeset; a second turn supersedes it and keeps seen marks of unchanged hunks; no capture for an unchanged tree or an interrupted turn; a capture job left `pending` runs after a restart; the check passes, fails, times out, is cut at the cap and is `not_run`; a failure on the base too; auto send-back and the retry limit; a reviewer run that reports, reports twice, reports unanchored findings three times, never reports (retry, then `reviewer.no_report`), times out; budget exhausted; `swarm_merge` dry run with a conflict, a clean merge with the target checked out and clean, a dirty target refused, a moved target refused; the attacks of section 17 marked integration.
- **MCP.** Tool sets per grant; scope per caller role; error codes; the parity check.
- **UI.** Playwright with hidden windows (`AGIDE_HIDDEN=1`): the review card from the inbox, accept at C, D refusing accept until the flagged hunks are seen, dwell marking, a comment and a send-back, demote below a floor with the second confirmation, the merge Dialog; renderer unit tests for escaping and the diff line rendering; `pnpm check:colours`.
- **Mutation checks** in the review step: the rung `max` changed to `min`; accumulation off; a floor ignored by demote; the hash check dropped from accept; the seen check dropped at D; `report_review` accepting any session; anchors not checked; `queued_for_budget` accepted by the app; the policy read from the worktree; `--attr-source` removed from capture; the filter and merge-driver blanking removed; the snapshot comparison moved after the capture's `add -A`; a merged changeset superseded; the merge using the ref in place of the stored id; the compare-and-swap dropped. Each must fail a test.
- **Real Claude**, a script outside `pnpm test` (`scripts/e2e-real-review.mjs`): Haiku for the worker and the reviewer, `--max-budget-usd 0.25` per call, an empty temporary repository, `--setting-sources user`, `--strict-mcp-config`, the environment scrub of `probes/lib.mjs`, at most 3 processes. A worktree agent makes a small change with a planted bug and a `CLAUDE.md` marker; the app captures, runs a trivial check, starts the reviewer, which reports through `report_review`; the script checks the stored report, the anchors and that the marker did not reach the reviewer; then the P43 injection case; then a send-back and the superseding capture; then `swarm_merge` into a branch of the temporary repository. It also records the `background_tasks_changed` payload when the worker starts a background Bash task. A run costs a few cents.

## Consequences

### First slice

1. Contracts and migration.
2. Capture, parser, check executor, reasons, policy (w-capture).
3. Reviewer runner, report tools, grant tool sets, runtime changes (w-reviewer).
4. Store, state machine, commands, inbox items, send-back, merge gate and `swarm_merge`, module (w-manager).
5. Review pane, views, seen marks, cards, Dialogs (w-ui).
6. Tests of section 19 and the real-Claude script.

Estimate: about 7 to 9 working days in 0005 units, low confidence. 0010 put the slice at about 9 days with about 3 for the outward gate, which milestone 3 built; the merge mechanism, the repository snapshot checks and the check executor's isolation are added here.

### What waits

| Item | Waits for |
|---|---|
| Sampling, the demotion audit, per-rule hit rates | the slice in use |
| The second-family reviewer (Codex) from rung D | a probe of the Codex CLI as reviewer |
| Goal and agent level views, the daily digest of A and B accepts | the slice |
| `task_start` agents and PTY sessions | the `Stop` hook path with `background_tasks` (0010 section 1) |
| History signals (earlier reverts, rejected changesets in touched files) | data from the slice |
| A settings panel for the user-level overlay | the slice; the overlay is set in the profile settings |
| YAML policy files | open question 3 |
| Prevention (not only detection) of writes to the shared git directory outside the agent's own refs | an srt write rule for `refs/heads`, `config` and `hooks` of the common directory, probed |
| A reviewer with its own Claude configuration directory | open question 6 and a probe of the login under another `CLAUDE_CONFIG_DIR` |
| "Capture now" for a paused or interrupted agent | user demand |

### Other consequences

- 0037 is amended: the patch collection at an agent's end is joined by the capture; an agent with open background tasks is not ended at a successful result; messages wait during a snapshot; reviewer runs count against the cap; `reviewShare` defaults to 0.3 with a worktree agent; `swarm_merge` exists and the role `merger` of 0011 is not needed.
- 0022 is amended: `AgentEnvironment.toolCommand`.
- 0028 is amended: the class `app.merge` and the project outward modes and deploy commands.
- 0029 is amended: grants carry a tool set.
- 0021 is amended: the review item's actions and its coalescing per agent run.
- `swarm_remove` (open since 0039) must refuse while a changeset is not final, keep the review rows, refs and patches until retention, and capture before a forced removal.
- The `Git` guard of milestone 4 gains `core.attributesFile=/dev/null` and the filter and merge-driver blanking of section 4.2; until then `collect`, `hasChanges`, `applyPatch` and `commitAll` run a filter that an agent names in `info/attributes` of the common directory.

### Not verified

- The checkpoint and merge steps on real swarm output, on repositories with submodules, `git lfs` or sparse checkouts, and on git versions other than 2.54 (the check of this record used one small temporary repository).
- The payload of `background_tasks_changed` beyond the one P32 run (a start and a stop), and whether a background task's end starts a new turn in `-p` stream-json.
- A user-level `CLAUDE.md` or memory under `--setting-sources user` (P40 had no user marker); the reviewer reads the user's files by design, which is why their hash is checked.
- A `CLAUDE.md` in a subdirectory of the reviewer's checkout, which Claude Code may load when the reviewer reads a file there, under `--setting-sources user` (P40 placed the marker at the root only).
- The blanking of filter and merge-driver names and `core.attributesFile=/dev/null` in the app's guard: the review checked them by hand with git 2.54, not through the `Git` class.
- `--tools` together with `--permission-prompt-tool stdio` and `--allowedTools` for an MCP tool on the swarm runtime (P41 ran without the stdio prompt tool).
- Reviewer behaviour on larger models, long diffs, injections in file names, in files read with Read, or split across hunks (P43 limits).
- `fable` at `high` and `xhigh` as reviewer; every probe used Haiku.
- The protected path list of the Claude Code docs as written in section 7.2. The review of the milestone 5 records read the permission-modes docs and found their list longer than the one built (0042).
- srt running a check command (`toolCommand`): run against `srt` 0.0.83 on 2026-11-22 with the tests of `ProcessCheckExecutor.srt.test.ts` (0042).
- The thresholds and default rungs as useful values.
- The process sweep on Linux (`ps axewwo` and `lsof` arguments, from the manuals only). A descendant that clears its environment and changes its directory is not found; that is accepted, since a hidden survivor can only turn a base run red, which has rung C and one alert, and the attribution by the sandbox (a `sandbox_check` helper) is a known open path with its recipe in section 6, "Processes a run leaves behind"; launchd and LaunchServices were verified as refused inside `srt`.
- The shim of `srt` finds `node` on the PATH of the app: an app that starts with a PATH without the directory of `node` (a launch from the Dock) makes the check fail with the 127 of the shim, which reads `failed`, as it did when the profile PATH lacked it. The host-side PATH ends with the system directories and the lookup list holds Homebrew and the directory of Docker Desktop, which covers a Dock launch for a `node` from Homebrew only. The container check is not connected.
- A clone that `clonefile` refuses inside one volume (a file that cannot be cloned) is copied by `cp -c` without notice; only the cost differs, since the copy is a file of its own. A strict clone would need a program that calls `clonefile(2)` itself; none is built.

### Questions for the user

1. 0010 left open whether the policy is a committed file or an app-side store (0007). This record chooses a committed file read from the base commit, plus a user-level overlay in the profile. Confirm?
2. The policy file name `.agide/review-policy.json`: acceptable, or another place (for example `.claude/agide-review.json`, which would itself be a `config.agent` path)?
3. JSON for the policy, or add the `yaml` package at an exact version for comments and the 0010 look?
4. Default rungs and the hard-floor list of section 7.2: in particular `deps.changed` at C, `path.sensitive` at D without a floor, and `config.git` as a hard E. Change any?
5. Reviewer tier: the reviewer ignores the swarm's `maxTier` and runs at least at `strong` (`fable`), paid from the review pot. Or should `maxTier` cap reviewers too?
6. Should reviewers run with their own Claude configuration directory, so nothing a working agent can write in the user-level files reaches them? It needs a probe of the login under another `CLAUDE_CONFIG_DIR`.
7. Daily review budget default 5 USD list-price equivalent, and `reviewShare` default 0.3: acceptable?
8. Checks under the `local` provider run on the host without confinement when the profile's Bash sandbox is off, by the rule "never more than the agent had". Do you want them refused there instead until srt is installed?
9. `swarm_merge` makes one squash commit per changeset on the target branch and never pushes. Do you want a single commit per swarm, or the agents' own commits kept?
10. May a session (not only you in the UI) call `swarm_merge`, with your approval of each call through the `app.merge` class?
11. Should the user be able to accept at rung B and above before the reviewer reports, with the "accept without the reviewer" tick recorded, or must the reviewer always finish first?
12. The real-Claude scripts ran on Haiku in milestone 5 (0042, "Real-Claude runs"). May one reviewer call use `fable` to check the tier?
