import { EventBus, type Unsubscribe } from '../../events/EventBus';
import type { SessionId } from '../../session/types';
import { DEFAULT_TIERS, type TierTable } from '../../swarm/tiers';
import type { AgentRuntime, RuntimeEvent, TurnResult } from '../../swarm/runtime/types';
import type { RunFailure } from '../schemas';
import type { ReviewRunRequest, ReviewerEvent, ReviewerRuntime } from '../types';
import type { ReviewerCheckout, ReviewerCheckouts } from './checkout';
import { REPORT_REVIEW_TOOL, reviewerLaunchSpec } from './launch';
import { buildReviewPrompt, type PromptOptions } from './prompt';

export const REVIEWER_DENIED = 'Reviewers run read-only.';

export interface StreamReviewerRuntimeOptions {
  /** The swarm's runtime: `StreamAgentRuntime` in the app, the in-memory runtime in tests. */
  readonly runtime: AgentRuntime;
  readonly checkouts: ReviewerCheckouts;
  /** The tier table, read at each start so a changed profile setting applies to the next run. */
  readonly tiers?: TierTable | (() => TierTable);
  /**
   * Ends a run at once as `spawn` when the first `init` does not list the report tool, which is how the CLI shows
   * a failed app server (P41). Off for runtimes whose `init` does not list MCP tools.
   */
  readonly requireReportToolListed?: boolean;
  readonly prompt?: PromptOptions;
  /**
   * For an agent runtime that has no MCP server, such as the in-memory one: a `can_use_tool` request for the report
   * tool goes here, standing in for the MCP call the real reviewer makes, and is then allowed.
   */
  readonly onReportCall?: (sessionId: SessionId, input: Record<string, unknown>) => Promise<unknown>;
  /** How long a run may take to end after its cancel, its time limit or the exit of its process. Default 30 s. */
  readonly graceMs?: number;
}

interface Run {
  readonly request: ReviewRunRequest;
  launched?: { readonly model: string; readonly promptVersion: string };
  checkout?: ReviewerCheckout;
  removal?: Promise<void>;
  lastResult?: TurnResult;
  failure?: RunFailure;
  denied: number;
  /** The process has ended, or none started. */
  exited: boolean;
  limit?: ReturnType<typeof setTimeout>;
  grace?: ReturnType<typeof setTimeout>;
  /** Resolves when the end of the run is reported. */
  readonly over: PromiseWithResolvers<void>;
  /** Resolves when the end is reported although the start, the process or the removal of the checkout hangs. */
  readonly gaveUp: PromiseWithResolvers<void>;
}

/**
 * Runs a reviewer on the swarm's `AgentRuntime` (0040 section 10): a read-only checkout of the checkpoint, the
 * prompt of `buildReviewPrompt`, the launch spec of `reviewerLaunchSpec`, one process per run that ends after its
 * first result, the timeout, and the report of the run's end. The report itself reaches the app through
 * `report_review`. Every `can_use_tool` request is denied: by the runtime for a spec with `autoDeny`, and here
 * for a runtime that still emits it.
 *
 * Every run ends once. The time limit counts from the start, and a run that hangs after its cancel is given up when
 * the grace period is over; a start or a process that goes on after that cleans up after itself.
 */
export class StreamReviewerRuntime implements ReviewerRuntime {
  /** The runs whose end is not reported, by run id. */
  private readonly runs = new Map<string, Run>();
  /** The runs whose process may be there. */
  private readonly sessions = new Map<SessionId, Run>();
  private readonly events = new EventBus<ReviewerEvent>();
  private readonly off: Unsubscribe;

  constructor(private readonly options: StreamReviewerRuntimeOptions) {
    this.off = options.runtime.subscribe((event) => this.onEvent(event));
  }

  async start(request: ReviewRunRequest): Promise<void> {
    const run: Run = { request, denied: 0, exited: false, over: Promise.withResolvers(), gaveUp: Promise.withResolvers() };
    this.runs.set(request.runId, run);
    run.limit = setTimeout(() => this.cancelNow(run, 'timeout'), request.timeoutMinutes * 60_000);
    await Promise.race([this.begin(run), run.gaveUp.promise]);
  }

  private async begin(run: Run): Promise<void> {
    const { request } = run;
    try {
      const prompt = buildReviewPrompt(request, this.options.prompt);
      run.checkout = await this.options.checkouts.prepare({ runId: request.runId, commonDir: request.commonDir, checkpointCommit: request.checkpointCommit, inputFiles: prompt.inputFiles });
      // A run with a cancel that came meanwhile starts no process.
      if (run.failure !== undefined) return await this.finish(run);
      const configured = this.options.tiers;
      const tiers = configured === undefined ? DEFAULT_TIERS : typeof configured === 'function' ? configured() : configured;
      const spec = reviewerLaunchSpec(request, { cwd: run.checkout.cwd, inputsDir: run.checkout.inputsDir, firstMessage: prompt.text, tiers });
      run.launched = { model: spec.model, promptVersion: prompt.version };
      this.sessions.set(request.sessionId, run);
      await this.options.runtime.launch(spec);
    } catch (error) {
      console.warn(`review: reviewer run ${request.runId} did not start`, error);
      run.failure ??= 'spawn';
      await this.finish(run);
      throw error;
    }
    if (run.failure !== undefined) await this.stop(run);
  }

