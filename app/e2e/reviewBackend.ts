import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { DEFAULT_EDITOR_SETTINGS } from '../src/core/editor/settings';
import { FILE_COMMAND_INPUTS } from '../src/core/files/commands';
import { untrustedBlock } from '../src/core/coord/untrusted';
import { InMemoryBaseChecks } from '../src/core/review/base/InMemoryBaseChecks';
import type { BaseChangedEvent, BaseFixDraft, BaseJobRecord, BaseStatusEntry, BaseStatusResult, BaseTrigger, BaseVerdictResult, ComputeBaseline } from '../src/core/review/base/types';
import { REVIEW_COMMAND_INPUTS, type ReviewCommandId } from '../src/core/review/commands';
import { ScriptedBaseRunner } from '../src/core/review/fakes/fakeBase';
import { captureFixture, changesetIdOf, policySnapshot, sha1Of, type FixtureFile } from '../src/core/review/fakes/fixtures';
import { catalogueReason, FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../src/core/review/fakes/fakes';
import { InMemoryReviewManager } from '../src/core/review/manager/InMemoryReviewManager';
import { reviewPolicySchema } from '../src/core/review/policy/schema';
import type { Baseline, FailureSets, TestFailure, TestRunSummary } from '../src/core/review/reports/types';
import { InMemoryReviewerRuntime, REPORT_REVIEW_TOOL } from '../src/core/review/reviewer/InMemoryReviewerRuntime';
import { reportReviewInputSchema, type ChangesetRecord, type CheckRecord, type FileKind } from '../src/core/review/schemas';
import { DEFAULT_REVIEW_SETTINGS } from '../src/core/review/settings';
import { InMemoryChangesetStore } from '../src/core/review/store/InMemoryChangesetStore';
import { FakeBlobReader, FakeUserEdits } from '../src/core/review/threads/threadFixtures';
import { BASE_ALERT_ORIGIN, ReviewError, REVIEW_ITEM_ORIGIN, type ReviewManager, type ReviewRunRequest } from '../src/core/review/types';
import { SWARM_COMMAND_INPUTS } from '../src/core/swarm/commands';
import { InMemoryAgentRuntime } from '../src/core/swarm/runtime/InMemoryAgentRuntime';

/**
 * The review manager of 0041 on its in-memory services, for the tests of the review screens: the real state
 * machine, seen marks, drafts, accept and merge rules with a scripted reviewer, and no git or Claude. A test
 * submits the captures an agent would make; `attachReviewBackend` routes the `review_*` commands and `swarm_merge`
 * of one window to it and adds the review items to the inbox list.
 */
export interface ReviewBackend {
  readonly manager: ReviewManager;
  readonly swarmId: string;
  readonly checks: FakeCheckExecutor;
  /** The base check jobs on the in-memory implementation; the spec ends each base run through `baseRunner`. */
  readonly bases: InMemoryBaseChecks;
  readonly baseRunner: ScriptedBaseRunner;
  /** The base commit and the policy hash of every capture: the pair the base jobs and the base alert are about. */
  readonly baseCommit: string;
  readonly policyHash: string;
  /** Queues a base job for the pair of the captures, as the swarm start, a merge, a capture or the user would. */
  requestBase(trigger?: BaseTrigger, options?: { readonly reports?: boolean }): BaseJobRecord;
  /** What `review_base_status` answers for the swarm: the pair of the captures with the verdict and the newest job. */
  baseStatus(): BaseStatusResult;
  /** The commit of a branch that has no stored base job: `main` resolves to it. */
  readonly otherCommit: string;
  /**
   * What `review_base_verdict` answers for a base text: the empty text and `HEAD` are the commit of the captures, a full id or an abbreviation
   * of at least four characters of it is that commit, `main` is `otherCommit`, and any other text names no commit (`not_found`).
   */
  baseVerdicts(base?: string): BaseVerdictResult;
  /** The base text of every question that `baseVerdicts` answered, in order, so a test can wait for the answer to one. */
  readonly verdictAsks: string[];
  /** What `review_base_fix_draft` answers for a red pair; refused for a pair that is not red and `not_found` for a swarm that is gone. */
  baseFixDraft(swarm: string, commitId: string, policyHash: string): BaseFixDraft;
  /** Removes the swarm, as a user would: its base fix draft is refused from then on. */
  removeSwarm(): void;
  readonly rules: FakeRiskRules;
  readonly sendBack: FakeSendBackChannel;
  /** The text of the blobs of a changeset's files, for `review_file_text` and the context of threads outside the hunks. */
  readonly blobs: FakeBlobReader;
  /** The files the user saved in a worktree (`file_user_edits`), which the send-back names. */
  readonly userEdits: FakeUserEdits;
  /** The reviewer's next report, as the fields of `report_review` without the changeset id. */
  setReport(report: Record<string, unknown>): void;
  /** What the agent captures next: files with one body per hunk. Resolves once the pipeline has stopped. */
  capture(seed: string, files: readonly FixtureFile[], options?: CaptureOptions): Promise<ChangesetRecord>;
  latest(agent?: string): ChangesetRecord;
  inboxItems(): unknown[];
  close(): Promise<void>;
}

/**
 * The whole old and new texts of a file whose hunks are given as the fixtures give them: hunk n starts at line 1 plus ten times n on
 * both sides, the lines between hunks are numbered filler, and ten filler lines follow the last hunk. The lines of a hunk stay on the lines the
 * stored hunk names, so a thread anchored by the hunk and a line of the diff agree.
 */
export function fileTexts(hunks: readonly string[]): { readonly oldText: string; readonly newText: string } {
  const before: string[] = [];
  const after: string[] = [];
  const fill = (lines: string[], upTo: number): void => {
    while (lines.length < upTo) lines.push(`line ${String(lines.length + 1)}`);
  };
  hunks.forEach((body, index) => {
    fill(before, index * 10);
    fill(after, index * 10);
    const rows = body.split('\n');
    if (rows.at(-1) === '') rows.pop();
    for (const row of rows) {
      if (row.startsWith('+')) after.push(row.slice(1));
      else if (row.startsWith('-')) before.push(row.slice(1));
      else {
        before.push(row.slice(1));
        after.push(row.slice(1));
      }
    }
  });
  fill(before, before.length + 10);
  fill(after, after.length + 10);
  return { oldText: before.join('\n'), newText: after.join('\n') };
}

const POLICY = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } }), 'e2e');
const BASE_COMMIT = sha1Of('base');
const OTHER_COMMIT = sha1Of('main');
/** The changeset states in which a changeset does not stand on its base. */
const DECIDED = ['accepted', 'rejected', 'superseded'];
const REPORTS_POLICY = reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'], reports: { junit: ['reports/*.xml'] } } });
const SETTLED = ['awaiting_human', 'accepted', 'sent_back', 'rejected', 'queued_for_budget', 'superseded'];

export interface CaptureOptions {
  readonly agent?: string;
  /** Reason ids of the catalogue, or an id with the subject and evidence the rules would give it. Default: `size.large`. */
  readonly reasons?: readonly (string | { readonly id: string; readonly subject?: string; readonly evidence?: Record<string, unknown> })[];
  /** The kind of a file by index, such as `binary`; such a file keeps no hunks. */
  readonly kinds?: Readonly<Record<number, FileKind>>;
  /**
   * What the fake check executor reports for the checkpoint run: the outcome and the outcome of the base run of the same capture (a failed
   * run on a failed base reads as `check.base_red` and waits for a person), the counts of the test report, its failing cases and the failure sets
   * of the comparison with the baseline.
   */
  readonly check?: {
    readonly outcome?: CheckRecord['outcome'];
    readonly base?: CheckRecord['outcome'];
    readonly tests?: TestRunSummary;
    readonly failures?: readonly TestFailure[];
    readonly sets?: FailureSets;
    readonly baseline?: Baseline;
  };
}

