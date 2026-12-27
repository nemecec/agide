import type { SessionModuleHandle } from './session';
import { folderOf } from '../../core/commands/presentCaller';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CommandError, type Caller } from '../../core/commands/index';
import type { InboxService } from '../../core/inbox/index';
import type { AppMcpServer } from '../../core/mcp/index';
import { DEFAULT_PROFILE_ID, profilePaths, type ProfileService } from '../../core/profile/index';
import { enclosingSymbol } from '../../core/editor/symbols';
import { checkDenyRead, claudeConfigPaths, CheckClones, CheckProcessSweep, GitCaptureService, ProcessCheckExecutor, resolveCheckEnvironment, SqliteCaptureState, sweepCheckLeftovers, systemProcessTable, userConfigPaths, type CheckEnvironment } from '../../core/review/capture/index';
import { GitBlobReader } from '../../core/review/capture/blobReader';
import { baseCommandHandlers } from '../../core/review/base/baseCommands';
import { BaseReleases, ENDED_SWARM_STATES, hasWorkingAgent, swarmStartRequest, userJobOpen } from '../../core/review/base/baseTriggers';
import type { DecidedBase } from '../../core/review/base/decidedBase';
import { guardedCommitResolver } from '../../core/review/base/commitResolver';
import { SqliteBaseChecks } from '../../core/review/base/SqliteBaseChecks';
import type { BaseChangedEvent, BaseChecks, BaseJobRecord, BaseVerdict } from '../../core/review/base/types';
import { repoDifferenceHash } from '../../core/review/capture/GitCaptureService';
import { permissionSettingsOf } from '../../core/permissions/index';
import { parseIsolationOptions, type IsolationOptions } from '../../core/isolation/providerOptions';
import { atEveryLocalMidnight, dailyLimitUsd, localDay } from '../../core/review/budgetDay';
import { reviewCallerOf } from '../../core/review/reviewCaller';
import { computeBaseline } from '../../core/review/reports/baseline';
import { compareToBaseline } from '../../core/review/reports/compare';
import { createReportReader } from '../../core/review/reports/readReports';
import { GitPolicyLoader } from '../../core/review/policy/index';
import { DefaultRiskRules } from '../../core/review/rules/index';
import { GitReviewerCheckouts, StreamReviewerRuntime } from '../../core/review/reviewer/index';
import { reportReviewInputSchema } from '../../core/review/schemas';
import {
  registerReviewCommands,
  resolveReviewSettings,
  ReviewError,
  type CapturedChangeset,
  type CaptureResult,
  type CaptureService,
  type ChangesetStore,
  type CheckExecutor,
  type ReviewCaller,
  type ReviewCommandHandlers,
  type ReviewerRuntime,
  type ReviewSwarmFacts,
  type RiskRules,
  type UserEditSource,
} from '../../core/review/index';
import { changesetForCaller, detailForCaller } from '../../core/review/manager/callerView';
import { GitMerger } from '../../core/review/manager/GitMerger';
import { PersistentReviewManager } from '../../core/review/manager/PersistentReviewManager';
import { SwitchableChecks, SwitchableReviewer, SwitchableRules } from '../../core/review/manager/pipelineSlots';
import { describeRepoChange, repositoryAlertKey, ReviewInbox } from '../../core/review/manager/ReviewInbox';
import { SqliteReviewBudget } from '../../core/review/manager/SqliteReviewBudget';
import { SwarmReviewFacts, SwarmSendBack } from '../../core/review/manager/SwarmReviewFacts';
import { SqliteChangesetStore } from '../../core/review/store/SqliteChangesetStore';
import { profileLaunchSpec, type SessionService } from '../../core/session/index';
import type { Reason } from '../../core/review/schemas';
import { ENDED_RUN_STATES, resolveSwarmSettings, SwarmError, type SwarmCaller, type SwarmId } from '../../core/swarm/index';
import { Git } from '../../core/swarm/workspace/git';
import { taskBaseDir } from '../../core/tasks/index';
import { TreeFolders } from '../../core/swarm/manager/TreeFolders';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import type { CoordModuleService } from './coord';
import type { SwarmModuleService } from './swarm';

