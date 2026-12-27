import { transaction } from '../../store/Store';
import type { StatementSync } from 'node:sqlite';
import { z } from 'zod';
import type { SessionId } from '../../session/types';
import { migrate, type Database } from '../../store/Store';
import type { SwarmId } from '../../swarm/types';
import { BASELINE_STATES, failureSetsSchema, testRunSummarySchema, type Baseline, type FailureSets, type TestFailure, type TestRunSummary } from '../reports/types';
import type {
  ReportOutcomeInput,
  ChangesetFile,
  ChangesetId,
  ChangesetRecord,
  CheckRecord,
  DecisionRecord,
  Hunk,
  PolicySnapshot,
  Reason,
  ReviewReport,
  ReviewRunRecord,
  Rung,
  SeenMark,
  StoredFinding,
  StoredReason,
  ThreadMessage,
  ThreadRecord,
  ThreadAnchor,
} from '../schemas';
import {
  outcomeClaimSchema,
  anchorSnapshotSchema,
  changesetFileSchema,
  changesetSchema,
  checkRecordSchema,
  decisionSchema,
  FINAL_STATES,
  hunkSchema,
  policySnapshotSchema,
  reviewReportSchema,
  reviewRunSchema,
  seenMarkSchema,
  storedFindingSchema,
  storedReasonSchema,
  threadSchema,
} from '../schemas';
import { ReviewError, type ChangesetFilter, type ChangesetStore, type ChangesetUpdate, type TestRunStore } from '../types';
import { REVIEW_MODULE, reviewMigrations } from './reviewMigrations';
import { readStored, UNREADABLE, unreadableReason } from './storedData';
import { refuseBaselineOutsideLimits, refuseTooManyFailures } from './testRunLimits';

type Row = Record<string, unknown>;
type Param = string | number | null;

const json = (value: unknown): string => JSON.stringify(value);
const flag = (value: unknown): boolean => {
  if (value !== 0 && value !== 1) throw new Error(UNREADABLE);
  return value === 1;
};
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const numeric = (value: unknown): number => typeof value === 'number' ? value : NaN;
const num = (value: unknown): number | null => (value === null || value === undefined ? null : numeric(value));
const bit = (value: boolean): number => (value ? 1 : 0);
const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(', ');

