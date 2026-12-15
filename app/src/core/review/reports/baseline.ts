import type { BaseJobRecord } from '../base/types';
import { REPORT_LIMITS, type Baseline, type ParsedRun } from './types';

const failingKeys = (run: ParsedRun): string[] => run.cases.filter((test) => test.status === 'failed' || test.status === 'error').map((test) => test.key);

/**
 * The baseline of a base job from the parsed runs of its checks (0045 section 3.7). `known` holds the tests that failed in
 * every run of the job and `flaky` the tests that failed in some run and did not fail in another, one that did not run
 * at all among them. `executed` is the count of the first run. The state is `unparsed` when the job has no run or a
 * run without a fully parsed report, then `no_tests` when the first run executed fewer than `minTests`, else `red`
 * (known failures), `flaky` or `clean`. The lists keep the order of the first failure and stop at `storedFailures`.
 */
export function computeBaseline(job: BaseJobRecord, runs: readonly ParsedRun[], minTests: number): Baseline {
  const first = runs[0];
  const executed = first?.executed ?? 0;
  const base = { commitId: job.commitId, policyHash: job.policyHash, jobId: job.id, executed };
  if (first === undefined || runs.some((run) => run.status !== 'parsed')) return { ...base, state: 'unparsed', known: [], flaky: [] };
  const failures = runs.map((run) => failingKeys(run));
  const sets = failures.map((keys) => new Set(keys));
  const inEvery = (key: string): boolean => sets.every((set) => set.has(key));
  const seen = [...new Set(failures.flat())];
  const known = seen.filter(inEvery);
  const flaky = seen.filter((key) => !inEvery(key));
  const state = executed < minTests ? 'no_tests' : known.length > 0 ? 'red' : flaky.length > 0 ? 'flaky' : 'clean';
  return { ...base, state, known: known.slice(0, REPORT_LIMITS.storedFailures), flaky: flaky.slice(0, REPORT_LIMITS.storedFailures) };
}