/** The services of the capture and reviewer builders, connected by the integration step. */
export interface ReviewServices {
  readonly capture?: CaptureService;
  readonly rules?: RiskRules;
  readonly checks?: CheckExecutor;
  readonly reviewer?: ReviewerRuntime;
  /** The base check jobs; a check waits for the job of its pair, and the launch hook and the `review_base_*` commands use them. */
  readonly bases?: BaseChecks & Partial<DecidedBase>;
}

export interface ReviewModuleService {
  readonly manager: PersistentReviewManager;
  readonly store: ChangesetStore;
  readonly facts: ReviewSwarmFacts;
  readonly inbox: ReviewInbox;
  /** Connects the capture, rules, check and reviewer services; each is used from the next call on. */
  connect(services: ReviewServices): void;
  /** Stores the captures of `CaptureService` and posts the alerts of the ones that failed. */
  ingest(results: readonly CaptureResult[]): Promise<void>;
  /** Connects the files service, whose saved edits in an agent's worktree the send-back names (0047 section 5.12); until then it names none. */
  connectUserEdits(source: UserEditSource): void;
}

const UI: SwarmCaller = { kind: 'ui' };
/** The ended swarms that the start looks at: a job of an older swarm runs to its end. */
const SWEPT_SWARMS = 1_000;
const NO_VERDICT: BaseVerdict = { state: 'unknown', job: undefined, check: undefined, baseline: undefined };

/**
 * Review module (0040, 0041). Initialized after `swarm` and `coord`: it reads the swarm manager for callers, captures and the
 * merge gate, posts inbox items, and books each check run through the lease service (0050 section 5.3). It builds the SQLite store, the persistent manager and the budget over the
 * swarm's ledger numbers, registers the `review_*` commands and the review handler of `swarm_merge`, and
 * picks up the work an earlier run left open. The capture, rules, check and reviewer services are connected by
 * `connect`; until then a changeset waits for a person and a reviewer run ends with `spawn`.
 */
