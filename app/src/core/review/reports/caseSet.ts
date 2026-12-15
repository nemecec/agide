import type { TestCase } from './types';

const failing = (test: TestCase): boolean => test.status === 'failed' || test.status === 'error';

/**
 * The cases of one run, one entry for each key. A key that appears more than once is one case that failed when any of
 * its entries failed, so a passing entry that repeats a failing test cannot hide the failure; between a passed and a
 * skipped entry the passed one stands. The first failing entry keeps its place and its message.
 */
export class CaseSet {
  private readonly byKey = new Map<string, TestCase>();

  add(test: TestCase): void {
    const known = this.byKey.get(test.key);
    if (known === undefined || (!failing(known) && (failing(test) || (known.status === 'skipped' && test.status === 'passed')))) this.byKey.set(test.key, test);
  }

  cases(): TestCase[] {
    return [...this.byKey.values()];
  }
}

export interface Counts {
  readonly executed: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

/** `failed` is failed plus error; `executed` is passed plus failed. */
export function countCases(cases: readonly TestCase[]): Counts {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const test of cases) {
    if (test.status === 'passed') passed += 1;
    else if (test.status === 'skipped') skipped += 1;
    else failed += 1;
  }
  return { executed: passed + failed, passed, failed, skipped };
}
