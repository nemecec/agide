import { randomBytes } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import { EventBus, type Unsubscribe } from '../../events/EventBus';
import type { Database } from '../../store/Store';
import type { SwarmId } from '../../swarm/types';
import type { ReviewPolicy } from '../policy/schema';
import { failuresOf, summaryOf, type ParsedRun } from '../reports/types';
import type { CheckRecord } from '../schemas';
import { isConstraintError } from '../store/SqliteChangesetStore';
import { readBaseJob } from '../store/storedData';
import { ReviewError, type ChangesetStore, type TestRunStore } from '../types';
import type { DecidedBase } from './decidedBase';
import type { InMemoryBaseChecksDeps } from './InMemoryBaseChecks';
import type { BaseChecks, BaseJobRecord, BaseJobState, BaseRequest, BaseTrigger, BaseVerdict } from './types';

/** What the persistent base checks read and write besides their own job rows. */
export type BaseChecksStore = Pick<ChangesetStore, 'putCheck' | 'policy'> & TestRunStore & { check(id: string): CheckRecord | undefined };

/** The dependencies of `InMemoryBaseChecks` with the database that holds the jobs; the open jobs of an earlier instance are read from it. */
export type SqliteBaseChecksDeps = Omit<InMemoryBaseChecksDeps, 'store' | 'resume'> & {
  readonly db: Database;
  readonly store: BaseChecksStore;
};

type Row = Record<string, unknown>;
type JobEvent = { readonly type: 'job'; readonly job: BaseJobRecord };

/** A job of this instance: the request it runs for and what a run leaves besides the rows. */
interface Live {
  readonly id: string;
  readonly pair: string;
  readonly request: BaseRequest;
  readonly controller: AbortController;
  /** The ids of the job's runs, as stored in `check_ids`. */
  readonly checkIds: string[];
  /** The parsed reports of the runs, for the baseline; only the counts and the failures of a run are stored. */
  readonly runs: ParsedRun[];
  readonly done: Promise<void>;
  end(): void;
}

/** The runner rejected: an app failure, as opposed to a check that failed. */
class RunnerFailure extends Error {
  constructor(readonly reason: unknown) {
    super('the base runner failed');
  }
}

const pairKey = (commitId: string, policyHash: string): string => `${commitId}\0${policyHash}`;
const hasReportSource = (policy: ReviewPolicy): boolean => (policy.check?.reports?.junit.length ?? 0) > 0 || policy.check?.reports?.libtest === true;

