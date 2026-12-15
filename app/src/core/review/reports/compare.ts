import { REPORT_LIMITS, type CompareToBaseline, type FailureSets, type TestCase, type TestRef } from './types';

const refOf = (test: TestCase): TestRef => ({ key: test.key, suite: test.suite, name: test.name, message: test.message });
const cap = <T>(items: readonly T[]): readonly T[] => items.slice(0, REPORT_LIMITS.storedFailures);

/**
 * The failing sets of a checkpoint run against the baseline of its pair (0045 section 3.7). With a parsed checkpoint
 * report and a baseline that is not `unparsed`: `new` fails here and is neither known nor flaky on the base, `known`
 * and `flaky` fail here and are in that list of the baseline, `fixed` are known failures of the base that passed
 * here, and `missing` is how many more tests ran on the base than here. Without both, the comparison is `none` and
 * every failure of the run is in `new`, so the card and the send-back list them all. A set stops at `storedFailures`
 * and `truncated` says so.
 */
export const compareToBaseline: CompareToBaseline = (checkpoint, baseline, baseFailures) => {
  const failing = checkpoint.cases.filter((test) => test.status === 'failed' || test.status === 'error').map(refOf);
  if (baseline === undefined || baseline.state === 'unparsed' || checkpoint.status !== 'parsed') {
    return { against: 'none', baselineState: baseline?.state ?? null, new: cap(failing), known: [], flaky: [], fixed: [], missing: 0, truncated: failing.length > REPORT_LIMITS.storedFailures };
  }
  const known = new Set(baseline.known);
  const flaky = new Set(baseline.flaky);
  const passed = new Map(checkpoint.cases.filter((test) => test.status === 'passed').map((test) => [test.key, test]));
  const fixed = baseline.known.flatMap((key) => {
    const test = passed.get(key);
    return test === undefined ? [] : [baseFailures.get(key) ?? refOf(test)];
  });
  const sets: Omit<FailureSets, 'truncated'> = {
    against: 'baseline',
    baselineState: baseline.state,
    new: failing.filter((test) => !known.has(test.key) && !flaky.has(test.key)),
    known: failing.filter((test) => known.has(test.key)),
    flaky: failing.filter((test) => !known.has(test.key) && flaky.has(test.key)),
    fixed,
    missing: Math.max(0, baseline.executed - checkpoint.executed),
  };
  const truncated = [sets.new, sets.known, sets.flaky, sets.fixed].some((list) => list.length > REPORT_LIMITS.storedFailures);
  return { ...sets, new: cap(sets.new), known: cap(sets.known), flaky: cap(sets.flaky), fixed: cap(sets.fixed), truncated };
};
