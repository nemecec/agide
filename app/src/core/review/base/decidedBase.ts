import type { BaseVerdict } from './types';

/**
 * What the durable base checks add to `BaseChecks.verdict`: the verdict of the newest job of a pair that ended `green`
 * or `red`, also while a job of the pair is open or the newest job did not run. The state is `unknown` when no job of
 * the pair ended with a result.
 */
export interface DecidedBase {
  decided(commitId: string, policyHash: string): BaseVerdict;
}