export function init(
  ctx: ModuleContext,
  deps: {
    writable: SessionModuleHandle['writable'];
    tree: TreeService;
    sessions: SessionService;
    profile: ProfileService;
    inbox: InboxService;
    mcp: AppMcpServer;
    swarm: SwarmModuleService;
    /** The lease service the check executor books its runs through; without it a check books nothing. */
    coord?: Pick<CoordModuleService, 'appLeases'>;
  },
  options: { readonly connectPipeline?: boolean } = {},
): ModuleHandle<ReviewModuleService> {
  const { profile, swarm } = deps;
  const settings = () => resolveReviewSettings(profile.settings().review);
  const store = new SqliteChangesetStore(ctx.db);
  const savedChangesets = store.list().sort((a, b) => a.seq - b.seq);
  const folders = new TreeFolders(deps.tree);
  const facts = new SwarmReviewFacts(swarm.manager, { isWithin: (folderId, scope) => folders.isWithin(folderId, scope), sessionFolderOf: (sessionId) => folderOf(deps.tree, sessionId) });
  const rules = new SwitchableRules();
  const checks = new SwitchableChecks();
  const reviewer = new SwitchableReviewer();
  // The base checks are built with the check executor, which the module connects after it: alerts and handlers read them through this slot.
  let connectedBases: (BaseChecks & Partial<DecidedBase>) | undefined;
  const bases: Pick<BaseChecks, 'verdict'> & DecidedBase = {
    verdict: (commitId, policyHash) => connectedBases?.verdict(commitId, policyHash) ?? NO_VERDICT,
    // A base check store without the lookup of the deciding job answers with its newest verdict.
    decided: (commitId, policyHash) => connectedBases?.decided?.(commitId, policyHash) ?? connectedBases?.verdict(commitId, policyHash) ?? NO_VERDICT,
  };
  const captureState = new SqliteCaptureState(ctx.db);

  const budget = new SqliteReviewBudget({
    db: ctx.db,
    potUsd: (swarmId) => {
      try {
        return swarm.manager.status(swarmId, UI).budget.reviewUsd;
      } catch (error) {
        if (error instanceof SwarmError) return 0;
        throw error;
      }
    },
    dailyUsd: (swarmId) => {
      const policyHash = store.list({ swarmId, limit: 1 })[0]?.policyHash;
      const lowered = policyHash === undefined ? undefined : store.policy(policyHash)?.effective.reviewer.dailyBudgetUsd;
      return dailyLimitUsd(settings().dailyBudgetUsd, lowered);
    },
    dayOf: localDay,
  });

  // The repository snapshot of the capture service, once it is connected; until then nothing is compared.
  let connectedCapture: CaptureService | undefined;
  const repo = {
    latestJob: (swarmId: string, agent: string) => captureState.latestJob(swarmId, agent),
    compareRepo: async (swarmId: SwarmId): Promise<readonly Reason[]> => {
      if (connectedCapture === undefined) return [];
      const reasons = await connectedCapture.compareRepo(swarmId);
      if (reasons.length === 0) inbox.repositoryRestored(swarmId);
      return reasons;
    },
    refreshRef: async (swarmId: SwarmId, ref: string, expectedOld: string, newTip: string) => (connectedCapture === undefined ? false : connectedCapture.refreshRef(swarmId, ref, expectedOld, newTip)),
  };
  // The files module is built after this one, so the manager reads the user's edits through a slot that `connectUserEdits` fills.
  let connectedEdits: UserEditSource | undefined;
  const userEdits: UserEditSource = {
    userEdits: (swarmId, agent, since) => connectedEdits?.userEdits(swarmId, agent, since) ?? [],
    markMentioned: (editIds, decisionId) => connectedEdits?.markMentioned(editIds, decisionId),
  };
  const manager = new PersistentReviewManager({
    store,
    facts,
    rules,
    checks,
    reviewer,
    budget,
    sendBack: new SwarmSendBack(swarm.manager),
    merger: new GitMerger(() => process.env),
    repo,
    pipelineFailed: (changeset, error) => inbox.pipelineFailed(changeset.swarmId, changeset.agent, error),
    repositoryStopped: (swarmId, found) => repositoryAlert(swarmId, true, found),
    userEdits,
    blobs: new GitBlobReader({ repoPathOf: (swarmId) => facts.swarm(swarmId)?.repository?.path }),
    symbolOf: enclosingSymbol,
    tests: store,
    bases,
  });
  const inbox = new ReviewInbox(deps.inbox, store, facts, bases);
  const cleanups: (() => void)[] = [manager.subscribe(inbox.onEvent), manager.subscribe((event) => ctx.events.emit(event))];
  const baseChanged = (job: BaseJobRecord): void => {
    const event: BaseChangedEvent = { type: 'review.base_changed', swarmId: job.swarmId, commitId: job.commitId, policyHash: job.policyHash, jobId: job.id, state: job.state };
    inbox.onEvent(event);
    ctx.events.emit(event);
  };

  cleanups.push(
    manager.subscribe((event) => {
      if (event.type === 'review.changed') releases.onChangeset(event.swarmId);
    }),
  );
  let stopMidnight: (() => void) | undefined;

  const capturing = new Map<string, Promise<void>>();
  /** The capture of an earlier run whose changeset or alert is being stored. */
  let storing: Promise<void> = Promise.resolve();
  /** The captures in flight by swarm: from the end of an agent until its changeset is stored or the capture failed. */
  const inFlight = new Map<SwarmId, number>();
  const callerOf = (caller: Caller): ReviewCaller => reviewCallerOf(caller, (sessionId) => store.runBySession(sessionId)?.state === 'running');
  const requestBase = (request: Parameters<BaseChecks['request']>[0]): void => {
    try {
      connectedBases?.request(request);
    } catch (error) {
      console.warn('review: base check', error);
    }
  };
  const swarmPair = (swarmId: SwarmId): { readonly commitId: string; readonly policyHash: string } | undefined => {
    const commitId = facts.swarm(swarmId)?.repository?.baseCommit;
    const policyHash = captureState.snapshot(swarmId)?.policyHash;
    return commitId === undefined || policyHash === undefined ? undefined : { commitId, policyHash };
  };
  const startCapture = (swarmId: SwarmId, agentName: string): void => {
    if (connectedCapture === undefined) return;
    const agent = facts.swarm(swarmId)?.agents.find((candidate) => candidate.name === agentName);
    if (agent?.workspace !== 'worktree') return;
    const capture = connectedCapture;
    const key = `${swarmId}/${agentName}`;
    const previous = capturing.get(key) ?? Promise.resolve();
    const next = previous
      .then(() => capture.capture({ kind: 'swarm-agent', swarmId, agent: agentName }, 'agent-ended'))
      .then((result) => service.ingest([result]))
      .catch((error: unknown) => console.warn('review: capture', error))
      .finally(() => {
        const left = (inFlight.get(swarmId) ?? 1) - 1;
        if (left > 0) inFlight.set(swarmId, left);
        else inFlight.delete(swarmId);
      });
    inFlight.set(swarmId, (inFlight.get(swarmId) ?? 0) + 1);
    capturing.set(key, next);
  };
  // A swarm that ended lets go of its jobs once its agents have stopped and its captures are checked: the check of a capture waits for the job of its pair.
  const releases = new BaseReleases({
    captures: (swarmId) => Promise.allSettled([...capturing].filter(([key]) => key.startsWith(`${swarmId}/`)).map(([, work]) => work)),
    working: (swarmId) => hasWorkingAgent(facts.swarm(swarmId)?.agents),
    capturing: (swarmId) => inFlight.has(swarmId),
    held: (swarmId) => userJobOpen(swarmId, swarmPair(swarmId), store.list({ swarmId }), bases.verdict),
    checking: (swarmId) => store.list({ swarmId, states: ['captured', 'checking'], limit: 1 }).length > 0,
    release: (swarmId) => void connectedBases?.release(swarmId).catch((error: unknown) => console.warn('review: base checks release', error)),
  });
  const handlers: ReviewCommandHandlers = {
    ...baseCommandHandlers({
      bases: () => connectedBases,
      facts,
      store,
      swarmPair,
      resolver: guardedCommitResolver(),
      callerOf,
      defaultPermissionMode: () => permissionSettingsOf(profile.settings(), { isDefaultProfile: profile.id === DEFAULT_PROFILE_ID }).defaultMode,
    }),
    report_review: (input, caller) => manager.reportReview(input, callerOf(caller)),
    report_outcome: (input, caller) => manager.reportOutcome(input, callerOf(caller)),
    review_list: (input, caller) => ({ changesets: manager.list(input, callerOf(caller)) }),
    review_get: (input, caller) => detailForCaller(manager.get(input, callerOf(caller)), callerOf(caller)),
    review_accept: async (input, caller) => ({ changeset: await manager.accept(input, callerOf(caller)) }),
    review_reject: async (input, caller) => ({ changeset: await manager.reject(input, callerOf(caller)) }),
    review_send_back: async (input, caller) => (input.preview === true ? { preview: manager.sendBackPreview(input, callerOf(caller)) } : { changeset: await manager.sendBack(input, callerOf(caller)) }),
    review_thread: (input, caller) => manager.thread(input, callerOf(caller)),
    review_file_text: (input, caller) => manager.fileText(input, callerOf(caller)),
    review_escalate: async (input, caller) => ({ changeset: await manager.escalate(input, callerOf(caller)) }),
    review_request_escalation: async (input, caller) => ({ changeset: changesetForCaller(await manager.requestEscalation(input, callerOf(caller)), callerOf(caller)) }),
    review_demote: (input, caller) => manager.demote(input, callerOf(caller)),
    review_seen: (input, caller) => manager.seen(input, callerOf(caller)),
    review_accept_repo_change: async (input, caller) => {
      if (caller.kind !== 'ui') throw new ReviewError('out_of_scope', 'agents never accept a repository change');
      if (connectedCapture === undefined) throw new ReviewError('failed', 'the review capture is not connected');
      try {
        await connectedCapture.acceptRepoChange(input.swarmId, input.expectedHash);
      } catch (error) {
        if (error instanceof ReviewError && error.code === 'refused') {
          const now = await repositoryAlert(input.swarmId, true);
          throw new ReviewError('refused', now === undefined ? 'the change that the alert showed is gone, so nothing is left to accept' : `the repository changed again since the alert: ${now.what}; ${now.stored ? 'the alert shows the new change' : 'the alert could not be stored'}`);
        }
        throw error;
      }
      inbox.resolve(repositoryAlertKey(input.swarmId), 'approved');
      return { accepted: true };
    },
  };
  cleanups.push(...registerReviewCommands(ctx.commands, handlers));
  cleanups.push(
    swarm.setMergeHandler(async (input, caller) => {
      try {
        await Promise.all([...capturing].filter(([key]) => key.startsWith(`${input.swarmId}/`)).map(([, work]) => work));
        return await manager.merge({ swarmId: input.swarmId, ...(input.target === undefined ? {} : { target: input.target }), exclude: input.exclude, dryRun: input.dryRun }, callerOf(caller));
      } catch (error) {
        if (error instanceof ReviewError) throw new CommandError(error.code, error.message, error.details);
        throw error;
      }
    }),
  );

  /**
   * Brings the alert of a swarm in line with its repository and says what changed; undefined when nothing did. The alert
   * carries the hash of the change it shows, so the accept applies to that change only, and it comes once for a change.
   * With `stopped`, work waits for the accept, so an alert that the user dismissed or snoozed comes again. A caller that
   * has just compared the repository gives what it `found`.
   */
  const repositoryAlert = async (swarmId: SwarmId, stopped: boolean, found?: readonly Reason[]): Promise<{ what: string; stored: boolean; armed: boolean } | undefined> => {
    let difference: string | undefined;
    let what = describeRepoChange([]);
    let armed = false;
    try {
      const reasons = found ?? (await repo.compareRepo(swarmId));
      if (reasons.length === 0) return undefined;
      armed = reasons.some((reason) => reason.id === 'repo.armed');
      difference = repoDifferenceHash(reasons);
      what = describeRepoChange(reasons);
      const last = inbox.repositoryAlert(swarmId);
      const shown = (last?.payload as { readonly repoDifferenceHash?: unknown } | undefined)?.repoDifferenceHash === difference;
      if (shown && (!stopped || last?.state === 'new' || last?.state === 'seen')) return { what, stored: true, armed };
    } catch (error) {
      console.warn('review: repository comparison', error);
    }
    return { what, stored: inbox.repositoryChanged(swarmId, what, difference), armed };
  };
  const isRepoReason = (reason: Reason): boolean => reason.id === 'repo.armed' || reason.id === 'repo.ref_moved';
  /** The merge gate reads stored changesets only, so the user hears of work that could not be stored. The job of the capture stays pending until the changeset is stored, so the next start takes the work again. */
  const submitOrTell = async (changeset: CapturedChangeset): Promise<void> => {
    const { swarmId, agent } = changeset.subject;
    const job = captureState.pendingJobs().find((candidate) => candidate.changesetId === changeset.id);
    try {
      await manager.submit(changeset);
      if (job !== undefined) captureState.putJob({ ...job, state: 'done', endedAt: new Date().toISOString() });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      const why = store.get(changeset.id) === undefined ? `the changeset could not be stored: ${cause}` : cause;
      if (job !== undefined) {
        try { captureState.putJob({ ...job, error: why }); } catch { /* The pending row retains restart recovery when storage refuses the error. */ }
      }
      inbox.captureFailed(swarmId, agent, why);
      await manager.noNewCapture(swarmId, agent, why);
      throw error;
    }
  };
  // Recovery and the queued-review timer wait for the pipeline: run before it, they would spend reviewer attempts on
  // the unconnected slots.
  let recovered = false;
  const service: ReviewModuleService = {
    manager,
    store,
    facts,
    inbox,
    connectUserEdits: (source) => {
      connectedEdits = source;
    },
    connect: (services) => {
      if (services.rules !== undefined) rules.connect(services.rules);
      if (services.checks !== undefined) checks.connect(services.checks);
      if (services.bases !== undefined) {
        connectedBases = services.bases;
        cleanups.push(services.bases.subscribe(baseChanged));
      }
      if (services.reviewer !== undefined) reviewer.connect(services.reviewer);
      let resumed: Promise<void> = Promise.resolve();
      if (services.capture !== undefined) {
        const connected = services.capture;
        connectedCapture = connected;
        resumed = connected
          // A result that cannot be stored keeps none of the later jobs from running.
          .resumePending((result) => (storing = service.ingest([result]).catch((error: unknown) => console.warn('review: a pending capture', error))))
          .catch((error: unknown) => console.warn('review: pending captures', error));
      }
      // The captures left pending at the last quit run first: until their changesets are stored, a swarm that ended has no checking changeset that holds its jobs.
      if (services.bases !== undefined) void resumed.then(() => releases.sweep(() => swarm.manager.list({ states: ENDED_SWARM_STATES, limit: SWEPT_SWARMS }, UI).map((summary) => summary.id)));
      if (!recovered && rules.connected && checks.connected && reviewer.connected) {
        recovered = true;
        stopMidnight = atEveryLocalMidnight(() => void manager.releaseQueued().catch((error: unknown) => console.warn('review: queued reviews', error)));
        void resumed.then(() => manager.recover(undefined, savedChangesets)).catch((error: unknown) => console.warn('review: recovery', error));
      }
    },
    ingest: async (results) => {
      const failures: unknown[] = [];
      for (const result of results) {
        const { subject, reasons = [] } = result.kind === 'captured' ? result.changeset : result;
        const { swarmId, agent } = subject;
        try {
          const open = reasons.find((reason) => isRepoReason(reason) && (reason.evidence as { accepted?: unknown }).accepted !== true);
          const armed = open?.id === 'repo.armed';
          const alerted = async (): ReturnType<typeof repositoryAlert> => {
            if (open !== undefined) return repositoryAlert(swarmId, armed);
            // A comparison that finds nothing brings the last alert in line.
            if (inbox.repositoryAlert(swarmId) !== undefined) await repo.compareRepo(swarmId).catch((error: unknown) => console.warn('review: repository comparison', error));
            return undefined;
          };
          if (result.kind === 'captured') {
            // The alert waits for no merge that holds the changeset, and a changeset that cannot be stored hides no alert.
            const [stored] = await Promise.allSettled([submitOrTell(result.changeset), alerted()]);
            if (stored.status === 'rejected') throw stored.reason;
            continue;
          }
          // The alert goes first, so that nothing that fails after it can hide it.
          const changed = await alerted();
          if (result.kind === 'no-change') await manager.noNewCapture(swarmId, agent, 'the agent ended without changing its work tree');
          if (result.kind === 'failed') {
            // An alert that shows a changed configuration says why the capture stopped; any other failure is an item of its own.
            if (!armed || changed?.stored !== true || !changed.armed) inbox.captureFailed(swarmId, agent, result.error);
            await manager.noNewCapture(swarmId, agent, `the capture after the send-back failed: ${result.error}`);
          }
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
  };

  if (options.connectPipeline !== false) service.connect(pipelineServices(ctx, deps, { store, facts, manager, settings }));
  cleanups.push(
    swarm.setBeforeFirstLaunch(async (swarmId) => {
      if (connectedCapture === undefined) return;
      let setup;
      try {
        setup = await connectedCapture.prepare(swarmId);
      } catch (error) {
        inbox.captureFailed(swarmId, 'review', error instanceof Error ? error.message : String(error));
        throw error;
      }
      const request = swarmStartRequest({ swarmId, view: facts.swarm(swarmId), commonDir: captureState.snapshot(swarmId)?.commonDir, policy: setup.policy });
      if (request !== undefined) requestBase(request);
      return setup.policy.warnings;
    }),
    // Capture runs when a worktree agent's run ends: its turn is over and its worktree holds the work (0040 section 4.1).
    swarm.manager.subscribe((event) => {
      if (event.type === 'swarm.agent_changed' && ENDED_RUN_STATES.includes(event.state)) startCapture(event.swarmId, event.agent);
      releases.onSwarm(event);
    }),
  );
  return {
    service,
    dispose: async () => {
      stopMidnight?.();
      releases.close();
      // The reviews end after the alert of a pending capture. A failure of `storing` is in the log already.
      const stored = storing.catch(() => undefined);
      // A merge or a capture can last as long as the limit of this handle. The processes of the base jobs end meanwhile.
      const ended = await Promise.allSettled([stored.then(() => manager.shutdown()), stored.then(() => connectedBases?.shutdown()), ...capturing.values()]);
      await reviewer.dispose();
      for (const off of cleanups) off();
      for (const result of ended) if (result.status === 'rejected') throw result.reason;
    },
  };
}

/**
 * The capture, rules, check and reviewer services of the app: the capture and the policy read git objects of the
 * swarm's repository, the check runs through the profile's provider, and reviewers run on the swarm's runtime in a
 * read-only checkout outside the profile data directory, reporting through `report_review`.
 */
function pipelineServices(
  ctx: ModuleContext,
  deps: { readonly writable: SessionModuleHandle['writable']; readonly profile: ProfileService; readonly swarm: SwarmModuleService; readonly coord?: Pick<CoordModuleService, 'appLeases'> },
  parts: { readonly store: SqliteChangesetStore; readonly facts: ReviewSwarmFacts; readonly manager: PersistentReviewManager; readonly settings: () => ReturnType<typeof resolveReviewSettings> },
): Required<ReviewServices> {
  const { profile, swarm } = deps;
  const appRoot = ctx.profile?.root ?? ctx.dataDir;
  const paths = profilePaths(appRoot, profile.id);
  const launch = () => profileLaunchSpec(profile.settings(), paths, process.env);
  const claudeDir = () => launch().claudeConfigDir ?? join(homedir(), '.claude');
  const deniedReads = (options: IsolationOptions) =>
    checkDenyRead({ agent: options.extraDenyRead, appRoot, appDirs: ctx.protectedReadDirs ?? [], claude: claudeConfigPaths({ configured: launch().claudeConfigDir, home: homedir() }), home: homedir() });
  const capture = new GitCaptureService({
    facts: parts.facts,
    store: parts.store,
    loader: new GitPolicyLoader(),
    state: new SqliteCaptureState(ctx.db),
    dataDir: ctx.dataDir,
    overlay: () => parts.settings().policy,
    userConfigPaths: () => userConfigPaths(claudeDir()),
  });
  const environment = async (): Promise<CheckEnvironment> => {
    const settings = profile.settings();
    const { options, invalid } = parseIsolationOptions(settings.isolation.options);
    return resolveCheckEnvironment({
      provider: settings.isolation.provider,
      bashSandbox: permissionSettingsOf(settings, { isDefaultProfile: profile.id === DEFAULT_PROFILE_ID }).network.bashSandbox,
      profileEnv: Object.fromEntries(Object.entries(launch().env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      srt: {
        binary: options.srtBinary ?? process.env['AGIDE_SRT_BIN'] ?? 'srt',
        settingsDir: join(ctx.dataDir, 'isolation', 'srt-checks'),
        appState: { root: appRoot },
        extraDenyRead: deniedReads(options),
        invalidOptions: invalid,
      },
    });
  };
  // Every check run clones the caches it needs below the task base, on the volume of the real caches.
  const clonesRoot = join(taskBaseDir(), 'review-check-caches', profile.id);
  const checkoutRoot = join(taskBaseDir(), 'review-checks', profile.id);
  const clones = new CheckClones({ root: clonesRoot, readPolicy: () => {
    const { options, invalid } = parseIsolationOptions(profile.settings().isolation.options);
    const writable = deps.writable.directories();
    return {
      // An invalid entry can be a denial of a cache, so no cache is cloned beside one.
      denied: invalid.length > 0 ? ['/'] : deniedReads(options),
      writable,
      complete: deps.writable.complete(),
    };
  } });
  const processes = new CheckProcessSweep({ table: systemProcessTable({ roots: [checkoutRoot, clonesRoot] }) });
  // What a killed app left (processes, checkouts, settings files, clones) goes before the first run starts.
  const ready = sweepCheckLeftovers({ processes, checkoutRoot, settingsDir: join(ctx.dataDir, 'isolation', 'srt-checks'), clones }).catch((error: unknown) => console.warn('review: check leftovers', error));
  // The jobs run through the executor, which is built after them: a run waits for it.
  let executorReady: (executor: ProcessCheckExecutor) => void = () => undefined;
  const executor = new Promise<ProcessCheckExecutor>((resolve) => (executorReady = resolve));
  const bases = new SqliteBaseChecks({
    db: ctx.db,
    store: parts.store,
    runner: { runBase: async (request, signal) => (await executor).runBase(request, signal) },
    computeBaseline,
    slots: parts.settings().maxConcurrentChecks,
  });
  const checks = new ProcessCheckExecutor({
    environment,
    checkoutRoot: (swarmId, runId) => join(checkoutRoot, swarmId, runId),
    dataDir: ctx.dataDir,
    clones,
    processes,
    ready,
    bases,
    reports: createReportReader(),
    compare: compareToBaseline,
    tests: parts.store,
    maxConcurrent: () => parts.settings().maxConcurrentChecks,
    ...(deps.coord === undefined ? {} : { leases: deps.coord.appLeases }),
    diskMiB: () => parts.settings().checkDiskMiB,
  });
  executorReady(checks);
  const reviewer = new StreamReviewerRuntime({
    runtime: swarm.runtime,
    tiers: () => resolveSwarmSettings(profile.settings().swarm).tiers,
    checkouts: new GitReviewerCheckouts(new Git(undefined, () => launch().env), join(taskBaseDir(), 'review-runs')),
    // The in-memory runtime has no MCP server: its report step stands in for the tool call.
    requireReportToolListed: !swarm.fakeRuntime,
    ...(swarm.fakeRuntime
      ? {
          onReportCall: async (sessionId: string, input: Record<string, unknown>) => {
            const parsed = reportReviewInputSchema.safeParse(input);
            if (parsed.success) await parts.manager.reportReview(parsed.data, { kind: 'reviewer', sessionId }).catch(() => undefined);
          },
        }
      : {}),
  });
  return { capture, rules: new DefaultRiskRules(), checks, reviewer, bases };
}