/** Resolves when the job ends or the signal aborts, whichever is first; the signal has not aborted yet. */
function endedOrAborted(live: Live, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = (): void => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    void live.done.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/** A row that cannot be read is a job that did not run: it lists no runs. */
function jobOf(row: Row): BaseJobRecord {
  const read = readBaseJob(row);
  return {
    id: row['id'] as string,
    swarmId: row['swarm_id'] as string,
    commitId: row['commit_id'] as string,
    policyHash: row['policy_hash'] as string,
    trigger: read?.trigger ?? 'user',
    state: read?.state ?? 'not_run',
    checkIds: read?.check_ids ?? [],
    requestedAt: row['requested_at'] as string,
    endedAt: row['ended_at'] === null ? null : (row['ended_at'] as string),
  };
}

/** The final states of a job that say something about the base: a cancelled job does not. */
const VERDICT_STATES = "('green', 'red', 'not_run')";
/** The jobs of a pair are inserted in the order of their requests, whatever the clock said. */
const NEWEST_FIRST = 'ORDER BY rowid DESC';

function prepare(db: Database) {
  return {
    insertJob: db.prepare(
      `INSERT INTO review_base_jobs (id, swarm_id, commit_id, policy_hash, trigger, state, check_ids, requested_at, ended_at)
       VALUES (?, ?, ?, ?, ?, 'queued', '[]', ?, NULL)`,
    ),
    addRequester: db.prepare('INSERT INTO review_base_job_swarms (job_id, swarm_id) VALUES (?, ?) ON CONFLICT (job_id, swarm_id) DO NOTHING'),
    byId: db.prepare('SELECT * FROM review_base_jobs WHERE id = ?'),
    openJobs: db.prepare('SELECT * FROM review_base_jobs WHERE ended_at IS NULL ORDER BY requested_at, rowid'),
    openJob: db.prepare('SELECT * FROM review_base_jobs WHERE commit_id = ? AND policy_hash = ? AND ended_at IS NULL'),
    startAgain: db.prepare("UPDATE review_base_jobs SET state = 'queued', check_ids = '[]' WHERE id = ?"),
    setState: db.prepare('UPDATE review_base_jobs SET state = ? WHERE id = ? AND ended_at IS NULL'),
    setChecks: db.prepare('UPDATE review_base_jobs SET check_ids = ? WHERE id = ? AND ended_at IS NULL'),
    finish: db.prepare('UPDATE review_base_jobs SET state = ?, ended_at = ? WHERE id = ? AND ended_at IS NULL'),
    requesters: db.prepare('SELECT swarm_id FROM review_base_job_swarms WHERE job_id = ? ORDER BY rowid'),
    hasRequester: db.prepare('SELECT 1 AS found FROM review_base_job_swarms WHERE job_id = ? LIMIT 1'),
    leave: db.prepare('DELETE FROM review_base_job_swarms WHERE swarm_id = ? AND job_id IN (SELECT id FROM review_base_jobs WHERE ended_at IS NULL)'),
    newestVerdictJob: db.prepare(`SELECT * FROM review_base_jobs WHERE commit_id = ? AND policy_hash = ? AND state IN ${VERDICT_STATES} ${NEWEST_FIRST} LIMIT 1`),
    newestDecidedJob: db.prepare(`SELECT * FROM review_base_jobs WHERE commit_id = ? AND policy_hash = ? AND state IN ('green', 'red') ${NEWEST_FIRST} LIMIT 1`),
    verdictJobsOfCommit: db.prepare(
      `SELECT * FROM review_base_jobs j WHERE j.commit_id = ? AND j.state IN ${VERDICT_STATES}
         AND j.rowid = (SELECT k.rowid FROM review_base_jobs k WHERE k.commit_id = j.commit_id AND k.policy_hash = j.policy_hash AND k.state IN ${VERDICT_STATES}
                        ORDER BY k.rowid DESC LIMIT 1)
       ORDER BY j.ended_at DESC, j.rowid DESC`,
    ),
    previousState: db.prepare(`SELECT state FROM review_base_jobs WHERE commit_id = ? AND policy_hash = ? AND id <> ? AND ended_at IS NOT NULL AND state <> 'cancelled' ${NEWEST_FIRST} LIMIT 1`),
    jobsOfPair: db.prepare(`SELECT * FROM review_base_jobs WHERE commit_id = ? AND policy_hash = ? ${NEWEST_FIRST}`),
    requestAgain: db.prepare('UPDATE review_base_jobs SET trigger = ?, requested_at = ? WHERE id = ?'),
    anyJob: db.prepare('SELECT 1 AS found FROM review_base_jobs WHERE commit_id = ? AND policy_hash = ? LIMIT 1'),
    commonDir: db.prepare('SELECT common_dir FROM review_repo_snapshots WHERE swarm_id = ?'),
  } satisfies Record<string, StatementSync>;
}

/**
 * The base check jobs on the `review_base_*` tables (0045 sections 3.1, 3.2 and 4.4): the state table, the confirm
 * rerun, the baseline run and the cancelling of `InMemoryBaseChecks`, with the jobs, the requesting swarms and the
 * runs kept in the database. One open job per pair of commit and policy hash is kept by the code and by the unique
 * index on the table. Passes `describeBaseChecksContract`.
 *
 * A new instance reads the open jobs that the instance before it left. A job with a requesting swarm that has a
 * repository snapshot, and a stored policy for its hash, starts again as the same job and lists the runs of the new
 * start only; every other open job ends `cancelled`. A job that has ended stays as it ended. The repository of a run
 * is the one in the snapshot of a requesting swarm. `shutdown` stops the runs and leaves the open jobs open, as a
 * crash does. A job whose end could not be written stays open in its table without a run of this instance: the next
 * request of its pair joins it and it runs again. So does an open job whose row cannot be read; one that has ended leaves the
 * verdict of its pair unknown until a later job has one.
 */
export class SqliteBaseChecks implements BaseChecks, DecidedBase {
  private readonly sql: ReturnType<typeof prepare>;
  /** The open jobs by pair: this instance runs them. */
  private readonly open = new Map<string, Live>();
  /** The last run of a pair that did not run: its row is not stored, since it must not hide an earlier result of the pair. */
  private readonly notRun = new Map<string, CheckRecord>();
  private readonly queue: Live[] = [];
  private readonly events = new EventBus<JobEvent>();
  private readonly clock: () => string;
  private running = 0;
  private closed = false;

  constructor(private readonly deps: SqliteBaseChecksDeps) {
    this.clock = deps.clock ?? (() => new Date().toISOString());
    this.sql = prepare(deps.db);
    for (const row of this.all(this.sql.openJobs)) if (readBaseJob(row) !== undefined) this.resume(jobOf(row));
    this.pump();
  }

  request(input: BaseRequest): BaseJobRecord {
    if (this.closed) throw new ReviewError('refused', 'the base checks are shut down');
    const open = this.open.get(pairKey(input.commitId, input.policyHash));
    if (open !== undefined) {
      this.addRequester(open.id, input.swarmId);
      return this.record(open.id);
    }
    const stuck = this.one(this.sql.openJob, input.commitId, input.policyHash);
    if (stuck === undefined) return this.queueJob(input);
    // An open job has no result yet, so a row that cannot be read takes the values of this request.
    if (readBaseJob(stuck) === undefined) this.sql.requestAgain.run(input.trigger, this.clock(), stuck['id'] as string);
    return this.runAgain(stuck['id'] as string, input);
  }

  verdict(commitId: string, policyHash: string): BaseVerdict {
    const open = this.open.get(pairKey(commitId, policyHash));
    if (open !== undefined) return { state: 'pending', job: this.record(open.id), check: undefined, baseline: undefined };
    const row = this.one(this.sql.newestVerdictJob, commitId, policyHash);
    return this.unreadableSince(commitId, policyHash, row) ?? (row === undefined ? { state: 'unknown', job: undefined, check: undefined, baseline: undefined } : this.verdictOf(row));
  }

  decided(commitId: string, policyHash: string): BaseVerdict {
    const row = this.one(this.sql.newestDecidedJob, commitId, policyHash);
    return this.unreadableSince(commitId, policyHash, row) ?? (row === undefined ? { state: 'unknown', job: undefined, check: undefined, baseline: undefined } : this.verdictOf(row));
  }

  verdictsOfCommit(commitId: string): readonly (BaseVerdict & { readonly policyHash: string })[] {
    return this.all(this.sql.verdictJobsOfCommit, commitId).map((row) => ({ ...(this.unreadableSince(commitId, row['policy_hash'] as string, row) ?? this.verdictOf(row)), policyHash: row['policy_hash'] as string }));
  }

  async await(commitId: string, policyHash: string, signal: AbortSignal): Promise<BaseVerdict> {
    const pair = pairKey(commitId, policyHash);
    for (let open = this.open.get(pair); open !== undefined && !signal.aborted; open = this.open.get(pair)) {
      await endedOrAborted(open, signal);
    }
    return this.verdict(commitId, policyHash);
  }

  rerun(swarmId: SwarmId, commitId: string, policyHash: string): BaseJobRecord {
    if (this.open.has(pairKey(commitId, policyHash))) throw new ReviewError('refused', 'a base check of this commit and policy is already queued or running');
    if (this.one(this.sql.anyJob, commitId, policyHash) === undefined) throw new ReviewError('not_found', 'no base check of this commit and policy has been requested');
    const request = this.requestFor(swarmId, commitId, policyHash, 'user');
    if (request === undefined) throw new ReviewError('not_found', 'the repository snapshot of the swarm or the policy of this base check is not stored');
    return this.request(request);
  }

  async release(swarmId: SwarmId): Promise<void> {
    if (this.closed) return;
    this.sql.leave.run(swarmId);
    const unwanted = [...this.open.values()].filter((live) => this.one(this.sql.hasRequester, live.id) === undefined);
    await Promise.all(unwanted.map((live) => this.cancel(live)));
  }

  subscribe(listener: (job: BaseJobRecord) => void): Unsubscribe {
    return this.events.on('job', (event) => listener(structuredClone(event.job)));
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const live = [...this.open.values()];
    this.open.clear();
    for (const job of live) job.controller.abort();
    for (const job of this.queue.splice(0)) job.end();
    await Promise.all(live.map((job) => job.done));
  }

  // -------------------------------------------------------------------------------------------------------------

  private one(statement: StatementSync, ...params: string[]): Row | undefined {
    return statement.get(...params) as Row | undefined;
  }

  private all(statement: StatementSync, ...params: string[]): Row[] {
    return statement.all(...params) as Row[];
  }

  /** The job tables refuse a swarm that has no row: the caller gets a refusal in the words of the app, not the text of the database. */
  private forSwarm<T>(swarmId: string, write: () => T): T {
    try {
      return write();
    } catch (error) {
      if (isConstraintError(error)) throw new ReviewError('refused', `the job tables refuse a base check requested by swarm ${swarmId}`);
      throw error;
    }
  }

  private addRequester(jobId: string, swarmId: string): void {
    this.forSwarm(swarmId, () => this.sql.addRequester.run(jobId, swarmId));
  }

  private immediate<T>(work: () => T): T {
    this.deps.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.deps.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.deps.db.exec('ROLLBACK');
      throw error;
    }
  }

  private record(id: string): BaseJobRecord {
    return jobOf(this.one(this.sql.byId, id) as Row);
  }

  /** A job that cannot be read may have said anything about the base: the verdict is unknown until a later job of the pair has one. */
  private unreadableSince(commitId: string, policyHash: string, decided: Row | undefined): BaseVerdict | undefined {
    for (const row of this.all(this.sql.jobsOfPair, commitId, policyHash)) {
      if (readBaseJob(row) === undefined) return { state: 'unknown', job: jobOf(row), check: undefined, baseline: undefined };
      if (row['id'] === decided?.['id']) return undefined;
    }
    return undefined;
  }

  private verdictOf(row: Row): BaseVerdict {
    const job = jobOf(row);
    const pair = pairKey(job.commitId, job.policyHash);
    const last = job.checkIds.at(-1);
    const decided = job.state === 'green' ? job.checkIds.map((id) => this.checkOf(id, pair)).find((check) => check?.outcome === 'passed') : last === undefined ? undefined : this.checkOf(last, pair);
    const baseline = this.deps.store.baseline(job.commitId, job.policyHash);
    return { state: job.state === 'green' && decided === undefined ? 'unknown' : (job.state as 'green' | 'red' | 'not_run'), job, check: decided, baseline: baseline?.jobId === job.id ? baseline : undefined };
  }

  /** The row of a run, or the record kept for a run that did not run. */
  private checkOf(id: string, pair: string): CheckRecord | undefined {
    const stored = this.deps.store.check(id);
    if (stored !== undefined) return stored;
    const kept = this.notRun.get(pair);
    return kept?.id === id ? structuredClone(kept) : undefined;
  }

  /** The stored policy of a hash; a stored policy that does not parse cannot run a check, so it reads as not stored. */
  private storedPolicy(policyHash: string): ReviewPolicy | undefined {
    try {
      return this.deps.store.policy(policyHash)?.effective;
    } catch {
      return undefined;
    }
  }

  /** The request of a job for a swarm: the repository of the swarm's snapshot and the stored policy of the pair; undefined when either is not stored. */
  private requestFor(swarmId: string, commitId: string, policyHash: string, trigger: BaseTrigger): BaseRequest | undefined {
    const policy = this.storedPolicy(policyHash);
    const dir = this.one(this.sql.commonDir, swarmId)?.['common_dir'];
    return policy === undefined || typeof dir !== 'string' ? undefined : { swarmId, commonDir: dir, commitId, policyHash, policy, trigger };
  }

  private track(id: string, request: BaseRequest): Live {
    let end!: () => void;
    const done = new Promise<void>((resolve) => {
      end = resolve;
    });
    const pair = pairKey(request.commitId, request.policyHash);
    const live: Live = { id, pair, request, controller: new AbortController(), checkIds: [], runs: [], done, end };
    this.open.set(pair, live);
    return live;
  }

  private queueJob(input: BaseRequest): BaseJobRecord {
    const id = `bjob_${randomBytes(8).toString('hex')}`;
    this.forSwarm(input.swarmId, () =>
      this.immediate(() => {
        this.sql.insertJob.run(id, input.swarmId, input.commitId, input.policyHash, input.trigger, this.clock());
        this.sql.addRequester.run(id, input.swarmId);
      }),
    );
    const live = this.track(id, input);
    this.emit(id);
    const queued = this.record(id);
    this.queue.push(live);
    this.pump();
    return queued;
  }

  private resume(job: BaseJobRecord): void {
    const swarms = (this.all(this.sql.requesters, job.id) as { swarm_id: string }[]).map((row) => row.swarm_id);
    const request = swarms.map((swarmId) => this.requestFor(swarmId, job.commitId, job.policyHash, job.trigger)).find((candidate) => candidate !== undefined);
    if (request === undefined) {
      this.sql.finish.run('cancelled', this.clock(), job.id);
      return;
    }
    this.startAgain(job.id, request);
  }

  private startAgain(id: string, request: BaseRequest): void {
    this.sql.startAgain.run(id);
    this.queue.push(this.track(id, request));
  }

  /** The request joins the open job that no run of this instance holds, and the job runs again from its first run. */
  private runAgain(id: string, input: BaseRequest): BaseJobRecord {
    this.addRequester(id, input.swarmId);
    this.startAgain(id, input);
    this.emit(id);
    const queued = this.record(id);
    this.pump();
    return queued;
  }

  private pump(): void {
    while (this.running < (this.deps.slots ?? 1)) {
      const live = this.queue.shift();
      if (live === undefined) return;
      this.running += 1;
      void this.execute(live)
        .catch((error: unknown) => console.error('base check', error))
        .finally(() => {
          this.running -= 1;
          this.pump();
        });
    }
  }

  private async cancel(live: Live): Promise<void> {
    live.controller.abort();
    const at = this.queue.indexOf(live);
    if (at >= 0) {
      this.queue.splice(at, 1);
      this.finish(live, 'cancelled');
    }
    await live.done;
  }

  private emit(id: string): void {
    this.events.emit({ type: 'job', job: this.record(id) });
  }

  private update(live: Live, state: BaseJobState): void {
    this.sql.setState.run(state, live.id);
    this.emit(live.id);
  }

  /** Ends the job in the table. The job leaves the open jobs of this instance even when the write fails. */
  private finish(live: Live, state: BaseJobState): void {
    try {
      this.sql.finish.run(state, this.clock(), live.id);
    } finally {
      this.close(live);
    }
    this.emit(live.id);
  }

  private close(live: Live): void {
    if (this.open.get(live.pair) === live) this.open.delete(live.pair);
    live.end();
  }

  /** A job that is told to stop ends cancelled; at shutdown it stays open in the table for the next start. */
  private stopped(live: Live): void {
    if (this.closed) this.close(live);
    else this.finish(live, 'cancelled');
  }

  /** One run of the check; undefined when the job stopped meanwhile, whatever the runner answered. */
  private async run(live: Live): Promise<CheckRecord | undefined> {
    const { runner, store } = this.deps;
    const { trigger: _trigger, ...request } = live.request;
    const result = await runner.runBase(request, live.controller.signal).catch((error: unknown) => {
      throw new RunnerFailure(error);
    });
    if (live.controller.signal.aborted) return undefined;
    // A run that did not run says nothing about the base: its row must not hide the earlier result of the pair.
    if (result.check.outcome === 'not_run') this.notRun.set(live.pair, result.check);
    else {
      store.putCheck(result.check);
      if (result.tests !== undefined) {
        store.putTestRun(result.check.id, summaryOf(result.tests), failuresOf(result.tests), null);
        live.runs.push(result.tests);
      }
    }
    live.checkIds.push(result.check.id);
    this.sql.setChecks.run(JSON.stringify(live.checkIds), live.id);
    return result.check;
  }

  private async execute(live: Live): Promise<void> {
    try {
      this.update(live, 'running');
      const state = await this.decide(live);
      if (state === 'cancelled' || live.controller.signal.aborted) {
        this.stopped(live);
        return;
      }
      this.storeBaseline(live, state);
      this.finish(live, state);
    } catch (error) {
      // The runner failed in the app, not in the project: the job did not run.
      if (!(error instanceof RunnerFailure)) console.error('base check', error);
      if (live.controller.signal.aborted) this.stopped(live);
      else this.finish(live, 'not_run');
    }
  }

  private async decide(live: Live): Promise<'green' | 'red' | 'not_run' | 'cancelled'> {
    const first = await this.run(live);
    if (first === undefined) return 'cancelled';
    if (first.outcome === 'not_run') return 'not_run';
    if (first.outcome === 'passed') {
      // The second run finds the tests that fail only sometimes; the first run has decided the base.
      if (hasReportSource(live.request.policy) && (await this.run(live)) === undefined) return 'cancelled';
      return 'green';
    }
    if (this.knownRed(live)) return 'red';
    this.update(live, 'confirming');
    const second = await this.run(live);
    if (second === undefined) return 'cancelled';
    return second.outcome === 'passed' ? 'green' : second.outcome === 'not_run' ? 'not_run' : 'red';
  }

  /** The newest earlier job of the pair that is not cancelled ended red. */
  private knownRed(live: Live): boolean {
    return this.one(this.sql.previousState, live.request.commitId, live.request.policyHash, live.id)?.['state'] === 'red';
  }

  private storeBaseline(live: Live, state: 'green' | 'red' | 'not_run'): void {
    const { computeBaseline, store } = this.deps;
    if (computeBaseline === undefined || state === 'not_run' || live.runs.length === 0) return;
    store.putBaseline(computeBaseline(this.record(live.id), live.runs, live.request.policy.check?.minTests ?? 1));
  }
}
