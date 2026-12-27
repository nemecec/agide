import { ENDED_RUN_STATES } from '../../swarm/types';
import { systemProcesses, type ProcessControl } from '../../swarm/manager/PersistentSwarmManager';
import type { ChangesetRecord, ReviewRunRecord } from '../schemas';
import type { ReviewerEvent } from '../types';
import { InMemoryReviewManager } from './InMemoryReviewManager';

/**
 * The review manager over the SQLite store (0041). The rules of the state machine, the actors and the merge gate are
 * the base class's, which reads everything it decides on from the store, including demotions, so a restart changes
 * none of them. This class adds what a process lifetime needs: picking up the work a crash or a quit left open
 * (0040 section 4.1) and starting the reviews that waited for budget. The base class runs one merge per swarm at a time.
 */
export class PersistentReviewManager extends InMemoryReviewManager {
  private releasing: Promise<void> = Promise.resolve();

  /**
   * At app start: running checks become `not_run` and run again, reviewer runs the crash cut short fail with
   * `app-exit` and follow the retry rule, steps that had not finished repeat, and queued reviews meet the budget.
   * Resolves when the work it started has ended.
   */
  async recover(processes: ProcessControl = systemProcesses, savedChangesets = this.deps.store.list().sort((a, b) => a.seq - b.seq)): Promise<void> {
    const { store } = this.deps;
    const work: Promise<void>[] = [];
    for (const changeset of savedChangesets) work.push(this.guarded(this.settleInterruptedRuns(changeset, processes)));
    for (const previous of savedChangesets) {
      const latest = store.latest(previous.swarmId, previous.agent);
      if (latest !== undefined && previous.id !== latest.id) await this.guarded(this.finishCapture(previous, latest));
      if (this.closed) return;
    }
    for (const saved of savedChangesets) {
      const changeset = store.get(saved.id);
      if (changeset === undefined) continue;
      // Nothing goes on with it, so the user hears of it at the start.
      if (changeset.state === 'awaiting_human' && this.unreadable(changeset.id)) this.emitChanged(changeset);
      if (changeset.state === 'sent_back' && this.deps.facts.swarm(changeset.swarmId)?.agents.some((agent) => agent.name === changeset.agent && ENDED_RUN_STATES.includes(agent.state))) await this.guarded(this.noNewCapture(changeset.swarmId, changeset.agent, 'the send-back ended before recovery'));
      if (!['captured', 'checking', 'assessed', 'in_review'].includes(changeset.state)) continue;
      if (changeset.state === 'captured') work.push(this.guarded(this.pipeline(changeset.id, changeset)));
      else if (changeset.state === 'checking') {
        this.endRunningChecks(changeset);
        work.push(this.guarded(this.pipeline(changeset.id, changeset)));
      } else if (changeset.state === 'assessed') work.push(this.guarded(this.pipeline(changeset.id, changeset)));
      else work.push(this.guarded(this.recoverReview(changeset)));
    }
    // The shutdown waits for these, so an alert that they raise is stored before the app ends. It waits for none of the carries above, whose file reads have no limit.
    for (const step of work) this.track(step);
    await Promise.all(work);
    if (this.closed) return;
    await this.releaseQueued();
  }

  /**
   * Starts the reviews of `queued_for_budget` changesets, oldest first, while the budget pays: when a run has settled, at
   * a new day and at start. A changeset the budget still cannot pay stays queued and the user may decide it.
   */
  releaseQueued(): Promise<number> {
    const run = this.releasing.then(() => this.releaseNow());
    this.releasing = run.then(
      () => undefined,
      () => undefined,
    );
    this.track(run);
    return run;
  }

  /** The end of a run gives back what is left of its reservation, so the queue meets the budget again, also when the end could not be stored. */
  protected override async onReviewer(event: ReviewerEvent): Promise<void> {
    try {
      await super.onReviewer(event);
    } finally {
      if (event.type === 'ended' && !this.closed) void this.releaseQueued();
    }
  }

  private async releaseNow(): Promise<number> {
    let started = 0;
    for (const queued of this.deps.store.list({ states: ['queued_for_budget'] }).reverse()) {
      if (this.closed) break;
      const changeset = this.require(queued.id);
      if (changeset.state !== 'queued_for_budget') continue;
      const runs = this.deps.store.runs(changeset.id).length;
      await this.startReview(changeset);
      if (this.deps.store.runs(changeset.id).length > runs) started += 1;
    }
    return started;
  }

  /** Runs without a wait, so every interrupted run is settled before the first carry reads a file. */
  private async settleInterruptedRuns(changeset: ChangesetRecord, processes: ProcessControl): Promise<void> {
    const { store } = this.deps;
    for (const run of store.runs(changeset.id).filter((candidate) => !this.started.has(candidate.id)).filter((candidate) => candidate.settledAt === null || (candidate.settledAt === undefined && (candidate.state === 'queued' || candidate.state === 'running')))) {
      if (run.pid !== null && run.sessionId !== null && processes.alive(run.pid) && processes.commandLine(run.pid)?.includes(run.sessionId) === true) processes.terminate(run.pid);
      // The process reported nothing, so its reservation is what it may have spent. The run is stored first: a crash before the settle leaves the reservation in the day's total once.
      const interrupted = run.state === 'queued' || run.state === 'running';
      const cost = run.reportedUsd > 0 ? run.reportedUsd : run.reservedUsd;
      store.putRun({ ...run, ...(interrupted ? { state: 'failed' as const, failure: 'app-exit' as const } : {}), reportedUsd: cost, endedAt: run.endedAt ?? this.clock(), settledAt: this.clock() });
      this.deps.budget.settle(run.id, cost);
    }
  }

  /** A quit leaves its runs `cancelled` with `app-exit`; an interrupted run counts as a failed attempt. */
  private async recoverReview(changeset: ChangesetRecord): Promise<void> {
    const { store } = this.deps;
    const last: ReviewRunRecord | undefined = store.runs(changeset.id).at(-1);
    const report = last?.state === 'reported' ? store.reports(changeset.id).find((candidate) => candidate.runId === last.id) : undefined;
    if (report !== undefined) this.applyReport(report);
    else if (last === undefined) await this.startReview(changeset);
    else if (last.state === 'failed' || (last.state === 'cancelled' && last.failure === 'app-exit')) await this.afterFailedRun(last);
  }

  private endRunningChecks(changeset: ChangesetRecord): void {
    for (const check of this.deps.store.checks(changeset.id)) {
      if (check.outcome === 'running') this.deps.store.putCheck({ ...check, outcome: 'not_run', notRunReason: 'Agide was closed', endedAt: this.clock() });
    }
  }

  private guarded(work: Promise<unknown>): Promise<void> {
    return work.then(
      () => undefined,
      (error: unknown) => {
        if (!this.closed) console.error('review recovery', error);
      },
    );
  }
}
