import { describe, expect, it } from 'vitest';
import { sha1Of, sha256Of } from '../fakes/fixtures';
import { computeRung, rungIndex } from '../rungs';
import type { Reason } from '../schemas';
import { isRedBase, lowersToKnownFailures, sendsBackOnRedBase } from './checkTestRules';
import { assess, baselineOf, failureSets, ids, input as assessInput, reasonOf, testRef, testSummary, unreadSummary, withReports, type InputOptions } from './ruleFixtures';

/** The reasons that come from the test reports and the baseline of a check run, and the reason of a fix swarm (0045 sections 3.3, 3.8, 3.9, 4.5). */

type Check = NonNullable<InputOptions['check']>;

const checkRung = (reasons: readonly Reason[]): string =>
  computeRung(reasons.filter((reason) => reason.id.startsWith('check.')).map((reason) => ({ ...reason, changesetId: 'cs_aaaaaaaaaaaaaaaa', createdAt: '2026-12-15T10:00:00.000Z' }))).rung;
const checkIds = (reasons: readonly Reason[]): string[] => ids(reasons).filter((id) => id.startsWith('check.'));

/** A passed checkpoint run against a base that ran `base` tests. */
const passed = (checkpointTests: Check['tests'], baseExecuted: number | null = 10, extra: Partial<Check> = {}): InputOptions => ({
  check: { checkpoint: 'passed', base: 'passed', tests: checkpointTests, ...(baseExecuted === null ? {} : { baseline: baselineOf({ executed: baseExecuted }) }), ...extra },
  policy: withReports(),
});

