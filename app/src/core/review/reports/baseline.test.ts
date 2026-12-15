import { describe, expect, it } from 'vitest';
import type { BaseJobRecord } from '../base/types';
import { sha1Of, sha256Of } from '../fakes/fixtures';
import { computeBaseline } from './baseline';
import { runOf, testCase } from './fixtures/support';
import { REPORT_LIMITS, type Baseline, type ParsedRun } from './types';

const job: BaseJobRecord = { id: 'bjob_1', swarmId: 'sw1', commitId: sha1Of('commit'), policyHash: sha256Of('policy'), trigger: 'swarm_start', state: 'running', checkIds: [], requestedAt: '2026-12-15T10:00:00.000Z', endedAt: null };

const passing = (...names: string[]) => names.map((name) => testCase(name));
const failing = (...names: string[]) => names.map((name) => testCase(name, 'failed', `${name} failed`));
const run = (passed: string[], failed: string[] = [], status: ParsedRun['status'] = 'parsed'): ParsedRun => runOf([...passing(...passed), ...failing(...failed)], status);
const keyOf = (name: string): string => testCase(name).key;
const keys = (...names: string[]): string[] => names.map(keyOf);

const baselineOf = (runs: ParsedRun[], minTests = 1): Baseline => computeBaseline(job, runs, minTests);

describe('the baseline of a job', () => {
  it('names the job, the pair and the count of the first run', () => {
    expect(baselineOf([run(['a', 'b'])]), 'a clean baseline').toEqual({ commitId: job.commitId, policyHash: job.policyHash, jobId: 'bjob_1', state: 'clean', known: [], flaky: [], executed: 2 });
  });

  it('is red with the failures of a single run as known', () => {
    expect(baselineOf([run(['a'], ['b', 'c'])]), 'two known failures').toMatchObject({ state: 'red', known: keys('b', 'c'), flaky: [], executed: 3 });
  });

  it('keeps a test that failed in every run as known and a test that failed in some runs only as flaky', () => {
    const result = baselineOf([run(['a'], ['always', 'first only']), run(['first only'], ['always', 'second only', 'third']), run(['third', 'second only', 'a'], ['always'])]);
    expect(result.known, 'failed in all three').toEqual(keys('always'));
    expect(result.flaky, 'failed in one or two, in the order of the first failure').toEqual(keys('first only', 'second only', 'third'));
    expect(result.state, 'known failures make it red').toBe('red');
  });

  it('is flaky when failures differ between the runs and none is in every run', () => {
    expect(baselineOf([run(['a'], ['x']), run(['a', 'x'])]), 'a failure of the first run that the second does not have').toMatchObject({ state: 'flaky', known: [], flaky: keys('x') });
    expect(baselineOf([run(['a', 'x']), run(['a'], ['x'])]), 'a failure of the second run only').toMatchObject({ state: 'flaky', known: [], flaky: keys('x') });
  });

  it('counts a test that did not run in another run as not failing there, so it is flaky', () => {
    expect(baselineOf([run(['a'], ['x']), run(['a'])]), 'x is absent in the second run').toMatchObject({ known: [], flaky: keys('x') });
  });

  it('takes the executed count from the first run', () => {
    expect(baselineOf([run(['a', 'b', 'c']), run(['a'])]).executed, 'three in the first run').toBe(3);
  });

  it('is no_tests when the first run executed fewer tests than the minimum, also with failures, and not at the minimum', () => {
    expect(baselineOf([run([])], 1).state, 'none executed against a minimum of one').toBe('no_tests');
    expect(baselineOf([run(['a'], ['b'])], 3).state, 'two executed against three, though one fails').toBe('no_tests');
    expect(baselineOf([run(['a'], ['b'])], 3).known, 'the known failure is listed').toEqual(keys('b'));
    expect(baselineOf([run(['a', 'b'], ['c'])], 3).state, 'three executed against three').toBe('red');
    expect(baselineOf([run([])], 0).state, 'a minimum of zero accepts none').toBe('clean');
  });

  it('does not count skipped tests as executed', () => {
    const skippedOnly = runOf([testCase('a', 'skipped'), testCase('b', 'skipped')]);
    expect(baselineOf([skippedOnly]), 'two skipped, none executed').toMatchObject({ state: 'no_tests', executed: 0 });
  });

  it.each([
    ['a missing report', 'missing'],
    ['a partial report', 'partial'],
    ['a refused report', 'refused'],
    ['no report source', 'not_configured'],
  ] as const)('is unparsed with %s in any run of the job', (_name, status) => {
    const result = baselineOf([run(['a'], ['b']), run(['a'], ['b'], status)]);
    expect(result, 'no failure lists, the count of the first run').toMatchObject({ state: 'unparsed', known: [], flaky: [], executed: 2 });
    expect(baselineOf([run(['a'], [], status)]).state, 'also when it is the only run').toBe('unparsed');
  });

  it('is unparsed for a job without runs', () => {
    expect(baselineOf([]), 'no run to read').toMatchObject({ state: 'unparsed', known: [], flaky: [], executed: 0 });
  });

  it('cuts the lists at the number of failures a store keeps', () => {
    const many = Array.from({ length: REPORT_LIMITS.storedFailures + 10 }, (_, index) => `t${index}`);
    const result = baselineOf([run([], many), run([], many)]);
    expect(result.known.length, 'known is cut').toBe(REPORT_LIMITS.storedFailures);
    expect(result.known[0], 'the first failure stays first').toBe(keyOf('t0'));
    const flaky = baselineOf([run([], many), run(many)]);
    expect(flaky.flaky.length, 'flaky is cut').toBe(REPORT_LIMITS.storedFailures);
  });
});