  /** Resolves when the end of the run is reported, unless its start or its process hangs. */
  async cancel(runId: string, why: RunFailure): Promise<void> {
    const run = this.runs.get(runId);
    if (run === undefined) return;
    run.failure ??= why;
    this.giveUpLater(run);
    await this.stop(run);
    if (run.exited) await run.over.promise;
  }

  private cancelNow(run: Run, why: RunFailure): void {
    void this.cancel(run.request.runId, why).catch((error: unknown) => console.warn(`review: reviewer run ${run.request.runId} did not stop`, error));
  }

  private async stop(run: Run): Promise<void> {
    const { runtime } = this.options;
    if (runtime.isLive(run.request.sessionId)) await Promise.race([runtime.stop(run.request.sessionId), run.gaveUp.promise]);
  }

  subscribe(listener: (event: ReviewerEvent) => void): Unsubscribe {
    return this.events.onAny(listener);
  }

  async dispose(): Promise<void> {
    this.off();
    // The read-only checkouts go with the app, whether or not the processes' exit events arrived.
    await Promise.all([...new Set([...this.runs.values(), ...this.sessions.values()])].map(async (run) => {
      run.failure ??= 'app-exit';
      clearTimeout(run.limit);
      this.giveUpLater(run);
      await this.stop(run).catch(() => undefined);
      await Promise.race([this.removeCheckout(run), run.gaveUp.promise]);
      clearTimeout(run.grace);
    }));
  }

  private onEvent(event: RuntimeEvent): void {
    const run = this.sessions.get(event.sessionId);
    if (run === undefined) return;
    const { runtime } = this.options;
    switch (event.type) {
      case 'started':
        this.events.emit({ type: 'started', runId: run.request.runId, sessionId: event.sessionId, pid: event.pid, ...(run.launched ?? { model: '' }) });
        break;
      case 'init':
        if (this.options.requireReportToolListed === true && !event.tools.includes(REPORT_REVIEW_TOOL)) {
          console.warn(`review: reviewer run ${run.request.runId} has no ${REPORT_REVIEW_TOOL} in its tools: ${event.tools.join(', ')}`);
          this.cancelNow(run, 'spawn');
        }
        break;
      case 'permission_request':
        if (event.request.tool_name === REPORT_REVIEW_TOOL && this.options.onReportCall !== undefined) {
          void this.options.onReportCall(event.sessionId, event.request.input).finally(() => runtime.answer(event.sessionId, event.requestId, { behavior: 'allow', updatedInput: event.request.input }));
          break;
        }
        run.denied += 1;
        runtime.answer(event.sessionId, event.requestId, { behavior: 'deny', message: REVIEWER_DENIED });
        break;
      case 'result':
        run.lastResult = event.result;
        if (run.failure === undefined && event.result.isError) run.failure = event.result.terminalReason === 'budget_exhausted' ? 'budget' : 'error-result';
        void runtime.end(event.sessionId).catch(() => undefined);
        break;
      case 'exited':
        void this.finish(run);
        break;
      default:
        break;
    }
  }

  /** The process has ended, or none started: the run is over when its checkout is removed. */
  private async finish(run: Run): Promise<void> {
    run.exited = true;
    clearTimeout(run.limit);
    this.sessions.delete(run.request.sessionId);
    this.giveUpLater(run);
    await this.removeCheckout(run);
    this.end(run, run.lastResult?.totalCostUsd ?? 0);
  }

  private async removeCheckout(run: Run): Promise<void> {
    if (run.checkout === undefined) return;
    run.removal ??= run.checkout.dispose().catch(() => undefined);
    await run.removal;
  }

  private giveUpLater(run: Run): void {
    run.grace ??= setTimeout(() => {
      console.warn(`review: reviewer run ${run.request.runId} is given up, since it does not end`);
      // A live process can have spent the whole reservation.
      this.end(run, run.lastResult?.totalCostUsd ?? (this.options.runtime.isLive(run.request.sessionId) ? run.request.reservationUsd : 0));
      run.gaveUp.resolve();
    }, this.options.graceMs ?? 30_000);
  }

  /** Reports the end of the run, once. */
  private end(run: Run, costUsd: number): void {
    clearTimeout(run.limit);
    clearTimeout(run.grace);
    if (!this.runs.delete(run.request.runId)) return;
    this.events.emit({
      type: 'ended',
      runId: run.request.runId,
      sessionId: run.request.sessionId,
      costUsd,
      ...(run.lastResult === undefined ? {} : { result: run.lastResult }),
      ...(run.failure === undefined ? {} : { failure: run.failure }),
      deniedRequests: Math.max(run.denied, run.lastResult?.permissionDenials.length ?? 0),
    });
    run.over.resolve();
  }
}
