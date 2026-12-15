import type { ReviewPolicy } from '../policy/schema';
import type { FailureCountsEvidence, FailureSets } from '../reports/types';
import { maxRung } from '../rungs';
import type { Reason } from '../schemas';
import type { CheckOutcomeSet } from '../types';
import type { RuleContext } from './context';

/**
 * The reasons that come from the test reports of a check run and from the baseline of its base commit (0045 sections 3.3,
 * 3.8 and 3.9), and the reason of a fix swarm. Pure over the check outcome: a report is written by the code under test, so it
 * decides which reason a failed or passed status gets and never turns a failed status into a pass.
 */

type Check = NonNullable<ReviewPolicy['check']>;

/** The reasons whose text the manager sends back to the agent while attempts remain. */
export const SENT_BACK_CHECK_REASONS: ReadonlySet<string> = new Set(['check.failed', 'check.no_tests', 'check.report_missing']);

/** The policy reads a report: a `junit` glob or `libtest`. An entry with neither counts as none, and only a read source gives a count. */
export function hasReportSource(check: Check): boolean {
  return check.reports !== undefined && (check.reports.junit.length > 0 || check.reports.libtest);
}

/** The fewest executed tests that a run needs: 1 when a report source is set and the policy names no other number. */
export const minTestsOf = (check: Check): number => check.minTests ?? 1;

/** What the base commit ran; undefined when the pair has no baseline or its reports were not readable. */
export function baseExecuted(outcome: CheckOutcomeSet): number | undefined {
  const { baseline } = outcome;
  return baseline === undefined || baseline.state === 'unparsed' ? undefined : baseline.executed;
}

/** The base run failed or timed out: the project check does not pass on the commit the change started from. */
export const isRedBase = (outcome: CheckOutcomeSet | undefined): boolean => outcome?.base?.outcome === 'failed' || outcome?.base?.outcome === 'timed_out';

/** The failing sets of the checkpoint against the baseline, when both reports were read (section 3.7). */
export function comparedToBase(outcome: CheckOutcomeSet | undefined): FailureSets | undefined {
  const sets = outcome?.failures;
  if (sets === undefined || sets.against !== 'baseline' || sets.baselineState === 'unparsed') return undefined;
  return outcome?.checkpoint.tests?.status === 'parsed' ? sets : undefined;
}

/** On a red base: the checkpoint fails tests that the base neither fails nor finds flaky, and the policy sends them back (section 3.3). */
export const sendsBackOnRedBase = (policy: ReviewPolicy, outcome: CheckOutcomeSet | undefined): boolean =>
  policy.check?.redBaseSendBack === 'new_failures' && (comparedToBase(outcome)?.new.length ?? 0) > 0;

/**
 * On a red base: with the opt-in, a failed checkpoint whose failures the base already has, all of them and at least one,
 * with no test missing and no set cut (section 3.9).
 */
export function lowersToKnownFailures(policy: ReviewPolicy, outcome: CheckOutcomeSet | undefined): boolean {
  const sets = comparedToBase(outcome);
  if (policy.check?.baselineLowers !== true || policy.check.redBaseSendBack === 'never' || sets === undefined) return false;
  return sets.known.length > 0 && sets.new.length === 0 && sets.flaky.length === 0 && sets.missing === 0 && !sets.truncated;
}

/** The counts that the evidence of a reason holds; test names and messages never enter evidence. Only a comparison with a baseline has them. */
export function failureCounts(outcome: CheckOutcomeSet | undefined): Partial<FailureCountsEvidence> {
  const sets = outcome?.failures;
  return sets === undefined || sets.against !== 'baseline' ? {} : { newFailures: sets.new.length, knownFailures: sets.known.length, flakyFailures: sets.flaky.length };
}

/** A reason that no policy entry lowers below B: a person reviews the change. */
const flooredAtB = (reason: Reason): Reason => ({ ...reason, minRung: maxRung(reason.minRung, 'B') });

/** `check.known_failures`, which no policy entry lowers below B. */
export function knownFailuresReason(ctx: RuleContext): Reason {
  const { input, make } = ctx;
  const outcome = input.check;
  return flooredAtB(make('check.known_failures', { evidence: { ...(outcome === undefined ? {} : { checkpointCheck: outcome.checkpoint.id }), ...(outcome?.base === undefined ? {} : { baseCheck: outcome.base.id }), ...failureCounts(outcome) } }));
}

/** The zero-test rule (section 3.8): only where a count exists, and only against a base whose reports were read. */
export function testCountReasons(ctx: RuleContext): Reason[] {
  const { policy, input, make } = ctx;
  const outcome = input.check;
  const check = policy.check;
  if (outcome === undefined || check === undefined || !hasReportSource(check)) return [];
  const baseRan = baseExecuted(outcome);
  if (baseRan === undefined) return [];
  const minTests = minTestsOf(check);
  if (baseRan < minTests) return [make('check.base_no_tests', { evidence: { ...(outcome.base === undefined ? {} : { baseCheck: outcome.base.id }), baseExecuted: baseRan, minTests } })];
  const { checkpoint } = outcome;
  const tests = checkpoint.tests;
  if (checkpoint.outcome !== 'passed' || tests == null) return [];
  if (tests.status === 'parsed' && tests.executed < minTests) return [make('check.no_tests', { evidence: { checkId: checkpoint.id, executed: tests.executed, baseExecuted: baseRan, minTests } })];
  if (tests.status === 'missing' || tests.status === 'refused') return [make('check.report_missing', { evidence: { checkId: checkpoint.id, reportStatus: tests.status, baseExecuted: baseRan, minTests } })];
  return [];
}

/** The checkpoint passed only on the one rerun that the failures of the first run earned: a person reviews it, and no policy entry accepts it at rung A. */
export function rerunPassReasons(ctx: RuleContext): Reason[] {
  const checkpoint = ctx.input.check?.checkpoint;
  if (checkpoint?.outcome !== 'passed' || checkpoint.rerunOf == null) return [];
  return [flooredAtB(ctx.make('check.flaky_pass', { evidence: { checkId: checkpoint.id, rerunOf: checkpoint.rerunOf } }))];
}

/** Every changeset of a swarm that fixes a red base is for a person: the easiest fix of a red base is a weaker test. */
export function purposeReasons(ctx: RuleContext): Reason[] {
  const purpose = ctx.input.swarmPurpose;
  return purpose?.kind === 'base_fix' ? [ctx.make('check.base_fix', { evidence: { commitId: purpose.commitId, policyHash: purpose.policyHash } })] : [];
}