function rawChangesetOf(row: Row): ChangesetRecord {
  return {
    id: row['id'] as string,
    swarmId: row['swarm_id'] as string,
    agent: row['agent'] as string,
    sessionId: row['session_id'] as string,
    seq: numeric(row['seq']),
    attempt: numeric(row['attempt']),
    trigger: row['trigger'] as ChangesetRecord['trigger'],
    repoPath: row['repo_path'] as string,
    commonDir: row['common_dir'] as string,
    baseCommit: row['base_commit'] as string,
    headCommit: row['head_commit'] as string,
    checkpointCommit: row['checkpoint_commit'] as string,
    checkpointTree: row['checkpoint_tree'] as string,
    contentHash: row['content_hash'] as string,
    policyHash: row['policy_hash'] as string,
    patchPath: row['patch_path'] as string,
    fileCount: numeric(row['file_count']),
    added: numeric(row['added']),
    removed: numeric(row['removed']),
    workerTier: row['worker_tier'] as ChangesetRecord['workerTier'],
    claim: row['claim'] === null ? null : (JSON.parse(row['claim'] as string) as ChangesetRecord['claim']),
    telemetry: JSON.parse(row['telemetry'] as string) as ChangesetRecord['telemetry'],
    state: row['state'] as ChangesetRecord['state'],
    rung: row['rung'] as Rung,
    floor: row['floor'] as Rung,
    supersedes: text(row['supersedes']),
    mergedCommit: text(row['merged_commit']),
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

function rawFileOf(row: Row): ChangesetFile {
  return {
    changesetId: row['changeset_id'] as string,
    idx: numeric(row['idx']),
    status: row['status'] as ChangesetFile['status'],
    oldPath: text(row['old_path']),
    newPath: text(row['new_path']),
    oldMode: text(row['old_mode']),
    newMode: text(row['new_mode']),
    oldBlob: text(row['old_blob']),
    newBlob: text(row['new_blob']),
    similarity: num(row['similarity']),
    kind: row['kind'] as ChangesetFile['kind'],
    added: numeric(row['added']),
    removed: numeric(row['removed']),
    oddName: flag(row['odd_name']),
    fileHash: row['file_hash'] as string,
  };
}

function rawHunkOf(row: Row): Hunk {
  return {
    changesetId: row['changeset_id'] as string,
    fileIdx: numeric(row['file_idx']),
    idx: numeric(row['idx']),
    oldStart: numeric(row['old_start']),
    oldLines: numeric(row['old_lines']),
    newStart: numeric(row['new_start']),
    newLines: numeric(row['new_lines']),
    section: text(row['section']),
    body: row['body'] as string,
    hunkHash: row['hunk_hash'] as string,
  };
}

function rawReasonOf(row: Row): StoredReason {
  return {
    changesetId: row['changeset_id'] as string,
    id: row['reason_id'] as string,
    subject: row['subject'] as string,
    source: row['source'] as StoredReason['source'],
    evidence: JSON.parse(row['evidence'] as string) as Record<string, unknown>,
    minRung: row['min_rung'] as Rung,
    hard: flag(row['hard']),
    createdAt: row['created_at'] as string,
  };
}

/** The check columns and, from a left join on `review_test_runs` as `t`, the counts of its test run. */
const CHECK_SELECT = `SELECT c.*, t.status AS t_status, t.source AS t_source, t.refusal AS t_refusal, t.files AS t_files, t.bytes AS t_bytes,
  t.executed AS t_executed, t.passed AS t_passed, t.failed AS t_failed, t.skipped AS t_skipped
  FROM review_checks c LEFT JOIN review_test_runs t ON t.check_id = c.id`;

function testsOf(row: Row): TestRunSummary | undefined {
  if (row['t_status'] === null) return undefined;
  return {
    source: text(row['t_source']) as TestRunSummary['source'],
    status: row['t_status'] as TestRunSummary['status'],
    refusal: text(row['t_refusal']),
    files: numeric(row['t_files']),
    bytes: numeric(row['t_bytes']),
    executed: numeric(row['t_executed']),
    passed: numeric(row['t_passed']),
    failed: numeric(row['t_failed']),
    skipped: numeric(row['t_skipped']),
  };
}

function rawCheckOf(row: Row): CheckRecord {
  const tests = testsOf(row);
  return {
    id: row['id'] as string,
    changesetId: text(row['changeset_id']),
    target: row['target'] as CheckRecord['target'],
    commitId: row['commit_id'] as string,
    policyHash: row['policy_hash'] as string,
    command: JSON.parse(row['command'] as string) as string[],
    outcome: row['outcome'] as CheckRecord['outcome'],
    notRunReason: text(row['not_run_reason']),
    exitCode: num(row['exit_code']),
    signal: text(row['signal']),
    durationMs: num(row['duration_ms']),
    outputPath: text(row['output_path']),
    outputTail: text(row['output_tail']),
    truncated: flag(row['truncated']),
    ...(tests === undefined ? {} : { tests }),
    ...(row['rerun_of'] === null ? {} : { rerunOf: row['rerun_of'] as string }),
    startedAt: row['started_at'] as string,
    endedAt: text(row['ended_at']),
  };
}

function rawFailureOf(row: Row): TestFailure {
  return { key: row['test_key'] as string, suite: row['suite'] as string, name: row['name'] as string, status: row['status'] as TestFailure['status'], message: text(row['message']) };
}

function rawBaselineOf(row: Row): Baseline {
  return {
    commitId: row['commit_id'] as string,
    policyHash: row['policy_hash'] as string,
    jobId: row['job_id'] as string,
    state: row['state'] as Baseline['state'],
    known: JSON.parse(row['known'] as string) as string[],
    flaky: JSON.parse(row['flaky'] as string) as string[],
    executed: numeric(row['executed']),
  };
}

function rawRunOf(row: Row): ReviewRunRecord {
  return {
    id: row['id'] as string,
    changesetId: row['changeset_id'] as string,
    attempt: numeric(row['attempt']) as 1 | 2,
    sessionId: text(row['session_id']),
    model: row['model'] as string,
    effort: row['effort'] as string,
    promptVersion: text(row['prompt_version']),
    state: row['state'] as ReviewRunRecord['state'],
    failure: text(row['failure']) as ReviewRunRecord['failure'],
    pid: num(row['pid']),
    reservedUsd: numeric(row['reserved_usd']),
    reportedUsd: numeric(row['reported_usd']),
    rejectedCalls: numeric(row['rejected_calls']),
    queuedAt: row['queued_at'] as string,
    startedAt: text(row['started_at']),
    endedAt: text(row['ended_at']),
    settledAt: text(row['settled_at']),
  };
}

function rawFindingOf(row: Row): StoredFinding {
  return {
    idx: numeric(row['idx']),
    fileIdx: numeric(row['file_idx']),
    side: row['side'] as StoredFinding['side'],
    line: numeric(row['line']),
    hunkHash: row['hunk_hash'] as string,
    onChangedLine: flag(row['on_changed_line']),
    severity: row['severity'] as StoredFinding['severity'],
    title: row['title'] as string,
    body: row['body'] as string,
  };
}

function rawDecisionOf(row: Row): DecisionRecord {
  return {
    id: row['id'] as string,
    changesetId: row['changeset_id'] as string,
    actor: row['actor'] as DecisionRecord['actor'],
    actorSessionId: text(row['actor_session_id']),
    action: row['action'] as DecisionRecord['action'],
    fromState: row['from_state'] as DecisionRecord['fromState'],
    toState: row['to_state'] as DecisionRecord['toState'],
    fromRung: row['from_rung'] as Rung,
    toRung: row['to_rung'] as Rung,
    contentHash: row['content_hash'] as string,
    reason: text(row['reason']),
    createdAt: row['created_at'] as string,
  };
}

const SNAPSHOT = threadSchema.shape.snapshot;

/** The stored snapshot is the snapshot itself, with the earlier one under `previous` after a move. */
function snapshotJson(thread: ThreadRecord): string {
  return JSON.stringify(thread.previousSnapshot === undefined ? thread.snapshot : { ...thread.snapshot, previous: thread.previousSnapshot });
}

function anchorOf(row: Row): ThreadAnchor {
  const level = row['level'] as ThreadAnchor['level'];
  if (level === 'changeset') return { level };
  const base = { filePath: row['file_path'] as string, fileIdx: numeric(row['file_idx']) };
  if (level === 'file') return { level, ...base };
  return { level, ...base, side: row['side'] as 'new' | 'old', startLine: numeric(row['start_line']), endLine: numeric(row['end_line']), hunkHash: text(row['hunk_hash']) };
}

function messageOf(row: Row): ThreadMessage {
  return {
    id: row['id'] as string,
    author: row['author'] as ThreadMessage['author'],
    sessionId: text(row['session_id']),
    body: row['body'] as string,
    replyState: text(row['reply_state']) as ThreadMessage['replyState'],
    state: row['state'] as ThreadMessage['state'],
    sentIn: text(row['sent_in']),
    createdAt: row['created_at'] as string,
  };
}

function rawThreadOf(row: Row, messages: readonly ThreadMessage[]): ThreadRecord {
  const stored = JSON.parse(row['snapshot'] as string) as Record<string, unknown>;
  const { previous, ...rest } = stored;
  return {
    id: row['id'] as string,
    scope: row['scope'] as string,
    changesetId: row['changeset_id'] as string,
    anchoredIn: row['anchored_in'] as string,
    anchor: anchorOf(row),
    snapshot: SNAPSHOT.parse(rest),
    ...(previous === undefined ? {} : { previousSnapshot: anchorSnapshotSchema.parse(previous) }),
    anchorState: row['anchor_state'] as ThreadRecord['anchorState'],
    state: row['state'] as ThreadRecord['state'],
    messages: [...messages],
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
    resolvedAt: text(row['resolved_at']),
  };
}

function rawPolicyOf(row: Row): PolicySnapshot {
  return {
    hash: row['hash'] as string,
    source: row['source'] as PolicySnapshot['source'],
    repoPath: row['repo_path'] as string,
    baseCommit: row['base_commit'] as string,
    projectJson: text(row['project_json']),
    userJson: text(row['user_json']),
    effective: JSON.parse(row['effective_json'] as string) as PolicySnapshot['effective'],
    errors: row['errors'] === null ? null : (JSON.parse(row['errors'] as string) as string[]),
    warnings: JSON.parse(row['warnings'] as string) as string[],
    createdAt: row['created_at'] as string,
  };
}

const changesetOf = (row: Row) => readStored(changesetSchema, row, () => rawChangesetOf(row));
const fileOf = (row: Row) => readStored(changesetFileSchema, row, () => rawFileOf(row));
const hunkOf = (row: Row) => readStored(hunkSchema, row, () => rawHunkOf(row));
const reasonOf = (row: Row) => readStored(storedReasonSchema, row, () => rawReasonOf(row));
/** A clock that was set back during a run leaves a negative duration. */
const storedCheckSchema = checkRecordSchema.safeExtend({ durationMs: z.number().int().nullable() });
const checkOf = (row: Row) => readStored(storedCheckSchema, row, () => rawCheckOf(row));
/** The process of a run is ended by its id after a crash, so the id is one of a process. */
const storedRunSchema = reviewRunSchema.extend({ pid: z.number().int().positive().nullable() });
const runOf = (row: Row) => readStored(storedRunSchema, row, () => rawRunOf(row));
const findingOf = (row: Row) => readStored(storedFindingSchema, row, () => rawFindingOf(row));
const decisionOf = (row: Row) => readStored(decisionSchema, row, () => rawDecisionOf(row));
const policyOf = (row: Row) => readStored(policySnapshotSchema, row, () => rawPolicyOf(row));
const testKeys = z.array(z.string().length(64));
const baselineSchema = z.object({ commitId: z.string(), policyHash: z.string(), jobId: z.string(), state: z.enum(BASELINE_STATES), known: testKeys, flaky: testKeys, executed: z.number().int().min(0) });
const baselineOf = (row: Row) => readStored(baselineSchema, row, () => rawBaselineOf(row));
const failureSchema = z.object({ key: z.string().length(64), suite: z.string(), name: z.string(), status: z.enum(['failed', 'error']), message: z.string().nullable() });
const failureOf = (row: Row) => readStored(failureSchema, row, () => rawFailureOf(row));
const threadOf = (row: Row, messages: readonly ThreadMessage[]) => readStored(threadSchema, row, () => rawThreadOf(row, messages));
const present = <T>(value: T | undefined): value is T => value !== undefined;

/** Rejected, replaced or merged into a branch: nothing is left to decide. */
const isSettled = (changeset: ChangesetRecord): boolean => FINAL_STATES.includes(changeset.state) || (changeset.state === 'accepted' && changeset.mergedCommit !== null);

/** What a changeset shows for the values of its row that cannot be read. */
const UNKNOWN: Pick<ChangesetRecord, 'attempt' | 'trigger' | 'contentHash' | 'fileCount' | 'added' | 'removed' | 'workerTier'> = { attempt: 0, trigger: 'removal', contentHash: '0'.repeat(64), fileCount: 0, added: 0, removed: 0, workerTier: 'strong' };
const UNKNOWN_TIME = '1970-01-01T00:00:00.000Z';
const UNKNOWN_TELEMETRY = json({ endState: 'interrupted', turns: 0, retries: 0, denials: 0, deniedTools: [], toolErrors: 0, spendUsd: Number.MAX_VALUE, backgroundStopped: 0 });

/**
 * The `review` tables on SQLite (0040 section 3.3, 0041). Every method is one synchronous call, so a write that
 * spans several statements runs in one transaction and no other writer of the app database interleaves. Diffs are
 * kept as rows (files and hunks with their text), so removing a worktree, a ref or the patch file loses nothing the
 * review views need.
 */
export class SqliteChangesetStore implements ChangesetStore, TestRunStore {
  private readonly statements = new Map<string, StatementSync>();
  /** For each changeset that was examined, the part that cannot be read, or null. */
  private readonly problems = new Map<string, string | null>();

  /** `clock` stamps the baselines; it is the time the store puts them. */
  constructor(
    private readonly db: Database,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    migrate(db, REVIEW_MODULE, reviewMigrations);
  }

  putOutcome(scope: string, claim: Omit<ReportOutcomeInput, 'replies'>): void {
    this.db.prepare('INSERT INTO review_outcomes (scope, claim) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET claim = excluded.claim').run(scope, JSON.stringify(claim));
  }
  outcome(scope: string): Omit<ReportOutcomeInput, 'replies'> | undefined {
    const row = this.db.prepare('SELECT claim FROM review_outcomes WHERE scope = ?').get(scope) as { claim: string } | undefined;
    return row === undefined ? undefined : readStored(outcomeClaimSchema, { scope }, () => JSON.parse(row.claim));
  }

  /** The hash names the content, so a policy that is stored stays as it is. One that cannot be read is written again: its changesets can be read with it. */
  putPolicy(snapshot: PolicySnapshot): void {
    const values = [
      snapshot.hash,
      snapshot.source,
      snapshot.repoPath,
      snapshot.baseCommit,
      snapshot.projectJson,
      snapshot.userJson,
      json(snapshot.effective),
      snapshot.errors === null ? null : json(snapshot.errors),
      json(snapshot.warnings),
      snapshot.createdAt,
    ];
    const inserted = this.write(
      `INSERT OR IGNORE INTO review_policies (hash, source, repo_path, base_commit, project_json, user_json, effective_json, errors, warnings, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values,
    );
    if (inserted > 0 || this.policy(snapshot.hash) !== undefined) return;
    this.write(
      `UPDATE review_policies SET source = ?2, repo_path = ?3, base_commit = ?4, project_json = ?5, user_json = ?6, effective_json = ?7, errors = ?8, warnings = ?9, created_at = ?10
       WHERE hash = ?1`,
      values,
    );
    this.problems.clear();
  }

  policy(hash: string): PolicySnapshot | undefined {
    const row = this.one('SELECT * FROM review_policies WHERE hash = ?', [hash]);
    return row === undefined ? undefined : policyOf(row);
  }

  insert(changeset: ChangesetRecord, files: readonly ChangesetFile[], hunks: readonly Hunk[]): void {
    if (files.some((file) => file.changesetId !== changeset.id) || hunks.some((hunk) => hunk.changesetId !== changeset.id))
      throw new ReviewError('refused', 'files and hunks belong to the changeset they are inserted with');
    if (hunks.some((hunk) => !files.some((file) => file.idx === hunk.fileIdx))) throw new ReviewError('refused', 'a hunk names a file the changeset does not have');
    this.transaction(() => {
      if (changeset.claim?.source === 'report_outcome') this.db.prepare('DELETE FROM review_outcomes WHERE scope = ?').run(`${changeset.swarmId}/${changeset.agent}`);
      this.write(
        `INSERT INTO review_changesets (id, swarm_id, agent, session_id, seq, attempt, trigger, repo_path, common_dir, base_commit, head_commit,
           checkpoint_commit, checkpoint_tree, content_hash, policy_hash, patch_path, file_count, added, removed, worker_tier, claim, telemetry,
           state, rung, floor, supersedes, merged_commit, created_at, updated_at)
         VALUES (${placeholders(29)})`,
        [
          changeset.id,
          changeset.swarmId,
          changeset.agent,
          changeset.sessionId,
          changeset.seq,
          changeset.attempt,
          changeset.trigger,
          changeset.repoPath,
          changeset.commonDir,
          changeset.baseCommit,
          changeset.headCommit,
          changeset.checkpointCommit,
          changeset.checkpointTree,
          changeset.contentHash,
          changeset.policyHash,
          changeset.patchPath,
          changeset.fileCount,
          changeset.added,
          changeset.removed,
          changeset.workerTier,
          changeset.claim === null ? null : json(changeset.claim),
          json(changeset.telemetry),
          changeset.state,
          changeset.rung,
          changeset.floor,
          changeset.supersedes,
          changeset.mergedCommit,
          changeset.createdAt,
          changeset.updatedAt,
        ],
      );
      for (const file of files)
        this.write(`INSERT INTO review_files VALUES (${placeholders(15)})`, [
          file.changesetId,
          file.idx,
          file.status,
          file.oldPath,
          file.newPath,
          file.oldMode,
          file.newMode,
          file.oldBlob,
          file.newBlob,
          file.similarity,
          file.kind,
          file.added,
          file.removed,
          bit(file.oddName),
          file.fileHash,
        ]);
      for (const hunk of hunks)
        this.write(`INSERT INTO review_hunks VALUES (${placeholders(10)})`, [
          hunk.changesetId,
          hunk.fileIdx,
          hunk.idx,
          hunk.oldStart,
          hunk.oldLines,
          hunk.newStart,
          hunk.newLines,
          hunk.section,
          hunk.body,
          hunk.hunkHash,
        ]);
    });
  }

  get(id: ChangesetId): ChangesetRecord | undefined {
    const row = this.one('SELECT * FROM review_changesets WHERE id = ?', [id]);
    return row === undefined ? undefined : this.readChangeset(row);
  }

  list(filter: ChangesetFilter = {}): ChangesetRecord[] {
    const where: string[] = [];
    const params: Param[] = [];
    if (filter.swarmId !== undefined) {
      where.push('swarm_id = ?');
      params.push(filter.swarmId);
    }
    if (filter.agent !== undefined) {
      where.push('agent = ?');
      params.push(filter.agent);
    }
    if (filter.states !== undefined) {
      if (filter.states.length === 0) return [];
      where.push(`state IN (${placeholders(filter.states.length)})`);
      params.push(...filter.states);
    }
    params.push(filter.limit ?? -1);
    return this.all(`SELECT * FROM review_changesets ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY created_at DESC, seq DESC LIMIT ?`, params).map((row) => this.readChangeset(row));
  }

  /** The changesets of an agent are inserted in the order of their numbers, so the newest is the last row, also when a number cannot be read. */
  latest(swarmId: SwarmId, agent: string): ChangesetRecord | undefined {
    const row = this.one('SELECT * FROM review_changesets WHERE swarm_id = ? AND agent = ? ORDER BY rowid DESC LIMIT 1', [swarmId, agent]);
    return row === undefined ? undefined : this.readChangeset(row);
  }

  files(id: ChangesetId): ChangesetFile[] {
    return this.read(id, 'SELECT * FROM review_files WHERE changeset_id = ? ORDER BY idx', [id], fileOf);
  }

  hunks(id: ChangesetId, fileIdx?: number): Hunk[] {
    if (fileIdx !== undefined) return this.read(id, 'SELECT * FROM review_hunks WHERE changeset_id = ? AND file_idx = ? ORDER BY idx', [id, fileIdx], hunkOf);
    return this.read(id, 'SELECT * FROM review_hunks WHERE changeset_id = ? ORDER BY file_idx, idx', [id], hunkOf);
  }

  applyDecision(decision: DecisionRecord, update: ChangesetUpdate): ChangesetRecord | undefined {
    if (update.state !== decision.toState || update.rung !== decision.toRung) throw new ReviewError('refused', 'the update and its decision name different states or rungs');
    if (update.rung < update.floor) throw new ReviewError('refused', 'the rung is never below the floor');
    if (update.mergedCommit !== undefined && update.state !== 'accepted') throw new ReviewError('refused', 'only an accepted changeset is merged');
    return this.transaction(() => {
      const held = this.problemOf(decision.changesetId) !== undefined;
      if (held && !FINAL_STATES.includes(decision.toState)) throw new ReviewError('refused', UNREADABLE);
      // A changeset with unreadable data shows a state and a rung that its row does not hold: the decision that ends it compares neither, and leaves the rung for a repair.
      const changed = held
        ? this.write("UPDATE review_changesets SET state = ?, updated_at = ? WHERE id = ? AND state NOT IN ('rejected', 'superseded') AND merged_commit IS NULL", [update.state, decision.createdAt, decision.changesetId])
        : this.write(
            `UPDATE review_changesets SET state = ?, rung = ?, floor = ?, attempt = COALESCE(?, attempt), merged_commit = COALESCE(?, merged_commit), updated_at = ?
             WHERE id = ? AND state = ? AND rung = ?`,
            [update.state, update.rung, update.floor, update.attempt ?? null, update.mergedCommit ?? null, decision.createdAt, decision.changesetId, decision.fromState, decision.fromRung],
          );
      if (changed === 0) return undefined;
      this.write(`INSERT INTO review_decisions VALUES (${placeholders(12)})`, [
        decision.id,
        decision.changesetId,
        decision.actor,
        decision.actorSessionId,
        decision.action,
        decision.fromState,
        decision.toState,
        decision.fromRung,
        decision.toRung,
        decision.contentHash,
        decision.reason,
        decision.createdAt,
      ]);
      return this.get(decision.changesetId);
    });
  }

  decisions(id: ChangesetId): DecisionRecord[] {
    return this.read(id, 'SELECT * FROM review_decisions WHERE changeset_id = ? ORDER BY rowid', [id], decisionOf);
  }

  addReasons(id: ChangesetId, reasons: readonly Reason[], createdAt: string): StoredReason[] {
    if (this.get(id) === undefined) throw new ReviewError('not_found', `no changeset ${id}`);
    return this.transaction(() => {
      const added: StoredReason[] = [];
      for (const reason of reasons) {
        const changed = this.write(`INSERT OR IGNORE INTO review_reasons VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
          id,
          reason.id,
          reason.subject,
          reason.source,
          json(reason.evidence),
          reason.minRung,
          bit(reason.hard),
          createdAt,
        ]);
        if (changed > 0) added.push({ ...reason, changesetId: id, createdAt });
      }
      return added;
    });
  }

  reasons(id: ChangesetId): StoredReason[] {
    const reasons = this.read(id, 'SELECT * FROM review_reasons WHERE changeset_id = ? ORDER BY rowid', [id], reasonOf);
    const problem = this.problemOf(id);
    return problem === undefined ? reasons : [...reasons, unreadableReason(id, problem)];
  }

  putCheck(check: CheckRecord): void {
    this.write(
      `INSERT INTO review_checks (id, changeset_id, target, commit_id, policy_hash, command, outcome, not_run_reason, exit_code, signal,
         duration_ms, output_path, output_tail, truncated, started_at, ended_at, rerun_of)
       VALUES (${placeholders(17)})
       ON CONFLICT(id) DO UPDATE SET changeset_id = excluded.changeset_id, target = excluded.target, commit_id = excluded.commit_id,
         policy_hash = excluded.policy_hash, command = excluded.command, outcome = excluded.outcome, not_run_reason = excluded.not_run_reason,
         exit_code = excluded.exit_code, signal = excluded.signal, duration_ms = excluded.duration_ms, output_path = excluded.output_path,
         output_tail = excluded.output_tail, truncated = excluded.truncated, started_at = excluded.started_at, ended_at = excluded.ended_at,
         rerun_of = excluded.rerun_of`,
      [
        check.id,
        check.changesetId,
        check.target,
        check.commitId,
        check.policyHash,
        json(check.command),
        check.outcome,
        check.notRunReason,
        check.exitCode,
        check.signal,
        check.durationMs,
        check.outputPath,
        check.outputTail,
        bit(check.truncated),
        check.startedAt,
        check.endedAt,
        check.rerunOf ?? null,
      ],
    );
  }

  checks(id: ChangesetId): CheckRecord[] {
    return this.read(id, `${CHECK_SELECT} WHERE c.changeset_id = ? ORDER BY c.rowid`, [id], checkOf);
  }

  baseCheck(commitId: string, policyHash: string): CheckRecord | undefined {
    const row = this.one(`${CHECK_SELECT} WHERE c.target = 'base' AND c.commit_id = ? AND c.policy_hash = ? ORDER BY c.rowid DESC LIMIT 1`, [commitId, policyHash]);
    return row === undefined ? undefined : checkOf(row);
  }

  /** One check row by id, with the counts of its test run; a base run of a job is read this way. */
  check(id: string): CheckRecord | undefined {
    const row = this.one(`${CHECK_SELECT} WHERE c.id = ?`, [id]);
    return row === undefined ? undefined : checkOf(row);
  }

  putTestRun(checkId: string, summary: TestRunSummary, failures: readonly TestFailure[], listPath: string | null, sets: FailureSets | null = null): void {
    if (this.one('SELECT 1 AS found FROM review_checks WHERE id = ?', [checkId]) === undefined) throw new ReviewError('not_found', `no check ${checkId}`);
    if (!testRunSummarySchema.safeParse(summary).success) throw new ReviewError('refused', 'the test run counts are not valid');
    refuseTooManyFailures(failures);
    if (sets !== null && !failureSetsSchema.safeParse(sets).success) throw new ReviewError('refused', 'the failure sets are outside the limits of the table');
    this.transaction(() => {
      this.write(
        `INSERT INTO review_test_runs (check_id, source, status, refusal, files, bytes, executed, passed, failed, skipped, list_path, sets)
         VALUES (${placeholders(12)})
         ON CONFLICT(check_id) DO UPDATE SET source = excluded.source, status = excluded.status, refusal = excluded.refusal, files = excluded.files,
           bytes = excluded.bytes, executed = excluded.executed, passed = excluded.passed, failed = excluded.failed, skipped = excluded.skipped,
           list_path = excluded.list_path, sets = excluded.sets`,
        [checkId, summary.source, summary.status, summary.refusal, summary.files, summary.bytes, summary.executed, summary.passed, summary.failed, summary.skipped, listPath, sets === null ? null : json(sets)],
      );
      this.write('DELETE FROM review_test_failures WHERE check_id = ?', [checkId]);
      for (const failure of failures)
        this.write('INSERT INTO review_test_failures (check_id, test_key, suite, name, status, message) VALUES (?, ?, ?, ?, ?, ?)', [checkId, failure.key, failure.suite, failure.name, failure.status, failure.message]);
    });
  }

  failureSets(checkId: string): FailureSets | undefined {
    const stored = this.one('SELECT sets FROM review_test_runs WHERE check_id = ?', [checkId])?.['sets'];
    if (stored === null || stored === undefined) return undefined;
    const sets = readStored(failureSetsSchema, { id: checkId }, () => JSON.parse(stored as string));
    if (sets === undefined) this.examineAgain(this.changesetOfCheck(checkId));
    return sets;
  }

  testFailures(checkId: string): TestFailure[] {
    return this.read(this.changesetOfCheck(checkId), 'SELECT check_id, test_key, suite, name, status, message FROM review_test_failures WHERE check_id = ? ORDER BY rowid', [checkId], failureOf);
  }

  putBaseline(baseline: Baseline): void {
    refuseBaselineOutsideLimits(baseline);
    this.write(
      `INSERT OR REPLACE INTO review_baselines (job_id, commit_id, policy_hash, state, known, flaky, executed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [baseline.jobId, baseline.commitId, baseline.policyHash, baseline.state, json(baseline.known), json(baseline.flaky), baseline.executed, this.clock()],
    );
  }

  baseline(commitId: string, policyHash: string): Baseline | undefined {
    const row = this.one('SELECT * FROM review_baselines WHERE commit_id = ? AND policy_hash = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', [commitId, policyHash]);
    return row === undefined ? undefined : baselineOf(row);
  }

  putRun(run: ReviewRunRecord): void {
    this.write(
      `INSERT INTO review_runs (id, changeset_id, attempt, session_id, model, effort, prompt_version, state, failure, pid, reserved_usd,
         reported_usd, rejected_calls, queued_at, started_at, ended_at, settled_at)
       VALUES (${placeholders(17)})
       ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, model = excluded.model, effort = excluded.effort,
         prompt_version = excluded.prompt_version, state = excluded.state, failure = excluded.failure, pid = excluded.pid,
         reserved_usd = excluded.reserved_usd, reported_usd = excluded.reported_usd, rejected_calls = excluded.rejected_calls,
         queued_at = excluded.queued_at, started_at = excluded.started_at, ended_at = excluded.ended_at, settled_at = excluded.settled_at`,
      [
        run.id,
        run.changesetId,
        run.attempt,
        run.sessionId,
        run.model,
        run.effort,
        run.promptVersion,
        run.state,
        run.failure,
        run.pid,
        run.reservedUsd,
        run.reportedUsd,
        run.rejectedCalls,
        run.queuedAt,
        run.startedAt,
        run.endedAt,
        run.settledAt ?? null,
      ],
    );
  }

  run(runId: string): ReviewRunRecord | undefined {
    const row = this.one('SELECT * FROM review_runs WHERE id = ?', [runId]);
    return row === undefined ? undefined : runOf(row);
  }

  runs(id: ChangesetId): ReviewRunRecord[] {
    return this.read(id, 'SELECT * FROM review_runs WHERE changeset_id = ? ORDER BY attempt', [id], runOf);
  }

  runBySession(sessionId: SessionId): ReviewRunRecord | undefined {
    const row = this.one('SELECT * FROM review_runs WHERE session_id = ?', [sessionId]);
    return row === undefined ? undefined : runOf(row);
  }

  putReport(report: ReviewReport): void {
    this.transaction(() => {
      this.write(`INSERT INTO review_reports VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        report.id,
        report.runId,
        report.changesetId,
        report.verdict,
        report.escalateTo,
        report.claimCheck,
        report.summary,
        report.droppedFindings,
        report.receivedAt,
      ]);
      for (const finding of report.findings)
        this.write(`INSERT INTO review_findings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
          report.id,
          finding.idx,
          finding.fileIdx,
          finding.side,
          finding.line,
          finding.hunkHash,
          bit(finding.onChangedLine),
          finding.severity,
          finding.title,
          finding.body,
        ]);
    });
  }

  reports(id: ChangesetId): ReviewReport[] {
    return this.read(id, 'SELECT * FROM review_reports WHERE changeset_id = ? ORDER BY received_at, rowid', [id], (row) => readStored(reviewReportSchema, row, () => ({
      id: row['id'] as string,
      runId: row['run_id'] as string,
      changesetId: row['changeset_id'] as string,
      verdict: row['verdict'] as ReviewReport['verdict'],
      escalateTo: text(row['escalate_to']) as ReviewReport['escalateTo'],
      claimCheck: row['claim_check'] as ReviewReport['claimCheck'],
      summary: row['summary'] as string,
      findings: this.all('SELECT * FROM review_findings WHERE report_id = ? ORDER BY idx', [row['id'] as string]).map(findingOf),
      droppedFindings: numeric(row['dropped_findings']),
      receivedAt: row['received_at'] as string,
    })));
  }

  putThread(thread: ThreadRecord): void {
    const parsed = threadSchema.safeParse(thread);
    if (!parsed.success) throw new ReviewError('refused', `the thread is refused: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
    const { anchor } = thread;
    const line = anchor.level === 'line' ? anchor : undefined;
    this.transaction(() => {
      // The messages go with the row (ON DELETE CASCADE) and are written again in order.
      this.write('DELETE FROM review_threads WHERE id = ?', [thread.id]);
      this.write(
        `INSERT INTO review_threads (id, scope, changeset_id, anchored_in, level, file_path, file_idx, side, start_line, end_line, hunk_hash, snapshot, anchor_state, state, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          thread.id,
          thread.scope,
          thread.changesetId,
          thread.anchoredIn,
          anchor.level,
          anchor.level === 'changeset' ? null : anchor.filePath,
          anchor.level === 'changeset' ? null : anchor.fileIdx,
          line?.side ?? null,
          line?.startLine ?? null,
          line?.endLine ?? null,
          line?.hunkHash ?? null,
          snapshotJson(thread),
          thread.anchorState,
          thread.state,
          thread.createdAt,
          thread.updatedAt,
          thread.resolvedAt,
        ],
      );
      for (const message of thread.messages)
        this.write('INSERT INTO review_thread_messages (id, thread_id, author, session_id, body, reply_state, state, sent_in, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
          message.id,
          thread.id,
          message.author,
          message.sessionId,
          message.body,
          message.replyState,
          message.state,
          message.sentIn,
          message.createdAt,
        ]);
    });
  }

  thread(threadId: string): ThreadRecord | undefined {
    const row = this.one('SELECT * FROM review_threads WHERE id = ?', [threadId]);
    return row === undefined ? undefined : threadOf(row, this.messagesOf(threadId));
  }

  threads(scope: string): ThreadRecord[] {
    return this.all('SELECT * FROM review_threads WHERE scope = ? ORDER BY created_at, id', [scope]).map((row) => threadOf(row, this.messagesOf(row['id'] as string))).filter(present);
  }

  deleteThread(threadId: string): boolean {
    return this.write('DELETE FROM review_threads WHERE id = ?', [threadId]) > 0;
  }

  private messagesOf(threadId: string): ThreadMessage[] {
    return this.all('SELECT * FROM review_thread_messages WHERE thread_id = ? ORDER BY created_at, rowid', [threadId]).map(messageOf);
  }

  putSeen(mark: SeenMark): void {
    this.write(
      `INSERT INTO review_seen (scope, level, subject_hash, changeset_id, how, seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, level, subject_hash) DO UPDATE SET changeset_id = excluded.changeset_id, how = excluded.how, seen_at = excluded.seen_at`,
      [mark.scope, mark.level, mark.subjectHash, mark.changesetId, mark.how, mark.seenAt],
    );
  }

  seen(scope: string): SeenMark[] {
    return this.all('SELECT * FROM review_seen WHERE scope = ? ORDER BY rowid', [scope]).map((row) => readStored(seenMarkSchema, row, () => ({
      scope: row['scope'] as string,
      level: row['level'] as SeenMark['level'],
      subjectHash: row['subject_hash'] as string,
      changesetId: row['changeset_id'] as string,
      how: row['how'] as SeenMark['how'],
      seenAt: row['seen_at'] as string,
    }))).filter(present);
  }

  /** The rows of a changeset that can be read. */
  private read<T>(id: string, sql: string, params: readonly Param[], decode: (row: Row) => T | undefined): T[] {
    const rows = this.all(sql, params);
    const found = rows.map(decode).filter(present);
    if (found.length < rows.length) this.examineAgain(id);
    return found;
  }

  private changesetOfCheck(checkId: string): string {
    return String(this.one('SELECT changeset_id FROM review_checks WHERE id = ?', [checkId])?.['changeset_id']);
  }

  /** A row that cannot be read ends what an earlier look at its changeset found: the next question examines it again. */
  private examineAgain(id: string): void {
    if (this.problems.get(id) === null) this.problems.delete(id);
  }

  /** The part of a changeset that cannot be read. A changeset is examined once, since every read of a list asks for each of them. */
  private problemOf(id: string): string | undefined {
    const known = this.problems.get(id);
    if (known !== undefined) return known ?? undefined;
    const row = this.one('SELECT * FROM review_changesets WHERE id = ?', [id]);
    if (row === undefined) return undefined;
    const problem = this.examine(id, row);
    this.problems.set(id, problem ?? null);
    return problem;
  }

  /**
   * What a decision on the changeset rests on. A thread is not part of it, since no decision reads one, and neither is the base:
   * its rows are shared by every changeset on the commit, and a base that cannot be read counts as one that did not run.
   */
  private examine(id: string, row: Row): string | undefined {
    const unreadable = (sql: string, key: string, decode: (entry: Row) => unknown): boolean => this.all(sql, [key]).some((entry) => decode(entry) === undefined);
    if (changesetOf(row) === undefined) return 'changeset';
    if (this.policy(row['policy_hash'] as string) === undefined) return 'policy';
    if (unreadable('SELECT * FROM review_files WHERE changeset_id = ?', id, fileOf)) return 'files';
    if (unreadable('SELECT * FROM review_hunks WHERE changeset_id = ?', id, hunkOf)) return 'hunks';
    if (unreadable('SELECT * FROM review_reasons WHERE changeset_id = ?', id, reasonOf)) return 'reasons';
    if (unreadable('SELECT * FROM review_runs WHERE changeset_id = ?', id, runOf)) return 'reviewer runs';
    if (unreadable('SELECT * FROM review_decisions WHERE changeset_id = ?', id, decisionOf)) return 'decisions';
    const checks = this.all(`${CHECK_SELECT} WHERE c.changeset_id = ?`, [id]);
    if (checks.some((check) => checkOf(check) === undefined)) return 'checks';
    for (const checkId of checks.map((check) => check['id'] as string)) {
      if (unreadable('SELECT check_id FROM review_test_runs WHERE check_id = ? AND sets IS NOT NULL', checkId, () => this.failureSets(checkId))) return 'failure sets';
      if (unreadable('SELECT * FROM review_test_failures WHERE check_id = ?', checkId, failureOf)) return 'test failures';
    }
    if (this.reports(id).length < this.all('SELECT id FROM review_reports WHERE changeset_id = ?', [id]).length) return 'reviewer reports';
    return undefined;
  }

  /**
   * The changeset of a row. One with stored data that cannot be read waits for a person at rung E, whatever its row says, and what
   * its own row cannot give reads as unknown. A changeset that was rejected, replaced or merged stays so. The row keeps its values.
   */
  private readChangeset(row: Row): ChangesetRecord {
    const id = row['id'] as string;
    const held = { state: 'awaiting_human', rung: 'E', floor: 'E', mergedCommit: null } as const;
    const read = changesetOf(row);
    if (read !== undefined) return isSettled(read) || this.problemOf(id) === undefined ? read : { ...read, ...held };
    this.examineAgain(id);
    const raw = rawChangesetOf({ ...row, claim: null, telemetry: UNKNOWN_TELEMETRY });
    const known = <K extends keyof typeof UNKNOWN>(key: K): (typeof UNKNOWN)[K] => changesetSchema.shape[key].safeParse(raw[key]).success ? (raw[key] as (typeof UNKNOWN)[K]) : UNKNOWN[key];
    return {
      ...raw,
      seq: changesetSchema.shape.seq.safeParse(raw.seq).success ? raw.seq : this.seqAfterEarlier(row),
      attempt: known('attempt'),
      trigger: known('trigger'),
      contentHash: known('contentHash'),
      fileCount: known('fileCount'),
      added: known('added'),
      removed: known('removed'),
      workerTier: known('workerTier'),
      createdAt: Number.isFinite(Date.parse(raw.createdAt)) ? raw.createdAt : UNKNOWN_TIME,
      updatedAt: Number.isFinite(Date.parse(raw.updatedAt)) ? raw.updatedAt : UNKNOWN_TIME,
      ...held,
      ...(isSettled(raw) ? { state: raw.state, mergedCommit: raw.state === 'accepted' ? raw.mergedCommit : null } : {}),
    };
  }

  /** The number after those of the earlier changesets of the agent: the next changeset of the agent gets a free one. */
  private seqAfterEarlier(row: Row): number {
    const earlier = this.one(
      `SELECT max(seq) AS seq FROM review_changesets WHERE swarm_id = ? AND agent = ? AND typeof(seq) = 'integer'
         AND rowid < (SELECT rowid FROM review_changesets WHERE id = ?)`,
      [row['swarm_id'] as string, row['agent'] as string, row['id'] as string],
    );
    return Math.max(0, Number(earlier?.['seq'] ?? 0)) + 1;
  }

  /** Each statement text is prepared once. */
  private statement(sql: string): StatementSync {
    let prepared = this.statements.get(sql);
    if (prepared === undefined) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  /** Runs one statement and returns the number of rows it changed. */
  private write(sql: string, params: readonly Param[]): number {
    try {
      return Number(this.statement(sql).run(...params).changes);
    } catch (error) {
      throw refusal(error);
    }
  }

  private one(sql: string, params: readonly Param[]): Row | undefined {
    return this.statement(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, params: readonly Param[]): Row[] {
    return this.statement(sql).all(...params) as Row[];
  }

  private transaction<T>(work: () => T): T {
    return transaction(this.db, work);
  }
}

/** The primary result code of SQLite for a violated constraint: CHECK, UNIQUE, NOT NULL, FOREIGN KEY, PRIMARY KEY and a trigger's abort. */
const SQLITE_CONSTRAINT = 19;

/** node:sqlite reports a violated constraint with the code `ERR_SQLITE_ERROR` and the primary result code in the low byte of `errcode`. */
export function isConstraintError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  const { code, errcode } = error as { code?: unknown; errcode?: unknown };
  return code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && (errcode & 0xff) === SQLITE_CONSTRAINT;
}

/** A violated constraint is the caller's mistake, not a crash. */
export function refusal(error: unknown): unknown {
  return isConstraintError(error) ? new ReviewError('refused', error.message) : error;
}
