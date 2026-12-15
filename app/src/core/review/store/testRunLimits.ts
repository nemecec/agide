import { REPORT_LIMITS, type Baseline } from '../reports/types';
import { ReviewError } from '../types';

/** A test run keeps at most `storedFailures` failing tests; both stores refuse a longer list. */
export function refuseTooManyFailures(failures: readonly unknown[]): void {
  if (failures.length > REPORT_LIMITS.storedFailures) throw new ReviewError('refused', 'a test run stores at most the limit of failing tests');
}

/** A baseline lists at most `storedFailures` test keys in each of its sets, and a test key is 64 characters. */
export function refuseBaselineOutsideLimits(baseline: Baseline): void {
  for (const keys of [baseline.known, baseline.flaky])
    if (keys.length > REPORT_LIMITS.storedFailures || keys.some((key) => key.length !== 64)) throw new ReviewError('refused', 'a baseline lists at most the limit of test keys, each of 64 characters');
}