describe('the zero-test rule', () => {
  it('raises check.no_tests, at rung C, for a passed run that ran fewer tests than the minimum on a base that ran tests', () => {
    const reason = reasonOf(assess(passed(testSummary(0))), 'check.no_tests')!;
    expect([reason.minRung, reason.source, reason.hard], 'rung C from the check, not hard').toEqual(['C', 'check', false]);
    expect(reason.evidence, 'the counts of the run, the base and the minimum, and nothing else').toEqual({ checkId: 'chk_checkpoint', executed: 0, baseExecuted: 10, minTests: 1 });
  });

  it('keeps a passed run with no tests out of rung A, which only a person or a reviewer can lift', () => {
    expect(checkRung(assess(passed(testSummary(0)))), 'a check that ran nothing is no pass').toBe('C');
  });

  it('applies the minimum of the policy and counts a run at the minimum as having tests', () => {
    const at = (minTests: number, executed: number, baseExecuted = 10) => checkIds(assess({ ...passed(testSummary(executed), baseExecuted), policy: withReports({ minTests }) }));
    expect(at(5, 4), 'one below the minimum').toContain('check.no_tests');
    expect(at(5, 5), 'at the minimum').toEqual([]);
    expect(at(1, 1), 'the default minimum of one is met by one test').toEqual([]);
    expect(at(0, 0), 'a minimum of zero turns the rule off').toEqual([]);
    expect(at(5, 4, 4), 'a base below the minimum is the base reason, not a reason of the run').toEqual(['check.base_no_tests']);
    expect(at(5, 5, 5), 'a base at the minimum has tests').toEqual([]);
  });

  it('raises check.base_no_tests, at rung B, when the base ran fewer tests than the minimum, for a passed run and for a failed one, which keeps its own reason', () => {
    const passedRun = assess(passed(testSummary(3), 0));
    expect(checkIds(passedRun), 'only the base reason').toEqual(['check.base_no_tests']);
    const reason = reasonOf(passedRun, 'check.base_no_tests')!;
    expect([reason.minRung, reason.source, reason.hard], 'rung B from the check, not hard').toEqual(['B', 'check', false]);
    expect(reason.evidence, 'the base run and its count').toEqual({ baseCheck: 'chk_base', baseExecuted: 0, minTests: 1 });
    const failedRun = assess({ ...passed(testSummary(3, 1), 0), check: { checkpoint: 'failed', base: 'passed', tests: testSummary(3, 1), baseline: baselineOf({ executed: 0 }) } });
    expect(checkIds(failedRun).sort(), 'a failed status keeps check.failed').toEqual(['check.base_no_tests', 'check.failed']);
    expect(checkRung(passedRun), 'a base without tests keeps the run at B: no accept at A').toBe('B');
  });

  it('says nothing about a run whose checkpoint ran no tests when the base ran none either', () => {
    expect(checkIds(assess(passed(testSummary(0), 0))), 'the base reason only').toEqual(['check.base_no_tests']);
  });

  it('raises check.report_missing, at rung C, for a passed run with no readable report on a base that ran tests', () => {
    for (const status of ['missing', 'refused'] as const) {
      const reasons = assess(passed(unreadSummary(status)));
      expect(checkIds(reasons), `a ${status} report`).toEqual(['check.report_missing']);
      const reason = reasonOf(reasons, 'check.report_missing')!;
      expect([reason.minRung, reason.source, reason.hard], `rung C from the check for a ${status} report`).toEqual(['C', 'check', false]);
      expect(reason.evidence, `the status and counts for a ${status} report, not the refusal text`).toEqual({ checkId: 'chk_checkpoint', reportStatus: status, baseExecuted: 10, minTests: 1 });
    }
  });

  it.each([
    ['a failed run keeps its own reason', { ...passed(unreadSummary('missing')), check: { checkpoint: 'failed' as const, base: 'passed' as const, tests: unreadSummary('missing'), baseline: baselineOf() } }, ['check.failed']],
    ['a timed out run keeps its own reason', { ...passed(unreadSummary('missing')), check: { checkpoint: 'timed_out' as const, base: 'passed' as const, tests: unreadSummary('missing'), baseline: baselineOf() } }, ['check.timed_out']],
    ['a partial report names no test reason', passed(unreadSummary('partial')), []],
    ['a base without a baseline is no comparison', passed(unreadSummary('missing'), null), []],
    ['a base whose reports were not readable is no comparison', passed(unreadSummary('missing'), 10, { baseline: baselineOf({ state: 'unparsed' }) }), []],
    ['an unreadable base and a checkpoint that ran nothing', passed(testSummary(0), 10, { baseline: baselineOf({ state: 'unparsed' }) }), []],
    ['a base that ran no test and a checkpoint with no report is the base reason', passed(unreadSummary('missing'), 0), ['check.base_no_tests']],
    ['a run whose reports were not looked for', passed(null), []],
    ['a run with no counts on the record', passed(undefined), []],
  ] as const)('%s', (_name, options, expected) => {
    expect(checkIds(assess(options as InputOptions)), 'the check reasons').toEqual(expected);
  });

  it('applies only where the policy reads a report: no rule for a check without a source, for an empty entry or for a minimum alone', () => {
    const noSource: (readonly [string, InputOptions['policy']])[] = [
      ['no reports entry', { check: { command: ['pnpm', 'test'] } }],
      ['an entry with no source', { check: { command: ['pnpm', 'test'], reports: {} } }],
      ['an entry with an empty glob list and no libtest', { check: { command: ['pnpm', 'test'], reports: { junit: [] } } }],
      ['a minimum without reports', { check: { command: ['pnpm', 'test'], minTests: 3 } }],
    ];
    for (const [name, policy] of noSource) expect(checkIds(assess({ ...passed(testSummary(0)), policy })), name).toEqual([]);
    const libtest = assess({ ...passed(testSummary(0, 0, { source: 'libtest' })), policy: { check: { command: ['cargo', 'test'], reports: { libtest: true } } } });
    expect(checkIds(libtest), 'libtest alone is a source').toEqual(['check.no_tests']);
  });

  it('follows the rungs of the policy for its reasons', () => {
    const rungs = { 'check.no_tests': 'D', 'check.report_missing': 'B', 'check.base_no_tests': 'C' } as const;
    expect(reasonOf(assess({ ...passed(testSummary(0)), policy: withReports() }), 'check.no_tests')!.minRung, 'the default').toBe('C');
    const policy = { ...withReports(), rungs };
    expect(reasonOf(assess({ ...passed(testSummary(0)), policy }), 'check.no_tests')!.minRung, 'raised').toBe('D');
    expect(reasonOf(assess({ ...passed(unreadSummary('missing')), policy }), 'check.report_missing')!.minRung, 'lowered').toBe('B');
    expect(reasonOf(assess({ ...passed(testSummary(3), 0), policy }), 'check.base_no_tests')!.minRung, 'raised').toBe('C');
  });
});

