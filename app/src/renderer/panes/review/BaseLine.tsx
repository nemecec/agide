import type { BaseStatusResult, BaseVerdictResult } from '../../../core/review/base/types';
import { run } from './reviewApi';
import { baseLineText, pairOf } from './testResultsModel';
import { useReviewQuery } from './useReviewQuery';

/**
 * The base line of the card (0045 section 4.6): the state of the check on the base commit and policy of the changeset, from `review_base_status`
 * for the job and `review_base_verdict` for the flaky and failing counts of the baseline. It reloads on `review.base_changed`. A line that cannot
 * be read, or a pair no job has ended or started for, shows nothing.
 */
export function BaseLine({ swarmId, repository, commitId, policyHash }: { readonly swarmId: string; readonly repository: string; readonly commitId: string; readonly policyHash: string }) {
  const status = useReviewQuery(`base-status/${swarmId}`, () => run<BaseStatusResult>('review_base_status', { swarmId }));
  const verdicts = useReviewQuery(`base-verdict/${repository}/${commitId}`, () => run<BaseVerdictResult>('review_base_verdict', { repository, base: commitId }));
  if (status.status !== 'ready') return null;
  const entry = pairOf(status.value?.pairs, commitId, policyHash);
  if (entry === undefined) return null;
  const verdict = verdicts.status === 'ready' && Array.isArray(verdicts.value) ? verdicts.value.find((candidate) => candidate.policyHash === policyHash) : undefined;
  const text = baseLineText({ entry, notRunReason: verdict?.check?.notRunReason ?? null, flaky: verdict?.baseline?.flaky.length ?? null, failing: verdict?.baseline?.known.length ?? null });
  if (text === undefined) return null;
  return (
    <p className="review-muted" data-testid="review-base-line" data-state={entry.state}>
      {text}
    </p>
  );
}
