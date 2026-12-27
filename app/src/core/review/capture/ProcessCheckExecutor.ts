import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CoordError, type AppLeases } from '../../coord/types';
import { IsolationError, type AgentEnvironment, type PtyCommand } from '../../isolation/types';
import type { BaseChecks, BaseRun, BaseRunner, BaseRunRequest, BaseVerdict } from '../base/types';
import { removeCommittedReports } from '../reports/readReports';
import { failuresOf, summaryOf, type Baseline, type CheckReports, type CompareToBaseline, type ParsedRun, type ReportReader, type TestRef } from '../reports/types';
import type { ChangesetId, CheckRecord } from '../schemas';
import { ReviewError, type CheckExecutor, type CheckOutcomeSet, type CheckRequest, type TestRunStore } from '../types';
import { readProjectFacts } from './cacheTools';
import { cloneDenialNote, CloneError, type CloneService, type RunClones } from './CheckClones';
import { checkEnvironment, droppedNames } from './checkEnv';
import { environmentNotRunReason, findEnvironmentProblem, findUnconfirmedProblem, type EnvironmentPattern } from './environmentErrors';
import { GuardedGit, ReviewGitError, type GitExec } from './guardedGit';
import { OutputRing } from './outputRing';
import { CHECK_OWNER_VARIABLE, CHECK_RUN_VARIABLE, sweepNote, type CheckProcesses, type SweepOutcome } from './ProcessSweep';
import { codeText, runProcess, type RunningProcess } from './runProcess';

/**
 * `release` removes what `toolCommand` left for a key, such as a settings file; the executor calls it when the run ends.
 * The command that `toolCommand` returns must end with status 0 only when the program did. `srt`, and Node itself for a
 * signal it cannot name, report a death by a signal as 0, which would make a failing check pass; `launcherArgv` keeps
 * both from doing it.
 */
export type CheckToolEnvironment = Pick<AgentEnvironment, 'toolCommand'> & { readonly release?: (key: string) => void };

/** The tool environment a check runs in; the review module resolves it from the profile and the provider (0040 section 6). */
export type CheckEnvironment =
  | {
      readonly kind: 'ready';
      readonly environment: CheckToolEnvironment;
      /** The profile's launch environment; the check gets it scrubbed. */
      readonly profileEnv: Readonly<Record<string, string>>;
      /** False for a provider that does not confine the network (`local` without a sandbox). */
      readonly enforcesNetwork: boolean;
    }
  /** For example `local` with the Bash sandbox on and no `srt` installed. */
  | { readonly kind: 'unavailable'; readonly why: string };

export interface CheckExecutorDeps {
  readonly environment: (swarmId: string) => Promise<CheckEnvironment>;
  /** Where the fresh checkouts go; each run gets its own directory below it, which is removed afterwards. */
  readonly checkoutRoot: (swarmId: string, runId: string) => string;
  /** The directory the review writes under (patches, check logs); log paths are stored relative to it. */
  readonly dataDir: string;
  readonly maxConcurrent?: () => number;
  /**
   * The cache clones of confined checks: each run gets its own clone of the cache subtrees of its tools, the only
   * writable place besides the checkout and the temporary directory, and the tools are pointed at it. The home
   * directory stays the real one, so toolchains below it are found. A clone that cannot be made ends the run `not_run`.
   */
  readonly clones: CloneService;
  /**
   * Ends the processes a run leaves behind, also a detached one that the process group kill does not reach: when
   * each run starts (those of earlier runs) and when it ends (its own). A base run whose sweep found processes, or could
   * not look, ends `not_run`, and a stored base result never comes from it.
   */
  readonly processes: CheckProcesses;
  /** Resolves when the work that has to precede every run is done, such as the sweep of what a killed app left. */
  readonly ready?: Promise<unknown>;
  /**
   * The base jobs. A check waits for the job of its pair of base commit and policy before it takes a slot, asks for one when the
   * pair has no green result, and compares with the base that the verdict names; the job runs the base through `runBase`. Without
   * it a check has no base to compare with.
   */
  readonly bases?: BaseChecks;
  /** Reads the test reports of a run that ended by itself, after its processes are ended; a policy with report sources and no reader reads none. */
  readonly reports?: ReportReader;
  /** The failing sets of a checkpoint run against the baseline of its pair (`compareToBaseline`). */
  readonly compare?: CompareToBaseline;
  /** The failing tests of the base runs, for the text of the tests that the base fails. */
  readonly tests?: Pick<TestRunStore, 'testFailures'>;
  /** Removes the report files that a checkout holds before any process of the run exists; defaults to `removeCommittedReports`. */
  readonly removeReports?: typeof removeCommittedReports;
  /** Directories a check may write besides its checkout, for example a temporary directory. */
  readonly writeDirs?: () => readonly string[];
  /**
   * The lease service of the profile (0050 section 5.3): each check books `diskMiB` of `disk-home` as `review-check` while it
   * runs, in the queue the agents wait in. Without it a check books nothing.
   */
  readonly leases?: AppLeases;
  /** The free disk in MiB a check books, read for each check. Defaults to 2,048. */
  readonly diskMiB?: () => number;
  readonly exec?: GitExec;
  readonly now?: () => Date;
}