describe('a red base', () => {
  const outcomeWith = (base: string | undefined) => ({ checkpoint: { outcome: 'failed' }, ...(base === undefined ? {} : { base: { outcome: base } }) }) as unknown as Parameters<typeof isRedBase>[0];

  it('is a base run that failed or timed out, and no other result of the base run', () => {
    expect(
      (['failed', 'timed_out', 'passed', 'not_run', 'running', undefined] as const).map((base) => [base ?? 'no base run', isRedBase(outcomeWith(base))]),
      'a failed or timed out run is red',
    ).toEqual([['failed', true], ['timed_out', true], ['passed', false], ['not_run', false], ['running', false], ['no base run', false]]);
    expect(isRedBase(undefined), 'no outcome, no red base').toBe(false);
  });
});

describe('a failure on a red base', () => {
  const red = (failures: ReturnType<typeof failureSets> | undefined, extra: Partial<Check> = {}, policy: InputOptions['policy'] = withReports()): InputOptions => ({
    check: { checkpoint: 'failed', base: 'failed', tests: testSummary(10, 2), baseline: baselineOf({ state: 'red', known: [testRef('known one').key] }), ...(failures === undefined ? {} : { failures }), ...extra },
    policy,
  });
  const newOne = testRef('new one', 'expected 1 to be 2');
  const knownOne = testRef('known one');
  const flakyOne = testRef('flaky one');

  it('is check.failed, at rung C, when the checkpoint fails a test that the base does not, and holds counts and no names', () => {
    const reasons = assess(red(failureSets({ baselineState: 'red', new: [newOne], known: [knownOne], flaky: [flakyOne] })));
    expect(checkIds(reasons), 'sent back as a failure of the change').toEqual(['check.failed']);
    const reason = reasonOf(reasons, 'check.failed')!;
    expect([reason.minRung, reason.hard], 'rung C').toEqual(['C', false]);
    expect(reason.evidence, 'the counts of each set').toMatchObject({ newFailures: 1, knownFailures: 1, flakyFailures: 1, checkId: 'chk_checkpoint' });
    const text = JSON.stringify(reason.evidence);
    expect([text.includes('new one'), text.includes('expected 1 to be 2'), text.includes(newOne.key)], 'no test name, message or key in the evidence').toEqual([false, false, false]);
  });

  it('is check.base_red, at rung C, when the base fails the same tests or the report names no failure', () => {
    for (const [name, sets] of [
      ['only known failures', failureSets({ baselineState: 'red', known: [knownOne] })],
      ['known and flaky failures', failureSets({ baselineState: 'red', known: [knownOne], flaky: [flakyOne] })],
      ['no failure at all for a failed status', failureSets({ baselineState: 'red' })],
    ] as const) {
      const reasons = assess(red(sets));
      expect(checkIds(reasons), name).toEqual(['check.base_red']);
      expect(reasonOf(reasons, 'check.base_red')!.minRung, `${name}: rung C`).toBe('C');
    }
  });

  it('is check.base_red when the policy never sends back on a red base, whatever the failures are', () => {
    const policy = withReports({ redBaseSendBack: 'never' });
    expect(checkIds(assess(red(failureSets({ baselineState: 'red', new: [newOne] }), {}, policy))), 'new failures are not sent back').toEqual(['check.base_red']);
    expect(checkIds(assess(red(failureSets({ baselineState: 'red', new: [newOne] }), {}, withReports({ redBaseSendBack: 'new_failures' })))), 'the default sends them back').toEqual(['check.failed']);
  });

  it('is check.base_red without a usable comparison: no sets, no baseline, an unreadable baseline or a report that is not parsed', () => {
    const sets = failureSets({ baselineState: 'red', new: [newOne] });
    for (const [name, options] of [
      ['no failure sets', red(undefined)],
      ['sets against no baseline', red(failureSets({ against: 'none', baselineState: null, new: [newOne] }))],
      ['an unparsed baseline', red(failureSets({ baselineState: 'unparsed', new: [newOne] }))],
      ['a checkpoint report that is partial', red(sets, { tests: testSummary(10, 2, { status: 'partial' }) })],
      ['a refused checkpoint report', red(sets, { tests: unreadSummary('refused') })],
      ['a checkpoint whose reports were not looked for', red(sets, { tests: null })],
      ['a checkpoint with no counts on the record', red(sets, { tests: undefined })],
    ] as const) {
      expect(checkIds(assess(options)), name).toEqual(['check.base_red']);
    }
  });

  it('is check.base_red for a checkpoint that did not run, and no reason at all for one that passed', () => {
    expect(checkIds(assess(red(failureSets({ new: [newOne] }), { checkpoint: 'not_run' }))), 'not run on a red base').toEqual(['check.base_red']);
    expect(checkIds(assess(red(undefined, { checkpoint: 'passed', tests: testSummary(10) }))), 'the change made the base green').toEqual([]);
  });

  it('raises retry.limit for a failure that is sent back and not for one that is held', () => {
    const sent = { ...red(failureSets({ baselineState: 'red', new: [newOne] })), attempt: 2 };
    const held = { ...red(failureSets({ baselineState: 'red', known: [knownOne] })), attempt: 2 };
    expect(ids(assess(sent)), 'a new failure on a red base is sent back, so the limit applies').toContain('retry.limit');
    expect(ids(assess(held)), 'a held failure is not sent back').not.toContain('retry.limit');
  });
});

