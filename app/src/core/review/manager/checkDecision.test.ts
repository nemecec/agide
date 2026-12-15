import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
import { captureFixture, policySnapshot, sha1Of, sha256Of } from '../fakes/fixtures';
import { reviewPolicySchema, type ReviewPolicyInput } from '../policy/schema';
import type { FailureSets } from '../reports/types';
import { InMemoryReviewerRuntime } from '../reviewer/InMemoryReviewerRuntime';
import { DefaultRiskRules } from '../rules';
import { baselineOf, failureSets, testRef, testSummary, unreadSummary } from '../rules/ruleFixtures';
import type { ChangesetRecord, CheckRecord } from '../schemas';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import type { CheckOutcomeSet } from '../types';
import { DEFAULT_CHECK_DECISION, decideAfterCheck, rerunForFlakyFailures } from './checkDecision';
import { InMemoryReviewManager } from './InMemoryReviewManager';
import { checkFailedText, noTestsText, reportMissingText } from './sendBackText';

const changeset = (patch: Partial<ChangesetRecord> = {}): ChangesetRecord =>
  ({ id: 'cs_0123456789abcdef', swarmId: 'sw1', agent: 'worker', attempt: 0, rung: 'A', floor: 'A', state: 'assessed', ...patch }) as ChangesetRecord;
const run = (outcome: CheckRecord['outcome']): { checkpoint: CheckRecord } => ({
  checkpoint: {
    id: 'chk_1',
    changesetId: 'cs_0123456789abcdef',
    target: 'checkpoint',
    commitId: sha1Of('c'),
    policyHash: sha256Of('p'),
    command: ['pnpm', 'test'],
    outcome,
    notRunReason: null,
    exitCode: outcome === 'passed' ? 0 : 1,
    signal: null,
    durationMs: 1,
    outputPath: null,
    outputTail: 'output',
    truncated: false,
    startedAt: '2026-11-28T10:00:00.000Z',
    endedAt: '2026-11-28T10:00:01.000Z',
  },
});
const POLICY = reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } });
const ids = (...values: string[]): ReadonlySet<string> => new Set(values);
const nonceless = (text: string): string => text.replaceAll(/[0-9a-f]{12}/g, 'NONCE');

describe('the default decision after a check', () => {
  it('accepts a changeset at rung A whose check passed, and only then', () => {
    expect(decideAfterCheck({ changeset: changeset(), policy: POLICY, reasonIds: ids(), outcome: run('passed'), retryLimit: 2 }), 'rung A and a passed check').toEqual({ kind: 'accept' });
    expect(decideAfterCheck({ changeset: changeset({ rung: 'B' }), policy: POLICY, reasonIds: ids(), outcome: run('passed'), retryLimit: 2 }).kind, 'rung B is reviewed').toBe('review');
    expect(decideAfterCheck({ changeset: changeset(), policy: POLICY, reasonIds: ids(), outcome: undefined, retryLimit: 2 }).kind, 'no check, no accept').toBe('review');
    expect(decideAfterCheck({ changeset: changeset(), policy: POLICY, reasonIds: ids(), outcome: run('timed_out'), retryLimit: 2 }).kind, 'a timed out check is not a pass').toBe('review');
  });

  it('sends a failed check back with the text of before while attempts remain', () => {
    const outcome = run('failed');
    const decision = decideAfterCheck({ changeset: changeset({ rung: 'C', attempt: 1 }), policy: POLICY, reasonIds: ids('check.failed'), outcome, retryLimit: 2 });
    expect(decision.kind, 'attempts remain').toBe('send_back');
    expect(nonceless(decision.kind === 'send_back' ? decision.message : ''), 'the text of the failed check').toBe(nonceless(checkFailedText(outcome)));
  });

  it('goes to review when the attempts are used up, when the check failed on the base too, and without a failed check', () => {
    const outcome = run('failed');
    expect(decideAfterCheck({ changeset: changeset({ rung: 'C', attempt: 2 }), policy: POLICY, reasonIds: ids('check.failed'), outcome, retryLimit: 2 }).kind, 'attempts used up').toBe('review');
    expect(decideAfterCheck({ changeset: changeset({ rung: 'C' }), policy: POLICY, reasonIds: ids('check.base_red'), outcome, retryLimit: 2 }).kind, 'a red base is not sent back').toBe('review');
    expect(decideAfterCheck({ changeset: changeset({ rung: 'C' }), policy: POLICY, reasonIds: ids('size.large'), outcome: run('passed'), retryLimit: 2 }).kind, 'no failed check').toBe('review');
  });

  it('does not repeat a failed run without a parsed report by default', () => {
    expect(DEFAULT_CHECK_DECISION.rerun({ changeset: changeset(), outcome: run('failed'), policy: POLICY }), 'no rerun').toBe(false);
  });

  it('takes the rerun and the decision of the app by default', () => {
    expect(DEFAULT_CHECK_DECISION.rerun, 'the default rerun is the flaky-failure rerun').toBe(rerunForFlakyFailures);
    expect(DEFAULT_CHECK_DECISION.decide, 'the default decision is decideAfterCheck').toBe(decideAfterCheck);
  });
});

