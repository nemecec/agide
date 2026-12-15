import { describe, expect, it } from 'vitest';
import { CaseSet, countCases } from './caseSet';
import { testCase } from './fixtures/support';

const entries = (...tests: ReturnType<typeof testCase>[]): ReturnType<CaseSet['cases']> => {
  const set = new CaseSet();
  for (const test of tests) set.add(test);
  return set.cases();
};

describe('the cases of a run', () => {
  it('keeps one entry for each key, in the order of the first entry', () => {
    const result = entries(testCase('a'), testCase('b'), testCase('a'));
    expect(result.map((test) => test.name), 'two keys in first-seen order').toEqual(['a', 'b']);
  });

  it('keeps a failure when the same key passes later', () => {
    const result = entries(testCase('a', 'failed', 'real failure'), testCase('a', 'passed'));
    expect(result, 'the failure with its message').toEqual([testCase('a', 'failed', 'real failure')]);
  });

  it('turns an earlier pass into the failure that follows it, in the place of the first entry', () => {
    const result = entries(testCase('a', 'passed'), testCase('b'), testCase('a', 'error', 'late'));
    expect(result.map((test) => [test.name, test.status]), 'a is an error and keeps its place').toEqual([['a', 'error'], ['b', 'passed']]);
  });

  it('keeps the first failing entry when several fail', () => {
    const result = entries(testCase('a', 'failed', 'one'), testCase('a', 'error', 'two'));
    expect(result, 'the first failure').toEqual([testCase('a', 'failed', 'one')]);
  });

  it('prefers a pass over a skip of the same key, in both orders', () => {
    expect(entries(testCase('a', 'skipped'), testCase('a', 'passed')).map((test) => test.status), 'skipped then passed').toEqual(['passed']);
    expect(entries(testCase('a', 'passed'), testCase('a', 'skipped')).map((test) => test.status), 'passed then skipped').toEqual(['passed']);
    expect(entries(testCase('a', 'skipped'), testCase('a', 'failed')).map((test) => test.status), 'skipped then failed').toEqual(['failed']);
  });
});

describe('the counts of a run', () => {
  it('counts failed with error and executed as passed plus failed, and leaves skipped out of executed', () => {
    const counts = countCases([testCase('a'), testCase('b', 'failed'), testCase('c', 'error'), testCase('d', 'skipped'), testCase('e')]);
    expect(counts, 'the counts').toEqual({ executed: 4, passed: 2, failed: 2, skipped: 1 });
  });
});