describe('a failure on a green base', () => {
  const options = (sets: ReturnType<typeof failureSets>, extra: Partial<Check> = {}): InputOptions => ({
    check: { checkpoint: 'failed', base: 'passed', tests: testSummary(10, 1), baseline: baselineOf(), failures: sets, ...extra },
    policy: withReports(),
  });

  it('is check.failed whatever the sets say, and holds the counts of a comparison', () => {
    const reasons = assess(options(failureSets({ flaky: [testRef('flaky one')], known: [testRef('known one')] })));
    expect(checkIds(reasons), 'a failed status on a green base is a failure of the change').toEqual(['check.failed']);
    expect(reasonOf(reasons, 'check.failed')!.evidence, 'counts of the sets').toMatchObject({ newFailures: 0, knownFailures: 1, flakyFailures: 1 });
  });

  it('holds no counts for a comparison against no baseline', () => {
    const evidence = reasonOf(assess(options(failureSets({ against: 'none', baselineState: null, new: [testRef('one')] }))), 'check.failed')!.evidence;
    expect(Object.keys(evidence).sort(), 'the failures are not new against anything').toEqual(['checkId', 'command', 'exitCode', 'outputTail']);
  });

  it('never gives check.known_failures, with the opt-in or without it', () => {
    const sets = failureSets({ baselineState: 'red', known: [testRef('known one')] });
    expect(checkIds(assess({ ...options(sets), policy: withReports({ baselineLowers: true }) })), 'the opt-in lowers a red base only').toEqual(['check.failed']);
  });
});