const withReports = (check: Partial<NonNullable<ReviewPolicyInput['check']>> = {}) => reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'], reports: { junit: ['reports/*.xml'] }, ...check } });
const outcomeOf = (patch: { checkpoint?: Partial<CheckRecord>; base?: CheckRecord['outcome']; failures?: FailureSets; baseline?: ReturnType<typeof baselineOf> } = {}): CheckOutcomeSet => {
  const failed = run('failed').checkpoint;
  return {
    checkpoint: { ...failed, tests: testSummary(10, 1), ...patch.checkpoint },
    ...(patch.base === undefined ? {} : { base: { ...run(patch.base).checkpoint, id: 'chk_base', target: 'base' as const, changesetId: null } }),
    ...(patch.failures === undefined ? {} : { failures: patch.failures }),
    ...(patch.baseline === undefined ? {} : { baseline: patch.baseline }),
  };
};
const fresh = testRef('adds one', 'expected 1 to be 2');
const known = testRef('known one', 'broken before');
const flaky = testRef('flaky one', 'timed out');

describe('the decision after a check with failing tests', () => {
  const decide = (reasonIds: string[], outcome: CheckOutcomeSet | undefined, check: Partial<NonNullable<ReviewPolicyInput['check']>> = {}, patch: Partial<ChangesetRecord> = { rung: 'C' }) =>
    decideAfterCheck({ changeset: changeset(patch), policy: withReports(check), reasonIds: ids(...reasonIds), outcome, retryLimit: 2 });
  const sentText = (decision: ReturnType<typeof decide>): string => (decision.kind === 'send_back' ? nonceless(decision.message) : `(${decision.kind})`);

  it('sends back the failing tests of a green base with the text that names them', () => {
    const outcome = outcomeOf({ base: 'passed', failures: failureSets({ new: [fresh], flaky: [flaky], known: [known] }), baseline: baselineOf() });
    const decision = decide(['check.failed'], outcome);
    expect(sentText(decision), 'the text of the failed check with its sets').toBe(nonceless(checkFailedText(outcome)));
    expect(sentText(decision), 'it names the new failure').toContain('"suite" "adds one"');
  });

  describe('on a red base', () => {
    const redOutcome = (failures: FailureSets | undefined, checkpoint: Partial<CheckRecord> = {}, base: CheckRecord['outcome'] = 'failed') => outcomeOf({ base, ...(failures === undefined ? {} : { failures }), baseline: baselineOf({ state: 'red', known: [known.key] }), checkpoint });

    it('sends back only the failures that the base does not have, and counts the known ones', () => {
      const decision = decide(['check.failed'], redOutcome(failureSets({ baselineState: 'red', new: [fresh], known: [known] })));
      expect(decision.kind, 'a new failure on a red base is sent back').toBe('send_back');
      const text = sentText(decision);
      expect(text, 'the new failure').toContain('"adds one"');
      expect(text.includes('known one') || text.includes('broken before'), 'a known failure is not listed').toBe(false);
      expect(text, 'the known ones are counted').toContain('Already failing on the base, not caused by this change: 1 (not listed).');
    });

    it.each([
      ['a policy that never sends back on a red base', redOutcome(failureSets({ baselineState: 'red', new: [fresh] })), { redBaseSendBack: 'never' as const }],
      ['no new failure', redOutcome(failureSets({ baselineState: 'red', known: [known] })), {}],
      ['no failure sets', redOutcome(undefined), {}],
      ['a report with no failure for a failed status', redOutcome(failureSets({ baselineState: 'red' })), {}],
      ['a checkpoint report that is partial', redOutcome(failureSets({ baselineState: 'red', new: [fresh] }), { tests: testSummary(10, 1, { status: 'partial' }) }), {}],
      ['a comparison with an unreadable baseline', redOutcome(failureSets({ baselineState: 'unparsed', new: [fresh] })), {}],
      ['a comparison with no baseline', redOutcome(failureSets({ against: 'none', baselineState: null, new: [fresh] })), {}],
      ['a base run that timed out, which is red as well, with no new failure', redOutcome(failureSets({ baselineState: 'red', known: [known] }), {}, 'timed_out'), {}],
      ['a base run that timed out and a policy that never sends back on a red base', redOutcome(failureSets({ baselineState: 'red', new: [fresh] }), {}, 'timed_out'), { redBaseSendBack: 'never' as const }],
    ])('holds the changeset for %s, even when a stored reason says the check failed', (_name, outcome, check) => {
      expect(decide(['check.failed'], outcome, check).kind, 'the hold on a red base').toBe('review');
    });

    it('holds a changeset whose reason is that the base is red, or that its failures are the known ones', () => {
      const outcome = redOutcome(failureSets({ baselineState: 'red', new: [fresh] }));
      expect(decide(['check.base_red'], outcome).kind, 'check.base_red').toBe('review');
      expect(decide(['check.known_failures'], outcome, { baselineLowers: true }, { rung: 'B' }).kind, 'check.known_failures').toBe('review');
    });
  });

  describe('for a check that ran no tests', () => {
    const quiet = outcomeOf({ checkpoint: { outcome: 'passed', exitCode: 0, tests: testSummary(0) }, base: 'passed', baseline: baselineOf({ executed: 120 }) });

    it('sends back the app text of check.no_tests while attempts remain', () => {
      const decision = decide(['check.no_tests'], quiet);
      expect(decision, 'the text of the rule, with both counts').toEqual({ kind: 'send_back', message: 'The project check passed but ran 0 tests; on the base commit it ran 120 tests. Check that the tests are still found.' });
      expect(decision.kind === 'send_back' ? decision.message : '', 'the text is the one of the helper').toBe(noTestsText(quiet));
      expect(decide(['check.no_tests'], quiet, {}, { rung: 'C', attempt: 2 }).kind, 'attempts used up').toBe('review');
    });

    it('holds the changeset when the outcome lacks the counts the text needs', () => {
      expect(decide(['check.no_tests'], undefined).kind, 'no outcome').toBe('review');
      expect(decide(['check.no_tests'], { checkpoint: quiet.checkpoint }).kind, 'no baseline').toBe('review');
    });

    it('sends back the app text of check.report_missing with the globs of the policy, and holds a policy with no report', () => {
      const unread = outcomeOf({ checkpoint: { outcome: 'passed', exitCode: 0, tests: unreadSummary('missing') }, base: 'passed', baseline: baselineOf() });
      const decision = decide(['check.report_missing'], unread);
      expect(decision, 'the text of the rule').toEqual({ kind: 'send_back', message: 'The project check passed but wrote no readable test report matching ["reports/*.xml"]; on the base commit it did.' });
      expect(decision.kind === 'send_back' ? decision.message : '', 'the text is the one of the helper').toBe(reportMissingText(unread, withReports()));
      expect(decide(['check.report_missing'], unread, {}, { rung: 'C', attempt: 2 }).kind, 'attempts used up').toBe('review');
      expect(decideAfterCheck({ changeset: changeset({ rung: 'C' }), policy: reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } }), reasonIds: ids('check.report_missing'), outcome: unread, retryLimit: 2 }).kind, 'a policy that reads no report').toBe('review');
    });
  });

  it('never sends back the reasons that are for a person', () => {
    const outcome = outcomeOf({ base: 'passed', failures: failureSets({ new: [fresh] }), baseline: baselineOf() });
    for (const reason of ['check.base_no_tests', 'check.flaky_pass', 'check.base_fix', 'check.timed_out', 'check.not_run', 'check.none', 'check.base_red', 'check.known_failures']) {
      expect(decide([reason], outcome, {}, { rung: 'C' }).kind, `${reason} goes to review`).toBe('review');
    }
  });

  it('accepts at rung A after a passed check and sends nothing back for a check that passed', () => {
    const passedRun = outcomeOf({ checkpoint: { outcome: 'passed', exitCode: 0, tests: testSummary(10) }, base: 'passed', baseline: baselineOf() });
    expect(decide([], passedRun, {}, { rung: 'A' }), 'rung A and a pass').toEqual({ kind: 'accept' });
    expect(decide(['check.base_no_tests'], passedRun, {}, { rung: 'B' }).kind, 'a base without tests keeps the run for review').toBe('review');
  });
});

describe('the repeat of a checkpoint run for flaky failures', () => {
  const policy = withReports();
  const rerun = (outcome: CheckOutcomeSet): boolean => rerunForFlakyFailures({ changeset: changeset({ rung: 'C' }), outcome, policy });
  const sets = (patch: Partial<FailureSets>): CheckOutcomeSet => outcomeOf({ base: 'passed', failures: failureSets({ baselineState: 'flaky', ...patch }), baseline: baselineOf({ state: 'flaky', flaky: [flaky.key] }) });

  it('repeats a failed run whose parsed report lists failures that are all flaky on the base', () => {
    expect(rerun(sets({ flaky: [flaky] })), 'one flaky failure').toBe(true);
    expect(rerun(sets({ flaky: [flaky, testRef('flaky two')], fixed: [known] })), 'several flaky failures and a fixed test').toBe(true);
  });

  it.each([
    ['a new failure beside the flaky one', sets({ flaky: [flaky], new: [fresh] })],
    ['a known failure beside the flaky one', sets({ flaky: [flaky], known: [known] })],
    ['a report that lists no failure for a failed status', sets({})],
    ['a comparison against no baseline', sets({ against: 'none', baselineState: null, flaky: [flaky] })],
    ['an unreadable baseline', sets({ baselineState: 'unparsed', flaky: [flaky] })],
    ['a checkpoint report that is partial', outcomeOf({ base: 'passed', failures: failureSets({ flaky: [flaky] }), baseline: baselineOf(), checkpoint: { tests: testSummary(10, 1, { status: 'partial' }) } })],
    ['a refused checkpoint report', outcomeOf({ base: 'passed', failures: failureSets({ flaky: [flaky] }), baseline: baselineOf(), checkpoint: { tests: unreadSummary('refused') } })],
    ['a run with no failure sets', outcomeOf({ base: 'passed', baseline: baselineOf() })],
    ['a run that passed', outcomeOf({ base: 'passed', failures: failureSets({ flaky: [flaky] }), baseline: baselineOf(), checkpoint: { outcome: 'passed', exitCode: 0 } })],
    ['a run that timed out', outcomeOf({ base: 'passed', failures: failureSets({ flaky: [flaky] }), baseline: baselineOf(), checkpoint: { outcome: 'timed_out', exitCode: null } })],
    ['a run that is itself a repeat', outcomeOf({ base: 'passed', failures: failureSets({ flaky: [flaky] }), baseline: baselineOf(), checkpoint: { rerunOf: 'chk_first' } })],
  ])('does not repeat for %s', (_name, outcome) => {
    expect(rerun(outcome), 'no rerun').toBe(false);
  });
});

describe('the decisions through the manager, with the rules of the app', () => {
  let store: InMemoryChangesetStore;
  let checks: FakeCheckExecutor;
  let sendBack: FakeSendBackChannel;
  let agents: InMemoryAgentRuntime;
  let reviewer: InMemoryReviewerRuntime;
  let manager: InMemoryReviewManager;

  const policies = {
    reports: policySnapshot(withReports(), 'decision-reports'),
    never: policySnapshot(withReports({ redBaseSendBack: 'never' }), 'decision-never'),
    lowers: policySnapshot(withReports({ baselineLowers: true }), 'decision-lowers'),
    noRetry: policySnapshot(reviewPolicySchema.parse({ version: 1, retryLimit: 0, check: { command: ['pnpm', 'test'], reports: { junit: ['reports/*.xml'] } } }), 'decision-no-retry'),
  };

  beforeEach(() => {
    store = new InMemoryChangesetStore();
    for (const policy of Object.values(policies)) store.putPolicy(policy);
    const facts = new InMemorySwarmFacts();
    facts.addFolder('folder-user');
    facts.addSwarm('sw1', { folderId: 'folder-user', callerSessionId: 'session-starter' });
    facts.addAgent('sw1', { name: 'worker', sessionId: 'session-worker' });
    checks = new FakeCheckExecutor();
    sendBack = new FakeSendBackChannel();
    agents = new InMemoryAgentRuntime();
    reviewer = new InMemoryReviewerRuntime({ runtime: agents, script: () => '/text nothing', onReportCall: async () => undefined });
    manager = new InMemoryReviewManager({ store, facts, rules: new DefaultRiskRules(), checks, reviewer, budget: new FakeReviewBudget(10), sendBack, merger: new FakeMerger() });
  });
  afterEach(async () => {
    await manager.shutdown();
    await reviewer.dispose();
    await agents.dispose();
  });

  /** The check outcome is set for the changeset id first and the capture submitted after it, so that the pipeline finds it. */
  const capturing = (seed: string, policy: keyof typeof policies = 'reports') => captureFixture({ seed, swarmId: 'sw1', policyHash: policies[policy].hash, sessionId: 'session-worker' });
  const settle = async (changesetId: string): Promise<ChangesetRecord> => {
    const deadline = Date.now() + 3_000;
    for (;;) {
      const found = store.get(changesetId)!;
      if (found.state !== 'captured' && found.state !== 'checking' && found.state !== 'assessed') return found;
      if (Date.now() > deadline) throw new Error(`timed out in ${found.state}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const reasonIds = (changesetId: string): string[] => store.reasons(changesetId).map((reason) => reason.id);
  /** The rung of the assessment: the reviewer that follows adds reasons of its own. */
  const assessedRung = (changesetId: string): string | undefined => store.decisions(changesetId).find((decision) => decision.action === 'assess')?.toRung;
  const failure = (ref: typeof fresh) => ({ key: ref.key, suite: ref.suite, name: ref.name, status: 'failed' as const, message: ref.message });

  interface Plan {
    readonly checkpoint: CheckRecord['outcome'];
    readonly base: CheckRecord['outcome'];
    readonly rerun?: CheckRecord['outcome'];
    readonly summary: ReturnType<typeof testSummary>;
    readonly failures?: readonly ReturnType<typeof failure>[];
    readonly sets?: FailureSets;
    readonly rerunSets?: FailureSets;
    readonly baseline?: ReturnType<typeof baselineOf>;
  }
  const play = async (seed: string, policy: keyof typeof policies, plan: Plan) => {
    const capture = capturing(seed, policy);
    checks.set(capture.id, plan.checkpoint, plan.base);
    if (plan.rerun !== undefined) checks.setRerun(capture.id, plan.rerun);
    checks.setTests(capture.id, plan.summary, plan.failures ?? [], { ...(plan.sets === undefined ? {} : { sets: plan.sets }), ...(plan.rerunSets === undefined ? {} : { rerunSets: plan.rerunSets }), ...(plan.baseline === undefined ? {} : { baseline: plan.baseline }) });
    await manager.submit(capture);
    return { id: capture.id, settled: await settle(capture.id), reasons: () => reasonIds(capture.id), assessed: () => assessedRung(capture.id) };
  };
  const redBase = baselineOf({ state: 'red', known: [known.key] });

  it('sends back the failing tests of a green base, and the agent hears the names inside blocks of data', async () => {
    const { settled } = await play('green-new', 'reports', { checkpoint: 'failed', base: 'passed', summary: testSummary(10, 1), failures: [failure(fresh)], sets: failureSets({ new: [fresh] }), baseline: baselineOf() });
    expect(settled.state, 'sent back').toBe('sent_back');
    expect(sendBack.sent[0]?.message, 'the names of the new failure are data').toMatch(/New failures, which the base commit does not have: 1\.[^]*<untrusted-data-[0-9a-f]+ source="swarm-agent" name="new failures">\n- "suite" "adds one"\n {2}"expected 1 to be 2"\n<\/untrusted-data-/);
  });

  it('sends back the new failures of a red base and holds the changeset whose failures are all known', async () => {
    const sentBack = await play('red-new', 'reports', { checkpoint: 'failed', base: 'failed', summary: testSummary(10, 2), failures: [failure(fresh), failure(known)], sets: failureSets({ baselineState: 'red', new: [fresh], known: [known] }), baseline: redBase });
    expect(sentBack.settled.state, 'a new failure is sent back').toBe('sent_back');
    expect(sentBack.reasons(), 'as check.failed').toContain('check.failed');
    const held = await play('red-known', 'reports', { checkpoint: 'failed', base: 'failed', summary: testSummary(10, 1), failures: [failure(known)], sets: failureSets({ baselineState: 'red', known: [known] }), baseline: redBase });
    expect(held.reasons(), 'the base is red and the failure is not new').toContain('check.base_red');
    expect([held.assessed(), sendBack.sent.length], 'rung C, and only the first changeset is sent back').toEqual(['C', 1]);
  });

  it('holds a new failure on a red base when the policy never sends back there', async () => {
    const { reasons } = await play('red-never', 'never', { checkpoint: 'failed', base: 'failed', summary: testSummary(10, 1), failures: [failure(fresh)], sets: failureSets({ baselineState: 'red', new: [fresh] }), baseline: baselineOf({ state: 'red' }) });
    expect([reasons().includes('check.base_red'), reasons().includes('check.failed'), sendBack.sent.length], 'held for a person').toEqual([true, false, 0]);
  });

  it('lowers a red base whose failures are all known to rung B only when the policy opts in, and then waits for a person', async () => {
    const plan: Plan = { checkpoint: 'failed', base: 'failed', summary: testSummary(10, 1), failures: [failure(known)], sets: failureSets({ baselineState: 'red', known: [known] }), baseline: redBase };
    const off = await play('lower-off', 'reports', plan);
    expect([off.assessed(), off.reasons().includes('check.known_failures')], 'off by default: rung C').toEqual(['C', false]);
    const on = await play('lower-on', 'lowers', plan);
    expect([on.assessed(), on.reasons().includes('check.known_failures'), on.reasons().includes('check.base_red'), on.settled.state === 'accepted'], 'on: rung B, no accept').toEqual(['B', true, false, false]);
    expect(sendBack.sent, 'neither is sent back').toEqual([]);
  });

  it('repeats the check once for failures that are all flaky, and a pass of the repeat is reviewed at rung B, not accepted', async () => {
    const flakyBase = baselineOf({ state: 'flaky', flaky: [flaky.key] });
    const { settled, reasons, assessed } = await play('flaky-pass', 'reports', { checkpoint: 'failed', base: 'passed', rerun: 'passed', summary: testSummary(10, 1), failures: [failure(flaky)], sets: failureSets({ baselineState: 'flaky', flaky: [flaky] }), rerunSets: failureSets({ baselineState: 'flaky' }), baseline: flakyBase });
    expect(checks.requests.length, 'the check ran twice').toBe(2);
    expect(reasons(), 'a pass that needed a repeat').toContain('check.flaky_pass');
    expect(reasons(), 'and no failure').not.toContain('check.failed');
    expect([assessed(), settled.state === 'accepted', sendBack.sent.length], 'rung B for a person, nothing sent back').toEqual(['B', false, 0]);
  });

  it('sends back the flaky failures when the repeat fails too', async () => {
    const sets = failureSets({ baselineState: 'flaky', flaky: [flaky] });
    const { settled } = await play('flaky-fail', 'reports', { checkpoint: 'failed', base: 'passed', rerun: 'failed', summary: testSummary(10, 1), failures: [failure(flaky)], sets, baseline: baselineOf({ state: 'flaky', flaky: [flaky.key] }) });
    expect(settled.state, 'sent back after the repeat').toBe('sent_back');
    expect(checks.requests.length, 'one repeat').toBe(2);
    expect(sendBack.sent[0]?.message, 'the flaky failure is stated as flaky').toContain('Flaky on the base, failed here too: 1.');
  });

  it('does not repeat the check for a report that names no failure, whatever the status says', async () => {
    await play('forged-empty', 'reports', { checkpoint: 'failed', base: 'passed', summary: testSummary(10, 0), sets: failureSets({ baselineState: 'flaky' }), baseline: baselineOf({ state: 'flaky', flaky: [flaky.key] }) });
    expect(checks.requests.length, 'one run').toBe(1);
  });

  it('sends back a passed check that ran no tests while the base ran some, and holds it when no send-back is left', async () => {
    const plan: Plan = { checkpoint: 'passed', base: 'passed', summary: testSummary(0), sets: failureSets(), baseline: baselineOf({ executed: 120 }) };
    const first = await play('quiet-send', 'reports', plan);
    expect(first.reasons(), 'the zero-test reason').toContain('check.no_tests');
    expect([first.settled.state, sendBack.sent[0]?.message], 'sent back with the text of the rule').toEqual(['sent_back', 'The project check passed but ran 0 tests; on the base commit it ran 120 tests. Check that the tests are still found.']);
    const second = await play('quiet-hold', 'noRetry', plan);
    expect([second.settled.state === 'sent_back', second.reasons().includes('retry.limit'), sendBack.sent.length], 'a retry limit of zero holds it for a person').toEqual([false, true, 1]);
  });

  it('sends back a passed check whose report is not readable while the base wrote one', async () => {
    const { settled } = await play('report-missing', 'reports', { checkpoint: 'passed', base: 'passed', summary: unreadSummary('missing'), baseline: baselineOf() });
    expect(settled.state, 'sent back').toBe('sent_back');
    expect(sendBack.sent[0]?.message, 'the globs of the policy').toBe('The project check passed but wrote no readable test report matching ["reports/*.xml"]; on the base commit it did.');
  });
});