/** The baseline of a job from its runs, as `computeBaseline` of the reports reader gives it: failing in every run is known, in some runs flaky. */
const computeBaseline: ComputeBaseline = (job, runs, minTests) => {
  const failed = runs.map((run) => new Set(run.cases.filter((test) => test.status === 'failed' || test.status === 'error').map((test) => test.key)));
  const everyKey = [...new Set(failed.flatMap((keys) => [...keys]))];
  const known = everyKey.filter((key) => failed.every((keys) => keys.has(key)));
  const flaky = everyKey.filter((key) => !known.includes(key));
  const executed = runs[0]?.executed ?? 0;
  const state = executed < minTests ? 'no_tests' : known.length > 0 ? 'red' : flaky.length > 0 ? 'flaky' : 'clean';
  return { commitId: job.commitId, policyHash: job.policyHash, jobId: job.id, state, known, flaky, executed };
};

export async function createReviewBackend(options: { readonly goal?: string; readonly agents?: readonly string[]; readonly repoPath?: string } = {}): Promise<ReviewBackend> {
  const swarmId = 'sw1';
  const agents = new InMemoryAgentRuntime();
  const store = new InMemoryChangesetStore();
  const blobs = new FakeBlobReader();
  const userEdits = new FakeUserEdits();
  let report: Record<string, unknown> = { verdict: 'revise', claimCheck: 'partly', summary: 'The validation misses an empty name.', findings: [] };
  let manager: InMemoryReviewManager | undefined;
  const reviewer = new InMemoryReviewerRuntime({
    runtime: agents,
    script: (request: ReviewRunRequest) => `/tool ${REPORT_REVIEW_TOOL} ${JSON.stringify({ changesetId: request.changesetId, ...report })}\n/cost 0.05\n/text reported`,
    onReportCall: async (sessionId, input) => {
      const parsed = reportReviewInputSchema.safeParse(input);
      if (parsed.success) await manager?.reportReview(parsed.data, { kind: 'reviewer', sessionId }).catch(() => undefined);
    },
  });
  const facts = new InMemorySwarmFacts();
  facts.addFolder('folder-swarm');
  facts.addSwarm(swarmId, { folderId: 'folder-swarm', goal: options.goal ?? 'Add input validation to the signup form', defaultTarget: 'main' });
  for (const name of options.agents ?? ['worker']) facts.addAgent(swarmId, { name, sessionId: `session-${name}` });
  const checks = new FakeCheckExecutor();
  const rules = new FakeRiskRules();
  const sendBack = new FakeSendBackChannel();
  store.putPolicy(POLICY);
  const baseRunner = new ScriptedBaseRunner();
  const bases = new InMemoryBaseChecks({ runner: baseRunner, store, computeBaseline });
  const requestBase = (trigger: BaseTrigger = 'swarm_start', extra: { readonly reports?: boolean } = {}): BaseJobRecord =>
    bases.request({ swarmId, commonDir: '/repo/.git', commitId: BASE_COMMIT, policyHash: POLICY.hash, policy: extra.reports === true ? REPORTS_POLICY : POLICY.effective, trigger });
  manager = new InMemoryReviewManager({ store, facts, rules, checks, reviewer, budget: new FakeReviewBudget(10), sendBack, merger: new FakeMerger(), blobs, userEdits, tests: store });
  const live = manager;

  const waitSettled = async (id: string): Promise<ChangesetRecord> => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const found = store.get(id)!;
      if (SETTLED.includes(found.state)) return found;
      if (Date.now() > deadline) throw new Error(`the changeset stayed ${found.state}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const command = POLICY.effective.check?.command.join(' ') ?? '';
  /**
   * The newest job of the pair that ended green or red, which is the stored base check of the review module: a job that did not run stores no row,
   * so the earlier result stays the stored one.
   */
  let storedBase: 'green' | 'red' | undefined;
  bases.subscribe((job) => {
    if (job.state === 'green' || job.state === 'red') storedBase = job.state;
  });
  let swarmExists = true;
  const verdictAsks: string[] = [];
  const standsOnBase = (): boolean => store.list({ swarmId }).some((item) => !DECIDED.includes(item.state) && item.baseCommit === BASE_COMMIT && item.policyHash === POLICY.hash);
  /**
   * The alert the review module posts for a red base: one for the pair, while a changeset of the swarm that is not decided stands on it; it
   * ends when a job of the pair ends green or when no such changeset is left.
   */
  const baseAlerts = (): unknown[] => {
    if (storedBase !== 'red' || !standsOnBase()) return [];
    const ended = bases.verdictsOfCommit(BASE_COMMIT).find((entry) => entry.policyHash === POLICY.hash);
    if (ended === undefined) return [];
    const open = bases.verdict(BASE_COMMIT, POLICY.hash);
    const at = ended.job?.endedAt ?? new Date().toISOString();
    return [
      {
        id: 'base-alert',
        folderId: null,
        folderRemoved: false,
        kind: 'alert',
        state: 'new',
        urgency: 'high',
        source: 'app',
        origin: BASE_ALERT_ORIGIN,
        message: `The check fails on the base commit, also on a second run: ${command}`,
        textAuthor: 'app',
        payload: { swarmId, baseCommit: BASE_COMMIT, policyHash: POLICY.hash, jobId: ended.job?.id, state: open.state === 'pending' ? open.job?.state : 'red', ...(ended.baseline === undefined ? {} : { failing: ended.baseline.known.length }), canFix: true },
        occurrences: 1,
        createdAt: at,
        updatedAt: at,
      },
    ];
  };
  const baseStatus = (): BaseStatusResult => {
    const verdict = bases.verdict(BASE_COMMIT, POLICY.hash);
    const job = verdict.job;
    const entry: BaseStatusEntry = {
      commitId: BASE_COMMIT,
      policyHash: POLICY.hash,
      use: 'swarm',
      state: verdict.state,
      job: job === undefined ? null : { id: job.id, state: job.state, trigger: job.trigger, requestedAt: job.requestedAt, endedAt: job.endedAt },
      tests: verdict.check?.tests ?? null,
      baseline: verdict.baseline?.state ?? 'none',
    };
    return { swarmId, pairs: [entry] };
  };
  /** The draft of a one-agent swarm that fixes the red base: app text for the goal, and the failing tests and the end of the output as data in the prompt. */
  const resolveBase = (base: string | undefined): string => {
    const text = (base ?? '').trim();
    if (text === '' || text === 'HEAD') return BASE_COMMIT;
    if (text === 'main') return OTHER_COMMIT;
    if (text.length >= 4 && BASE_COMMIT.startsWith(text)) return BASE_COMMIT;
    throw new ReviewError('not_found', `no commit named ${text}`);
  };
  const fixDraft = (swarm: string, commitId: string, policyHash: string): BaseFixDraft => {
    if (swarm !== swarmId || !swarmExists) throw new ReviewError('not_found', 'the swarm does not exist');
    const verdict = bases.verdictsOfCommit(commitId).find((entry) => entry.policyHash === policyHash);
    if (verdict?.state !== 'red') throw new ReviewError('refused', 'the base check of this commit is not red');
    const names = verdict.check === undefined ? [] : store.testFailures(verdict.check.id).map((failure) => `${failure.suite} ${failure.name}`);
    return {
      definition: {
        version: 1,
        goal: `Make the project check pass on this commit: ${command}. Do not delete, skip or weaken tests.`,
        purpose: { kind: 'base_fix', commitId, policyHash },
        repository: { path: options.repoPath ?? '/repos/e2e', base: commitId },
        permissionMode: 'auto',
        budget: { usdTotal: 3, wallClockMinutes: 60 },
        agents: [
          {
            name: 'base-fixer',
            role: 'worker',
            workspace: 'worktree',
            prompt: `Make the project check pass on this commit.\n${untrustedBlock('failing tests', names.join('\n'))}\n${untrustedBlock('check output', verdict.check?.outputTail ?? '')}`,
          },
        ],
      },
    };
  };

  return {
    manager: live,
    swarmId,
    blobs,
    userEdits,
    checks,
    bases,
    baseRunner,
    baseCommit: BASE_COMMIT,
    policyHash: POLICY.hash,
    otherCommit: OTHER_COMMIT,
    requestBase,
    baseStatus,
    baseVerdicts: (base) => {
      verdictAsks.push(base ?? '');
      return bases.verdictsOfCommit(resolveBase(base));
    },
    verdictAsks,
    baseFixDraft: fixDraft,
    removeSwarm: () => {
      swarmExists = false;
    },
    rules,
    sendBack,
    setReport: (next) => {
      report = next;
    },
    capture: async (seed, files, extra = {}) => {
      const agent = extra.agent ?? 'worker';
      rules.set(
        agent,
        (extra.reasons ?? ['size.large']).map((reason) => {
          const spec = typeof reason === 'string' ? { id: reason } : reason;
          return catalogueReason(spec.id as Parameters<typeof catalogueReason>[0], { ...('subject' in spec && spec.subject !== undefined ? { subject: spec.subject } : {}), ...('evidence' in spec && spec.evidence !== undefined ? { evidence: spec.evidence } : {}) });
        }),
      );
      const base = captureFixture({ seed, agent, sessionId: `session-${agent}`, policyHash: POLICY.hash, files, claim: { source: 'report_outcome', summary: `Done: ${seed}`, confidence: 'medium', testsRun: ['pnpm test'], unverified: ['browser behaviour'] } });
      const kinds = extra.kinds ?? {};
      const withKinds = {
        ...base,
        files: base.files.map((file) => (kinds[file.idx] === undefined ? file : { ...file, kind: kinds[file.idx]! })),
        hunks: base.hunks.filter((hunk) => kinds[hunk.fileIdx] === undefined),
      };
      withKinds.files.forEach((file) => {
        const hunks = files[file.idx]?.hunks ?? [];
        if (file.kind !== 'text' || hunks.length === 0) return;
        const texts = fileTexts(hunks);
        if (file.oldBlob !== null) blobs.putAt(file.oldBlob, texts.oldText);
        if (file.newBlob !== null) blobs.putAt(file.newBlob, texts.newText);
      });
      if (extra.check !== undefined) {
        const planned = extra.check;
        const id = changesetIdOf(seed);
        checks.set(id, planned.outcome ?? 'passed', planned.base);
        if (planned.tests !== undefined) checks.setTests(id, planned.tests, planned.failures ?? [], { ...(planned.sets === undefined ? {} : { sets: planned.sets }), ...(planned.baseline === undefined ? {} : { baseline: planned.baseline }) });
      }
      const submitted = await live.submit(withKinds);
      return waitSettled(submitted.id);
    },
    latest: (agent = 'worker') => store.latest(swarmId, agent)!,
    inboxItems: () => [
      ...baseAlerts(),
      ...(options.agents ?? ['worker']).flatMap((agent) => {
        const latest = store.latest(swarmId, agent);
        if (latest === undefined || (latest.state !== 'awaiting_human' && latest.state !== 'queued_for_budget')) return [];
        const reasons = store.reasons(latest.id).map((reason) => reason.id);
        const worst = store.reports(latest.id).at(-1)?.findings.some((finding) => finding.severity === 'blocker' || finding.severity === 'major') ?? false;
        return [
          {
            id: `review-${agent}`,
            folderId: null,
            folderRemoved: false,
            kind: 'review',
            state: 'new',
            urgency: 'normal',
            source: 'app',
            origin: REVIEW_ITEM_ORIGIN,
            message: `${agent} in ${options.goal ?? 'Add input validation to the signup form'}: rung ${latest.rung}, ${reasons.slice(0, 3).join(', ')}`,
            textAuthor: 'app',
            payload: { swarmId, agent, changesetId: latest.id, rung: latest.rung, contentHash: latest.contentHash, state: latest.state, cardAccept: !worst && ['A', 'B', 'C'].includes(latest.rung), hasReport: store.reports(latest.id).length > 0 },
            linkAnchor: { changesetId: latest.id },
            occurrences: 1,
            createdAt: latest.createdAt,
            updatedAt: latest.updatedAt,
          },
        ];
      }),
    ],
    close: async () => {
      await live.shutdown();
      await bases.shutdown();
      await reviewer.dispose();
      await agents.dispose();
    },
  };
}

/** What `window.api.invoke` answers for a command, as `CommandResult`. */
async function answer(backend: ReviewBackend, id: string, input: unknown): Promise<unknown> {
  const { manager } = backend;
  const ui = { kind: 'ui' } as const;
  try {
    if (id === 'swarm_merge') {
      const { target, ...rest } = SWARM_COMMAND_INPUTS.swarm_merge.parse(input);
      return { ok: true, value: await manager.merge({ ...rest, ...(target === undefined ? {} : { target }) }, ui) };
    }
    if (id === 'editor_settings') return { ok: true, value: { editor: DEFAULT_EDITOR_SETTINGS, review: { dwellMs: DEFAULT_REVIEW_SETTINGS.dwellMs, lineByLine: DEFAULT_REVIEW_SETTINGS.lineByLine } } };
    if (id === 'file_user_edits') {
      const { swarmId, agent } = FILE_COMMAND_INPUTS.file_user_edits.parse(input);
      return { ok: true, value: backend.userEdits.userEdits(swarmId, agent) };
    }
    const schema = REVIEW_COMMAND_INPUTS[id as ReviewCommandId];
    const parsed = schema.parse(input) as never;
    const value = await {
      // The result shapes of main/modules/review.ts, which the window receives from the real module.
      review_list: () => ({ changesets: manager.list(parsed, ui) }),
      review_get: () => manager.get(parsed, ui),
      review_accept: async () => ({ changeset: await manager.accept(parsed, ui) }),
      review_reject: async () => ({ changeset: await manager.reject(parsed, ui) }),
      review_send_back: async () => ((parsed as { preview?: boolean }).preview === true ? { preview: manager.sendBackPreview(parsed, ui) } : { changeset: await manager.sendBack(parsed, ui) }),
      review_thread: () => manager.thread(parsed, ui),
      review_file_text: () => manager.fileText(parsed, ui),
      review_escalate: async () => ({ changeset: await manager.escalate(parsed, ui) }),
      review_demote: () => manager.demote(parsed, ui),
      review_seen: () => manager.seen(parsed, ui),
      review_base_status: () => backend.baseStatus(),
      review_base_verdict: () => backend.baseVerdicts((parsed as { base?: string }).base),
      review_base_rerun: () => backend.bases.rerun((parsed as { swarmId: string }).swarmId, (parsed as { commitId: string }).commitId, (parsed as { policyHash: string }).policyHash),
      review_base_fix_draft: () => backend.baseFixDraft((parsed as { swarmId: string }).swarmId, (parsed as { commitId: string }).commitId, (parsed as { policyHash: string }).policyHash),
    }[id as 'review_list']();
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ReviewError) return { ok: false, error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } };
    return { ok: false, error: { code: 'failed', message: error instanceof Error ? error.message : String(error) } };
  }
}

/**
 * Sets the `__agideApi` seam of the page (see `renderer/api.ts`) to a wrapper of `window.api`: the `review_*` commands and `swarm_merge` go to the backend,
 * `inbox_list` gets the review items added, and every other command and event passes through. Review events and
 * the inbox change reach the window's subscribers.
 */
export async function attachReviewBackend(page: Page, backend: ReviewBackend): Promise<void> {
  const id = randomBytes(4).toString('hex');
  await page.exposeFunction(`__agideReview${id}`, (command: string, input: unknown) => answer(backend, command, input));
  await page.exposeFunction(`__agideInbox${id}`, () => backend.inboxItems());
  await page.evaluate((suffix: string) => {
    const scope = globalThis as unknown as Record<string, any>;
    const original = scope['api'];
    const listeners = new Set<(event: unknown) => void>();
    const review = (command: string, input: unknown): Promise<unknown> => scope[`__agideReview${suffix}`](command, input);
    const wrapped = {
      invoke: async (command: string, input?: unknown) => {
        if (command.startsWith('review_') || command === 'swarm_merge' || command === 'file_user_edits' || command === 'editor_settings') return review(command, input);
        const result = await original.invoke(command, input);
        if (command !== 'inbox_list' || !result.ok) return result;
        const extra = (await scope[`__agideInbox${suffix}`]()) as unknown[];
        const wanted: string[] = (input as { states?: string[] } | undefined)?.states ?? [];
        if (!wanted.includes('new')) return result;
        return { ok: true, value: { ...result.value, items: [...extra, ...result.value.items], unread: result.value.unread + extra.length } };
      },
      listCommands: () => original.listCommands(),
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        const off = original.subscribe(listener);
        return () => {
          listeners.delete(listener);
          off();
        };
      },
    };
    scope['__agideApi'] = wrapped;
    scope['__agideEmit'] = (event: unknown) => listeners.forEach((listener) => listener(event));
  }, id);
  const emit = (payload: unknown): void => void page.evaluate((value) => (globalThis as unknown as { __agideEmit(event: unknown): void }).__agideEmit(value), payload).catch(() => undefined);
  backend.manager.subscribe((event) => {
    emit(event);
    if (event.type === 'review.changed') emit({ type: 'inbox.item_changed', item: { id: 'review', kind: 'review' }, change: 'updated' });
  });
  // A job of the pair changed: the window reloads its base views, and the inbox list gains or loses the alert of a red base.
  backend.bases.subscribe((job) => {
    const event: BaseChangedEvent = { type: 'review.base_changed', swarmId: job.swarmId, commitId: job.commitId, policyHash: job.policyHash, jobId: job.id, state: job.state };
    emit(event);
    emit({ type: 'inbox.item_changed', item: { id: 'base-alert', kind: 'alert' }, change: 'updated' });
  });
}
