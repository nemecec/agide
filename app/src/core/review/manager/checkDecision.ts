import type { ReviewPolicy } from '../policy/schema';
import { isRedBase, sendsBackOnRedBase } from '../rules/checkTestRules';
import type { ChangesetRecord } from '../schemas';
import type { CheckOutcomeSet } from '../types';
import { checkFailedText, noTestsText, reportMissingText } from './sendBackText';

/**
 * What the manager does after the rules ran on a changeset whose check ran (0045 section 3.3). `review` is the
 * hold: the changeset is not sent back and goes on to the reviewer and the person, as a changeset with a red base does.
 */
export type CheckDecision = { readonly kind: 'accept' } | { readonly kind: 'send_back'; readonly message: string } | { readonly kind: 'review' };

export interface CheckDecisionInput {
  readonly changeset: ChangesetRecord;
  /** The ids of every reason stored for the changeset. */
  readonly reasonIds: ReadonlySet<string>;
  readonly outcome: CheckOutcomeSet | undefined;
  /** The effective policy of the changeset: the retry limit, and the report globs that the send-back of `check.report_missing` names. */
  readonly policy: ReviewPolicy;
  readonly retryLimit: number;
}

export interface CheckRerunInput {
  readonly changeset: ChangesetRecord;
  readonly outcome: CheckOutcomeSet;
  readonly policy: ReviewPolicy;
}

/**
 * The decisions of the check: `rerun` is asked once after the checkpoint run and before the rules, and answers true when
 * the checkpoint run should repeat (section 3.3); `decide` is asked after the rules. The manager never repeats a check twice
 * for one changeset.
 */
export interface CheckDecisionSeam {
  rerun(input: CheckRerunInput): boolean;
  decide(input: CheckDecisionInput): CheckDecision;
}

/**
 * The checkpoint run repeats once when its report is parsed, lists at least one failure and every failure is flaky on the
 * base. A report that lists no failure for a failed status explains nothing and gets no rerun, and neither does a run that is
 * itself a rerun.
 */
export function rerunForFlakyFailures({ outcome }: CheckRerunInput): boolean {
  const { checkpoint, failures } = outcome;
  if (checkpoint.outcome !== 'failed' || checkpoint.rerunOf != null || checkpoint.tests?.status !== 'parsed') return false;
  if (failures === undefined || failures.against !== 'baseline' || failures.baselineState === 'unparsed') return false;
  return failures.flaky.length > 0 && failures.new.length === 0 && failures.known.length === 0;
}

/**
 * The message for the reasons that the app sends back, or undefined when the changeset is held for a person: a failure on a
 * red base is sent back only when the policy sends back new failures and the run has some, so that the report of the code
 * under test cannot make the app tell an agent about failures the base has.
 */
function sendBackMessage({ reasonIds, outcome, policy }: CheckDecisionInput): string | undefined {
  if (reasonIds.has('check.failed')) return isRedBase(outcome) && !sendsBackOnRedBase(policy, outcome) ? undefined : checkFailedText(outcome);
  if (reasonIds.has('check.no_tests')) return noTestsText(outcome);
  if (reasonIds.has('check.report_missing')) return reportMissingText(outcome, policy);
  return undefined;
}

/** Accepts at rung A after a passed check, sends back what the app sends back while attempts remain, else goes to review. */
export function decideAfterCheck(input: CheckDecisionInput): CheckDecision {
  if (input.changeset.rung === 'A' && input.outcome?.checkpoint.outcome === 'passed') return { kind: 'accept' };
  if (input.changeset.attempt >= input.retryLimit) return { kind: 'review' };
  const message = sendBackMessage(input);
  return message === undefined ? { kind: 'review' } : { kind: 'send_back', message };
}

export const DEFAULT_CHECK_DECISION: CheckDecisionSeam = { rerun: rerunForFlakyFailures, decide: decideAfterCheck };