const TAIL_CHARACTERS = 8_000;
const DEFAULT_DISK_MIB = 2_048;
const DISK_RESOURCE = 'disk-home';

/** The fields of a request that a run reads: a checkpoint check and a base run of a job both have them. */
type RunSpec = Pick<CheckRequest, 'swarmId' | 'commonDir' | 'policyHash' | 'policy' | 'rerunOf'>;

/** One run with what the comparison needs to know about it. */
interface Run {
  readonly record: CheckRecord;
  /** A failure whose output holds a word that tests print too; the base run has to fail the same way to make it an environment problem. */
  readonly unconfirmed: EnvironmentPattern | undefined;
  /** The parsed reports of a run that ended by itself and wrote a result: the cases stay in memory. */
  readonly tests?: ParsedRun;
  /** The list file of the cases, relative to the data directory; null when none is written. */
  readonly listPath?: string | null;
}

const plain = (record: CheckRecord): Run => ({ record, unconfirmed: undefined });

/** What a check knows of the base after the job of its pair has ended. */
interface BaseSide {
  readonly record: CheckRecord;
  readonly baseline: Baseline | undefined;
  /** The base rows of the job, in run order. */
  readonly checkIds: readonly string[];
}

const refusedRun = (sources: CheckReports, refusal: string): ParsedRun => ({ source: sources.junit.length > 0 ? 'junit' : 'libtest', status: 'refused', refusal: refusal.slice(0, 300), files: 0, bytes: 0, executed: 0, passed: 0, failed: 0, skipped: 0, cases: [] });

const REMOVAL_FAILED = 'the report files of the commit could not be removed, so the reports of this run are not read';
const READ_FAILED = 'the test reports of this run could not be read';
const PROCESSES_REMAIN = 'a process of the check may be running, so the reports of this run are not read';

const logName = (changesetId: ChangesetId | null, commitId: string): string => changesetId ?? `base-${commitId.slice(0, 12)}`;

interface Active {
  running: RunningProcess | undefined;
  cancelled: boolean;
  /** Ends a clone that is being made when the check is cancelled, and the check's lease or its waiting request. */
  readonly abort: AbortController;
  /** The note of a wait for the lease, for the log of the first run that starts. */
  leaseNote?: string | undefined;
}

/** What a check holds on the shared resources while it runs; `release` ends it. */
type Booking = { readonly release: () => void };
const NO_BOOKING: Booking = { release: () => undefined };
const QUEUED = Symbol('queued');

/**
 * Runs the check command of the base policy in a fresh checkout of the checkpoint, through the isolation provider's
 * `toolCommand`, with a scrubbed environment, a timeout and a capped log (0040 section 6). A failed or timed-out check
 * is a result, not an error; the rules turn it into a reason.
 */
export class ProcessCheckExecutor implements CheckExecutor, BaseRunner {
  private readonly active = new Map<ChangesetId, Active>();
  private readonly waiting: { resolve: (granted: boolean) => void; changesetId: ChangesetId | null }[] = [];
  /** Run ids in flight: the start sweep leaves their processes alone. */
  private readonly live = new Set<string>();
  private running = 0;

  constructor(private readonly deps: CheckExecutorDeps) {}

  async run(request: CheckRequest): Promise<CheckOutcomeSet> {
    const state: Active = { cancelled: false, running: undefined, abort: new AbortController() };
    this.active.set(request.changesetId, state);
    const cancelled = (why: string): CheckOutcomeSet => ({ checkpoint: this.notRun(request, 'checkpoint', request.checkpointCommit, request.changesetId, why) });
    try {
      await this.readyFor(state);
      if (request.policy.check === undefined) return cancelled('the policy has no check command');
      if (state.cancelled) return cancelled('the check was cancelled');
      // The wait for the base job comes before the slot: a check that held a slot while it waited would keep the job from running when there is one slot.
      const base = await this.baseOf(request, state);
      if (state.cancelled) return cancelled('the check was cancelled');
      const checkpoint = await this.inSlot(request.changesetId, state, undefined, () => this.runTarget(request, 'checkpoint', request.checkpointCommit, request.changesetId, state));
      return typeof checkpoint === 'string' ? cancelled(checkpoint) : this.compared(checkpoint, base);
    } finally {
      this.active.delete(request.changesetId);
    }
  }