describe('lowering from the baseline', () => {
  const knownOne = testRef('known one');
  const redRun = (patch: Partial<ReturnType<typeof failureSets>>, policy: InputOptions['policy'], extra: Partial<Check> = {}): InputOptions => ({
    check: { checkpoint: 'failed', base: 'failed', tests: testSummary(10, 1), baseline: baselineOf({ state: 'red', known: [knownOne.key] }), failures: failureSets({ baselineState: 'red', known: [knownOne], ...patch }), ...extra },
    policy,
  });
  const off = withReports();
  const on = withReports({ baselineLowers: true });

  it('is off by default: every failure of the checkpoint is known and the reason is check.base_red, at rung C', () => {
    const reasons = assess(redRun({}, off));
    expect(checkIds(reasons), 'no lowering without the opt-in').toEqual(['check.base_red']);
    expect(checkRung(reasons), 'rung C').toBe('C');
    expect(checkIds(assess(redRun({}, withReports({ baselineLowers: false })))), 'false is the same as absent').toEqual(['check.base_red']);
  });

  it('gives check.known_failures at rung B, in place of check.base_red, when every failure is known and the opt-in is on', () => {
    const reasons = assess(redRun({}, on));
    expect(checkIds(reasons), 'the lowered reason replaces check.base_red').toEqual(['check.known_failures']);
    const reason = reasonOf(reasons, 'check.known_failures')!;
    expect([reason.minRung, reason.source, reason.hard], 'rung B from the check, not hard').toEqual(['B', 'check', false]);
    expect(reason.evidence, 'the two runs and the counts').toEqual({ checkpointCheck: 'chk_checkpoint', baseCheck: 'chk_base', newFailures: 0, knownFailures: 1, flakyFailures: 0 });
    expect(checkRung(reasons), 'rung B').toBe('B');
  });

  it('does not lower for anything that is not exactly the known failures of a parsed run', () => {
    const cases: [string, ReturnType<typeof redRun>][] = [
      ['a new failure, which is sent back instead', redRun({ new: [testRef('new one')] }, on)],
      ['a flaky failure', redRun({ flaky: [testRef('flaky one')] }, on)],
      ['a test that ran on the base and not here', redRun({ missing: 2 }, on)],
      ['a cut set', redRun({ truncated: true }, on)],
      ['no known failure, as a report that names none', redRun({ known: [] }, on)],
      ['a policy that never sends back on a red base', redRun({}, withReports({ baselineLowers: true, redBaseSendBack: 'never' }))],
      ['a partial checkpoint report', redRun({}, on, { tests: testSummary(10, 1, { status: 'partial' }) })],
      ['an unparsed baseline', redRun({ baselineState: 'unparsed' }, on)],
      ['no baseline', redRun({ against: 'none', baselineState: null }, on)],
    ];
    for (const [name, options] of cases) {
      const reasons = assess(options);
      expect(checkIds(reasons).includes('check.known_failures'), name).toBe(false);
      expect(rungIndex(checkRung(reasons) as 'A'), `${name}: rung C or higher`).toBeGreaterThanOrEqual(rungIndex('C'));
    }
  });

  it('answers false for a comparison with a new failure in it, whatever the other sets are', () => {
    const compared = (patch: Partial<ReturnType<typeof failureSets>>) => assessInput(redRun(patch, on)).check;
    const policy = assessInput(redRun({}, on)).policy.effective;
    expect(lowersToKnownFailures(policy, compared({})), 'all failures known').toBe(true);
    expect(lowersToKnownFailures(policy, compared({ new: [testRef('new one')] })), 'a new failure beside the known one').toBe(false);
    expect(sendsBackOnRedBase(policy, compared({ new: [testRef('new one')] })), 'and that failure is sent back').toBe(true);
    expect(sendsBackOnRedBase(policy, compared({})), 'no new failure, nothing to send back').toBe(false);
  });

  it('keeps check.known_failures at rung B or higher whatever the policy sets, and follows a policy that raises it', () => {
    const rung = (entry: 'A' | 'B' | 'D') => reasonOf(assess(redRun({}, { ...on, rungs: { 'check.known_failures': entry } })), 'check.known_failures')!.minRung;
    expect([rung('A'), rung('B'), rung('D')], 'never below B').toEqual(['B', 'B', 'D']);
  });

  it('lowers a rung in exactly one case of every combination of sets, options and report status', () => {
    const outcomes: string[] = [];
    for (const baselineLowers of [false, true]) {
      for (const redBaseSendBack of ['new_failures', 'never'] as const) {
        for (const status of ['parsed', 'partial'] as const) {
          for (const fresh of [0, 1]) {
            for (const known of [0, 1]) {
              for (const flaky of [0, 1]) {
                for (const missing of [0, 2]) {
                  for (const truncated of [false, true]) {
                    const sets = failureSets({ baselineState: 'red', new: fresh === 1 ? [testRef('new one')] : [], known: known === 1 ? [knownOne] : [], flaky: flaky === 1 ? [testRef('flaky one')] : [], missing, truncated });
                    const reasons = assess(redRun({ ...sets }, withReports({ baselineLowers, redBaseSendBack }), { tests: testSummary(10, 1, { status }) }));
                    const lowered = checkRung(reasons) === 'B';
                    const expected = baselineLowers && redBaseSendBack === 'new_failures' && status === 'parsed' && fresh === 0 && known === 1 && flaky === 0 && missing === 0 && !truncated;
                    if (lowered !== expected) outcomes.push(`lowers=${baselineLowers} send=${redBaseSendBack} ${status} new=${fresh} known=${known} flaky=${flaky} missing=${missing} cut=${truncated}: rung ${checkRung(reasons)}`);
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(outcomes, 'the cases where the rung differs from the rule of the record').toEqual([]);
  });

  it('keeps the rung of every failed checkpoint on a red base at C with the option off, whatever the sets say', () => {
    for (const known of [0, 1]) {
      for (const fresh of [0, 1]) {
        const sets = failureSets({ baselineState: 'red', known: known === 1 ? [knownOne] : [], new: fresh === 1 ? [testRef('new one')] : [] });
        expect(rungIndex(checkRung(assess(redRun({ ...sets }, off))) as 'A'), `known ${known}, new ${fresh}`).toBeGreaterThanOrEqual(rungIndex('C'));
      }
    }
  });
});

describe('check.flaky_pass', () => {
  it('is raised, at rung B, for a run that passed as the rerun of an earlier run', () => {
    const reasons = assess({ check: { checkpoint: 'passed', base: 'passed', rerunOf: 'chk_first' }, policy: withReports() });
    const reason = reasonOf(reasons, 'check.flaky_pass')!;
    expect([reason.minRung, reason.source, reason.hard], 'rung B from the check, not hard').toEqual(['B', 'check', false]);
    expect(reason.evidence, 'the run and the run it repeated').toEqual({ checkId: 'chk_checkpoint', rerunOf: 'chk_first' });
    expect(checkRung(reasons), 'a pass that needed a rerun is not accepted at A').toBe('B');
  });

  it('stays at rung B or higher whatever the policy sets, and follows a policy that raises it', () => {
    const rung = (entry: 'A' | 'B' | 'C' | 'D' | 'E') => reasonOf(assess({ check: { checkpoint: 'passed', base: 'passed', rerunOf: 'chk_first' }, policy: { ...withReports(), rungs: { 'check.flaky_pass': entry } } }), 'check.flaky_pass')!.minRung;
    expect([rung('A'), rung('B'), rung('C'), rung('D'), rung('E')], 'a floor at B and no cap').toEqual(['B', 'B', 'C', 'D', 'E']);
    expect(
      checkRung(assess({ check: { checkpoint: 'passed', base: 'passed', rerunOf: 'chk_first' }, policy: { ...withReports(), rungs: { 'check.flaky_pass': 'A' } } })),
      'a policy entry of A does not let a pass of a rerun be accepted',
    ).toBe('B');
  });

  it('is not raised for a first run, for a rerun that failed or for a run with no rerun marker', () => {
    expect(checkIds(assess({ check: { checkpoint: 'passed', base: 'passed' } })), 'a first run that passed').toEqual([]);
    expect(checkIds(assess({ check: { checkpoint: 'failed', base: 'passed', rerunOf: 'chk_first' } })), 'a rerun that failed').toEqual(['check.failed']);
  });
});

describe('check.base_fix', () => {
  const purpose = { kind: 'base_fix' as const, commitId: sha1Of('red base'), policyHash: sha256Of('red policy') };

  it('is raised, at rung C, for every changeset of a fix swarm, with the commit and the policy it fixes', () => {
    for (const check of [undefined, { checkpoint: 'passed' as const, base: 'passed' as const }, { checkpoint: 'failed' as const, base: 'passed' as const }]) {
      const reasons = assess({ swarmPurpose: purpose, ...(check === undefined ? {} : { check }) });
      const reason = reasonOf(reasons, 'check.base_fix')!;
      expect([reason.minRung, reason.source, reason.hard], `rung C from the policy for ${JSON.stringify(check)}`).toEqual(['C', 'policy', false]);
      expect(reason.evidence, 'the pair that the swarm fixes').toEqual({ commitId: purpose.commitId, policyHash: purpose.policyHash });
    }
  });

  it('is raised for a policy with no check command as well', () => {
    expect(ids(assess({ swarmPurpose: purpose, policy: { check: undefined } })), 'a fix swarm is for a person').toContain('check.base_fix');
  });

  it('is not raised for a swarm with no purpose', () => {
    expect(ids(assess({ check: { checkpoint: 'passed', base: 'passed' } })), 'a plain swarm').not.toContain('check.base_fix');
  });

  it('follows the rung of the policy', () => {
    expect(reasonOf(assess({ swarmPurpose: purpose, policy: { rungs: { 'check.base_fix': 'D' } } }), 'check.base_fix')!.minRung, 'raised to D').toBe('D');
  });
});

describe('retry.limit for the reasons the app sends back', () => {
  const policy = withReports();
  it.each([
    ['check.no_tests', passed(testSummary(0)), true],
    ['check.report_missing', passed(unreadSummary('missing')), true],
    ['check.base_no_tests', passed(testSummary(3), 0), false],
    ['check.flaky_pass', { check: { checkpoint: 'passed' as const, base: 'passed' as const, rerunOf: 'chk_first' }, policy }, false],
  ] as const)('with %s and the send-backs used up', (id, options, expected) => {
    const reasons = assess({ ...(options as InputOptions), attempt: 2 });
    expect(ids(reasons), `${id} is raised`).toContain(id);
    expect(ids(reasons).includes('retry.limit'), `retry.limit is ${expected ? 'raised' : 'not raised'}`).toBe(expected);
    expect(ids(assess({ ...(options as InputOptions), attempt: 1 })).includes('retry.limit'), 'a send-back is left').toBe(false);
  });
});