  /**
   * The check on the base commit for a base job (`BaseChecks` runs it through this seam): the rules of a checkpoint run, a check slot
   * ahead of the checkpoint runs that wait, and no changeset. The row is `not_run` when the signal ends the run.
   */
  async runBase(request: BaseRunRequest, signal: AbortSignal): Promise<BaseRun> {
    const state: Active = { cancelled: false, running: undefined, abort: new AbortController() };
    const stop = (): void => {
      state.cancelled = true;
      state.abort.abort();
      state.running?.cancel();
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    const notRun = (why: string): BaseRun => ({ check: this.notRun(request, 'base', request.commitId, null, why) });
    try {
      await this.readyFor(state);
      if (state.cancelled) return notRun('the check was cancelled');
      const run = await this.inSlot(null, state, signal, () => this.runTarget(request, 'base', request.commitId, null, state));
      if (typeof run === 'string') return notRun(run);
      return run.tests === undefined ? { check: run.record } : { check: run.record, tests: run.tests };
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /** Resolves when the work before every run is done, whether or not it failed, or when this run is cancelled. */
  private async readyFor(state: Active): Promise<void> {
    const { signal } = state.abort;
    if (this.deps.ready === undefined || signal.aborted) return;
    const cancelled = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    await Promise.race([this.deps.ready.catch(() => undefined), cancelled]);
  }

  /** Runs `work` with a check slot and the booking of its disk; the reason when the check is cancelled before it has both. */
  private async inSlot<T>(owner: ChangesetId | null, state: Active, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T | string> {
    if (!(await this.acquire(owner, signal))) return 'the check was cancelled';
    try {
      const booking = await this.book(state);
      if (typeof booking === 'string') return booking;
      try {
        return await work();
      } finally {
        booking.release();
      }
    } finally {
      this.release();
    }
  }

  /**
   * The base of a checkpoint run, once the job of its pair has ended (0045 sections 3.2 and 4.3). The pair has a job when its
   * verdict is green or a job is open; otherwise the check asks for one with the trigger `capture`, and a repeat of a checkpoint
   * run reads the verdict of the first run and asks for none. A job that ends `cancelled` with no job after it that has a result
   * (the swarm that asked for it let go) is asked for once more. A job that cannot be asked for, or that ended without a result, is
   * a base that did not run.
   */
  private async baseOf(request: CheckRequest, state: Active): Promise<BaseSide | undefined> {
    const { bases } = this.deps;
    if (bases === undefined) return undefined;
    const { baseCommit, policyHash } = request;
    const ask = (): void => void bases.request({ swarmId: request.swarmId, commonDir: request.commonDir, commitId: baseCommit, policyHash, policy: request.policy, trigger: 'capture' });
    let cancelled = false;
    let resulted = false;
    const stopWatching = bases.subscribe((job) => {
      if (job.commitId !== baseCommit || job.policyHash !== policyHash) return;
      if (job.state === 'cancelled') cancelled = true;
      else if (job.state === 'green' || job.state === 'red' || job.state === 'not_run') resulted = true;
    });
    try {
      const known = bases.verdict(baseCommit, policyHash);
      if (request.rerunOf === undefined && known.state !== 'green' && known.state !== 'pending') ask();
      let verdict = await bases.await(baseCommit, policyHash, state.abort.signal);
      if (request.rerunOf === undefined && cancelled && !resulted && !state.abort.signal.aborted) {
        ask();
        verdict = await bases.await(baseCommit, policyHash, state.abort.signal);
      }
      return this.sideOf(request, verdict);
    } catch (error) {
      const why = error instanceof ReviewError ? `the base check could not be asked for: ${error.message}` : 'the base check could not be asked for';
      return { record: this.notRun(request, 'base', baseCommit, null, why), baseline: undefined, checkIds: [] };
    } finally {
      stopWatching();
    }
  }

  private sideOf(request: CheckRequest, verdict: BaseVerdict): BaseSide {
    const record = verdict.check ?? this.notRun(request, 'base', request.baseCommit, null, 'the base check did not run');
    return { record, baseline: verdict.baseline, checkIds: verdict.job?.checkIds ?? [] };
  }

  /**
   * The outcome of a checkpoint run with the base of its job. Both runs fail with a word that tests print as well, and the base
   * fails with it too (the end of its output is on its row): the environment is broken, and neither run tested the code.
   */
  private compared(checkpoint: Run, base: BaseSide | undefined): CheckOutcomeSet {
    const problem = checkpoint.unconfirmed;
    if (base !== undefined && problem !== undefined && (base.record.outcome === 'failed' || base.record.outcome === 'timed_out') && problem.pattern.test(base.record.outputTail ?? '')) {
      const notRun = (record: CheckRecord): CheckRecord => {
        const { tests: _tests, ...rest } = record;
        return { ...rest, outcome: 'not_run', notRunReason: environmentNotRunReason(problem, { sameOnBase: true }).slice(0, 500) };
      };
      return { checkpoint: notRun(checkpoint.record), base: notRun(base.record) };
    }
    const outcome: CheckOutcomeSet = { checkpoint: checkpoint.record, ...(base === undefined ? {} : { base: base.record }) };
    const { tests } = checkpoint;
    if (tests === undefined) return outcome;
    const sets = this.deps.compare !== undefined && (tests.status === 'parsed' || tests.status === 'partial') ? this.deps.compare(tests, base?.baseline, this.baseFailures(base)) : undefined;
    return {
      ...outcome,
      ...(sets === undefined ? {} : { failures: sets }),
      ...(base?.baseline === undefined ? {} : { baseline: base.baseline }),
      testRun: { failures: failuresOf(tests), listPath: checkpoint.listPath ?? null },
    };
  }

  /** The failing tests of every run of the job, by key, with the text the base reported. */
  private baseFailures(base: BaseSide | undefined): ReadonlyMap<string, TestRef> {
    const failures = new Map<string, TestRef>();
    for (const id of base?.checkIds ?? []) {
      for (const failure of this.deps.tests?.testFailures(id) ?? []) failures.set(failure.key, { key: failure.key, suite: failure.suite, name: failure.name, message: failure.message });
    }
    return failures;
  }

  async cancel(changesetId: ChangesetId): Promise<void> {
    const state = this.active.get(changesetId);
    if (state === undefined) return;
    state.cancelled = true;
    state.abort.abort();
    state.running?.cancel();
    const queued = this.waiting.findIndex((entry) => entry.changesetId === changesetId);
    if (queued >= 0) this.waiting.splice(queued, 1)[0]!.resolve(false);
  }

  /**
   * Books the free disk of the check on `disk-home` and waits in its queue as long as it takes: until the grant, the cancel of
   * the check, or the end of the request in the lease service. The wait shows in the Resources pane as a request of
   * `review-check`, and in the log of the check. A resource that is switched off books nothing. Returns the reason when the
   * check does not run.
   *
   * A cancel ends only the waiting request. A granted booking is released by the caller once the run and its cleanup are
   * done, so the next holder does not get the disk while the checkout and the clones of the run are still on it.
   */
  private async book(state: Active): Promise<Booking | string> {
    const leases = this.deps.leases;
    if (leases === undefined) return NO_BOOKING;
    if (state.cancelled) return 'the check was cancelled';
    const request = new AbortController();
    const cancelRequest = (): void => request.abort();
    state.abort.signal.addEventListener('abort', cancelRequest, { once: true });
    try {
      const amount = this.deps.diskMiB?.() ?? DEFAULT_DISK_MIB;
      const started = Date.now();
      const pending = leases.acquire('review-check', this.id(), [{ resourceId: DISK_RESOURCE, amount }], request.signal);
      // A request granted or refused at once has settled already, so it wins the race against the marker.
      const first = await Promise.race([pending, Promise.resolve(QUEUED)]);
      if (first !== QUEUED) return first;
      const booking = await pending;
      state.leaseNote = `note: the check waited ${Math.round((Date.now() - started) / 1_000)} s in the queue of ${DISK_RESOURCE} for ${amount} MiB of free disk before it started\n`;
      return booking;
    } catch (error) {
      if (state.cancelled) return 'the check was cancelled';
      if (error instanceof CoordError && error.code === 'not_found') return NO_BOOKING;
      if (error instanceof CoordError && error.code === 'refused') return `the request of the check for free disk (${DISK_RESOURCE}) ended before it was granted, by a release in the Resources pane, the removal or switch-off of the resource, or the app stopping; the check did not run`;
      return `the request of the check for free disk (${DISK_RESOURCE}) could not be made; the check did not run`;
    } finally {
      state.abort.signal.removeEventListener('abort', cancelRequest);
    }
  }

  /**
   * True when a slot is granted; false when the check is cancelled while it waits. A base run (no changeset) goes behind the base
   * runs that wait and in front of the checkpoint runs, and is dropped from the queue when its signal aborts.
   */
  private acquire(changesetId: ChangesetId | null, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true) return Promise.resolve(false);
    const limit = Math.max(1, this.deps.maxConcurrent?.() ?? 1);
    if (this.running < limit && this.waiting.length === 0) {
      this.running++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const entry = { resolve, changesetId };
      const behind = changesetId === null ? this.waiting.findIndex((other) => other.changesetId !== null) : -1;
      if (behind < 0) this.waiting.push(entry);
      else this.waiting.splice(behind, 0, entry);
      signal?.addEventListener(
        'abort',
        () => {
          const queued = this.waiting.indexOf(entry);
          if (queued < 0) return;
          this.waiting.splice(queued, 1);
          resolve(false);
        },
        { once: true },
      );
    });
  }

  private release(): void {
    this.running--;
    const next = this.waiting.shift();
    if (next === undefined) return;
    this.running++;
    next.resolve(true);
  }

  private id(): string {
    return `chk_${randomBytes(8).toString('hex')}`;
  }

  private stamp(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private record(request: RunSpec, target: 'checkpoint' | 'base', commitId: string, changesetId: ChangesetId | null, fields: Partial<CheckRecord> & Pick<CheckRecord, 'outcome'>, startedAt: string): CheckRecord {
    return {
      id: this.id(),
      changesetId,
      target,
      commitId,
      policyHash: request.policyHash,
      command: [...(request.policy.check?.command ?? [])],
      notRunReason: null,
      exitCode: null,
      signal: null,
      durationMs: null,
      outputPath: null,
      outputTail: null,
      truncated: false,
      startedAt,
      endedAt: this.stamp(),
      ...(target === 'checkpoint' && request.rerunOf !== undefined ? { rerunOf: request.rerunOf } : {}),
      ...fields,
    };
  }

  private notRun(request: RunSpec, target: 'checkpoint' | 'base', commitId: string, changesetId: ChangesetId | null, why: string): CheckRecord {
    return this.record(request, target, commitId, changesetId, { outcome: 'not_run', notRunReason: why.slice(0, 500) }, this.stamp());
  }

  private async runTarget(request: RunSpec, target: 'checkpoint' | 'base', commitId: string, changesetId: ChangesetId | null, state: Active): Promise<Run> {
    const check = request.policy.check;
    if (check === undefined) return plain(this.notRun(request, target, commitId, changesetId, 'the policy has no check command'));
    const environment = await this.deps.environment(request.swarmId).catch((error: unknown) => ({ kind: 'unavailable' as const, why: (error as Error).message }));
    if (environment.kind === 'unavailable') return plain(this.notRun(request, target, commitId, changesetId, environment.why));
    const runId = this.id();
    this.live.add(runId);
    try {
      return await this.execute(request, target, commitId, changesetId, state, check, environment, runId);
    } finally {
      this.live.delete(runId);
    }
  }

  private async execute(
    request: RunSpec,
    target: 'checkpoint' | 'base',
    commitId: string,
    changesetId: ChangesetId | null,
    state: Active,
    check: NonNullable<RunSpec['policy']['check']>,
    environment: Extract<CheckEnvironment, { kind: 'ready' }>,
    runId: string,
  ): Promise<Run> {
    const notes: string[] = state.leaseNote === undefined ? [] : [state.leaseNote];
    state.leaseNote = undefined;
    // Processes that an earlier run left (a killed app, a sweep that could not end one) can hold a port or a file this run needs. They are ended first. A base run after such a find says nothing about the code.
    try {
      const stale = await this.deps.processes.endStale(this.live);
      if (stale.count > 0 && target === 'base') return plain(this.notRun(request, target, commitId, changesetId, 'processes of an earlier check were still running and were ended before the base check started; the base check did not run'));
      if (stale.count > 0) notes.push(`note: ${sweepNote(stale)} before this check started\n`);
    } catch (error) {
      return plain(this.notRun(request, target, commitId, changesetId, `the processes of earlier checks could not be looked for (${(error as Error).message}); the check did not run`));
    }

    const startedAt = this.stamp();
    const started = Date.now();
    const checkout = this.deps.checkoutRoot(request.swarmId, runId);
    let git: GuardedGit;
    try {
      git = await GuardedGit.open(request.commonDir, { ...(this.deps.exec === undefined ? {} : { exec: this.deps.exec }) });
      await mkdir(dirname(checkout), { recursive: true, mode: 0o700 });
      await git.text(['worktree', 'add', '--detach', '--force', '--', checkout, commitId]);
    } catch (error) {
      const cleanupDetail = await this.removeCheckout(request, checkout).then(() => '', (failure: unknown) => `cleanup detail: ${(failure as Error).message}\n`);
      // The message of git or of the file system names the checkout, below the task base: it goes to the log of the run, not into the reason. Git says what it prepares before it names the cause, so the log gets every line.
      const detail = error instanceof ReviewGitError && error.stderr.trim() !== '' ? error.stderr.trim() : (error as Error).message;
      const record = this.notRun(request, target, commitId, changesetId, codeText(error, 'the checkout of the commit failed'));
      const outputPath = await this.writeLog(request.swarmId, logName(changesetId, commitId), runId, Buffer.from(`checkout detail: ${detail}\n${cleanupDetail}`));
      return plain({ ...record, outputPath });
    }

    // A private temporary directory next to the checkout: the only writable place besides the checkout and the run's cache clones, removed with them.
    const tempDirectory = `${checkout}-tmp`;
    // A report that the commit holds must not read as a report of this run. The removal comes right after the checkout is made, before the temporary directory, the clones and the setup exist, so that no process of the run can swap a directory under it.
    const sources = this.deps.reports === undefined || check.reports === undefined || (check.reports.junit.length === 0 && !check.reports.libtest) ? undefined : check.reports;
    const removal = sources === undefined || sources.junit.length === 0 ? undefined : await this.removeReports({ checkout, tempDirectory, junit: sources.junit, signal: state.abort.signal });
    const ring = new OutputRing();
    const dropped = droppedNames(check.env);
    if (dropped.length > 0) notes.push(`note: check.env names that carry a credential never reach a check and were dropped: ${dropped.join(', ')}\n`);
    if (check.network === 'none' && !environment.enforcesNetwork) notes.push('note: this provider does not enforce the network limit of the check\n');
    const confined = environment.enforcesNetwork;
    const steps = [...(check.setup === undefined ? [] : [{ phase: 'setup' as const, argv: check.setup }]), { phase: 'command' as const, argv: check.command }];
    const deadline = started + check.timeoutSeconds * 1_000;
    let result: Awaited<RunningProcess['result']> | undefined;
    let phase: 'setup' | 'command' = 'command';
    let cloneFailure: string | undefined;
    let cloneDetail = '';
    let cleanupDetail = '';
    let clones: RunClones | undefined;
    let swept: SweepOutcome | undefined;
    let sweepFailed = false;
    let parsed: ParsedRun | undefined;
    const keys: string[] = [];
    try {
      await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
      const home = environment.profileEnv['HOME'] ?? homedir();
      // The marker comes last: nothing in the policy or the profile can replace it.
      let env: Record<string, string> = { ...checkEnvironment(environment.profileEnv, check.env, home), TMPDIR: tempDirectory, TMP: tempDirectory, TEMP: tempDirectory, [CHECK_RUN_VARIABLE]: runId, [CHECK_OWNER_VARIABLE]: String(process.pid) };
      // A confined check never writes a real cache: it gets its own clone of the caches of its tools. An unconfined one has the agent's rights anyway.
      if (confined) {
        try {
          clones = await this.deps.clones.create(runId, { host: { home, env: environment.profileEnv }, project: await readProjectFacts(checkout, steps.map((step) => step.argv)), current: env, signal: state.abort.signal });
          env = { ...env, ...clones.environment };
          notes.push(cloneDenialNote(clones));
          notes.push(`note: cache clones for ${clones.tools.length === 0 ? 'no tool' : clones.tools.join(', ')} made in ${clones.milliseconds} ms\n`);
        } catch (error) {
          cloneFailure = error instanceof CloneError ? error.message : 'the cache clone failed';
          const detail = error instanceof CloneError ? error.detail : (error as Error).message;
          if (detail !== undefined) cloneDetail = `clone detail: ${detail}\n`;
        }
      }
      for (const step of cloneFailure === undefined ? steps : []) {
        phase = step.phase;
        if (state.cancelled) {
          result = { kind: 'cancelled' };
          break;
        }
        const key = `${runId}-${step.phase}`;
        keys.push(key);
        const command = await this.toolCommand(environment.environment, key, checkout, step.argv, env, check.network, [tempDirectory, ...(clones === undefined ? [] : [clones.directory])], clones?.loopback === true);
        const lost = (command.dropped ?? []).join(', ');
        const lostNote = `note: variables that the sandbox launcher cannot set were not given to the check: ${lost}\n`;
        if (lost !== '' && !notes.includes(lostNote)) notes.push(lostNote);
        const running = runProcess(command, ring, Math.max(1, deadline - Date.now()));
        state.running = running;
        result = await running.result;
        state.running = undefined;
        if (result.kind !== 'exited' || result.exitCode !== 0) break;
      }
    } catch (error) {
      // An isolation error has a fixed text, and where a refused host program was found is its detail; any other error (a settings file that cannot be written) is named by its code. Paths go to the log of the run, not into the reason that a reviewer reads.
      const isolation = error instanceof IsolationError;
      result = { kind: 'spawn_failed', error: isolation ? error.message : codeText(error, 'the launch could not be prepared'), detail: isolation ? error.detail : (error as Error).message };
    } finally {
      // Before anything is removed: a process that is still running could write into the directories again.
      try {
        swept = await this.deps.processes.endRun(runId);
      } catch {
        sweepFailed = true;
      }
      const cleanupFailures: unknown[] = [];
      const cleanup = async (action: () => unknown): Promise<void> => {
        try { await action(); } catch (error) { cleanupFailures.push(error); }
      };
      for (const key of keys) await cleanup(() => environment.environment.release?.(key));
      // The processes of the run are ended and the checkout exists: nothing writes while the reports are read. A base run that left processes behind is no base and its reports are of no use.
      const disturbed = sweepFailed || (swept?.count ?? 0) > 0;
      await cleanup(async () => {
        if (sources !== undefined && result?.kind === 'exited' && phase === 'command' && !(target === 'base' && disturbed)) {
          if (removal !== undefined && !removal.complete) parsed = refusedRun(sources, removal.reason);
          else if (sweepFailed || (swept?.remaining ?? 0) > 0) parsed = refusedRun(sources, PROCESSES_REMAIN);
          else parsed = await this.readReports(sources, { checkout, tempDirectory, output: ring, signal: state.abort.signal });
        }
      });
      await cleanup(() => this.removeCheckout(request, checkout));
      await cleanup(() => rm(tempDirectory, { recursive: true, force: true }));
      await cleanup(() => clones?.remove());
      for (const error of cleanupFailures) {
        notes.push(`note: check cleanup failed: ${codeText(error, 'cleanup could not be completed')}\n`);
        cleanupDetail += `cleanup detail: ${error instanceof Error ? error.message : String(error)}\n`;
      }
    }
    const launchDetail = result?.kind === 'spawn_failed' && result.detail !== undefined ? `launch detail: ${result.detail}\n` : '';
    if (swept !== undefined && swept.count > 0) notes.push(`note: ${sweepNote(swept)}\n`);
    if (sweepFailed) notes.push('note: the processes the check may have left behind could not be looked for\n');
    const leftovers = sweepFailed || (swept?.count ?? 0) > 0;

    const durationMs = Date.now() - started;
    const noteText = notes.join('');
    const tail = ring.tailText(TAIL_CHARACTERS);
    const log = Buffer.concat([Buffer.from(noteText + cloneDetail + launchDetail + cleanupDetail), ring.contents()]);
    const outputPath = await this.writeLog(request.swarmId, logName(changesetId, commitId), runId, log);
    const common = { durationMs, outputPath, outputTail: (noteText + ring.tailText(Math.max(0, TAIL_CHARACTERS - noteText.length))).slice(0, TAIL_CHARACTERS), truncated: ring.truncated };
    const made = (fields: Partial<CheckRecord> & Pick<CheckRecord, 'outcome'>): CheckRecord => this.record(request, target, commitId, changesetId, { ...fields, ...common }, startedAt);
    // A green base result is reused for every later changeset on this commit: from a run that left processes behind, or whose processes could not be checked, it is no result.
    const done = async (record: CheckRecord, unconfirmed?: EnvironmentPattern): Promise<Run> => {
      const reason = sweepFailed ? 'the processes the check may have left behind could not be looked for; the result is not used as the base' : 'the check left processes behind; they were ended and the result is not used as the base';
      const kept = leftovers && target === 'base' ? made({ outcome: 'not_run', notRunReason: reason.slice(0, 500) }) : record;
      // The counts belong to a run that tested the code: a passed or failed one.
      const tests = kept.outcome === 'passed' || kept.outcome === 'failed' ? parsed : undefined;
      if (tests === undefined) return { record: kept, unconfirmed };
      const listPath = target === 'checkpoint' && tests.cases.length > 0 ? await this.writeTestList(request.swarmId, logName(changesetId, commitId), runId, tests) : null;
      return { record: { ...kept, tests: summaryOf(tests) }, unconfirmed, tests, listPath };
    };
    if (cloneFailure !== undefined) return done(made({ outcome: 'not_run', notRunReason: state.cancelled ? 'the check was cancelled' : cloneFailure.slice(0, 500) }));
    if (result === undefined || result.kind === 'cancelled') return done(made({ outcome: 'not_run', notRunReason: 'the check was cancelled' }));
    if (result.kind === 'spawn_failed') return done(made({ outcome: 'not_run', notRunReason: `the ${phase} command did not start: ${result.error}`.slice(0, 500) }));
    if (result.kind === 'timed_out') return done(made({ outcome: 'timed_out', signal: result.signal }));
    let unconfirmed: EnvironmentPattern | undefined;
    if (result.exitCode !== 0) {
      // The code was not tested when its setup failed or the environment failed: the base would fail the same way and make the failure look old.
      if (phase === 'setup') return done(made({ outcome: 'not_run', notRunReason: `the setup command failed with exit ${result.exitCode}; the check command did not run`, exitCode: result.exitCode, signal: result.signal }));
      const problem = findEnvironmentProblem(tail, { confined });
      if (problem !== undefined) return done(made({ outcome: 'not_run', notRunReason: environmentNotRunReason(problem).slice(0, 500), exitCode: result.exitCode, signal: result.signal }));
      unconfirmed = findUnconfirmedProblem(tail);
    }
    return done(made({ outcome: result.exitCode === 0 ? 'passed' : 'failed', exitCode: result.exitCode, signal: result.signal }), unconfirmed);
  }

  private async toolCommand(environment: CheckToolEnvironment, key: string, checkout: string, argv: readonly string[], env: Record<string, string>, network: 'none' | 'development', ownDirs: readonly string[], loopback: boolean): Promise<PtyCommand> {
    return environment.toolCommand({ key, cwd: checkout, argv, env, network, loopback, writeDirs: [...ownDirs, ...(this.deps.writeDirs?.() ?? [])] });
  }

  /** Never throws: a removal that fails is an incomplete one, with a text that names no path. */
  private async removeReports(input: Parameters<typeof removeCommittedReports>[0]): Promise<{ readonly complete: boolean; readonly reason: string }> {
    try {
      const removed = await (this.deps.removeReports ?? removeCommittedReports)(input);
      return { complete: removed.complete, reason: removed.reason ?? REMOVAL_FAILED };
    } catch {
      return { complete: false, reason: REMOVAL_FAILED };
    }
  }

  /** Never throws: a reader that fails is a refused read with a text that names no path. */
  private async readReports(sources: CheckReports, input: { checkout: string; tempDirectory: string; output: OutputRing; signal: AbortSignal }): Promise<ParsedRun> {
    try {
      return await this.deps.reports!.read({ checkout: input.checkout, tempDirectory: input.tempDirectory, reports: sources, output: input.output.contents(), outputTruncated: input.output.truncated, signal: input.signal });
    } catch {
      return refusedRun(sources, READ_FAILED);
    }
  }

  /** One JSON line for each case of a checkpoint run, readable by the owner only; relative to the data directory. */
  private async writeTestList(swarmId: string, name: string, runId: string, run: ParsedRun): Promise<string | null> {
    const relative = join('review', swarmId, `${name}.${runId}.tests.jsonl`);
    const absolute = join(this.deps.dataDir, relative);
    try {
      await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
      await writeFile(absolute, run.cases.map((test) => `${JSON.stringify(test)}\n`).join(''), { mode: 0o600 });
      return relative;
    } catch {
      return null;
    }
  }

  private async removeCheckout(request: RunSpec, checkout: string): Promise<void> {
    try {
      const git = await GuardedGit.open(request.commonDir, { ...(this.deps.exec === undefined ? {} : { exec: this.deps.exec }) });
      await git.text(['worktree', 'remove', '--force', '--', checkout]);
    } catch {
      // The checkout never existed or git could not remove it; the directory goes below and prune cleans the record.
    }
    await rm(checkout, { recursive: true, force: true });
    try {
      const git = await GuardedGit.open(request.commonDir, { ...(this.deps.exec === undefined ? {} : { exec: this.deps.exec }) });
      await git.text(['worktree', 'prune']);
    } catch {
      // A later prune removes the record.
    }
  }

  private async writeLog(swarmId: string, name: string, runId: string, content: Buffer): Promise<string> {
    const relative = join('review', swarmId, `${name}.${runId}.check.log`);
    const absolute = join(this.deps.dataDir, relative);
    await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
    await writeFile(absolute, content, { mode: 0o600 });
    return relative;
  }
}
