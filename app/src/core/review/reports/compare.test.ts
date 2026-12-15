import { describe, expect, it } from 'vitest';
import { sha256Of } from '../fakes/fixtures';
import { compareToBaseline } from './compare';
import { runOf, testCase } from './fixtures/support';
import { REPORT_LIMITS, type Baseline, type ParsedRun, type TestRef } from './types';

const baseline = (patch: Partial<Baseline> = {}): Baseline => ({ commitId: 'c'.repeat(40), policyHash: sha256Of('p'), jobId: 'bjob_1', state: 'red', known: [], flaky: [], executed: 10, ...patch });
const keys = (...names: string[]): string[] => names.map((name) => testCase(name).key);
const ref = (name: string, message: string | null = `${name} failed`): TestRef => ({ key: testCase(name).key, suite: 'suite', name, message });
const names = (list: readonly TestRef[]): string[] => list.map((test) => test.name);
const noBaseFailures = new Map<string, TestRef>();

const checkpoint = (input: { passed?: string[]; failed?: string[]; skipped?: string[] }, status: ParsedRun['status'] = 'parsed'): ParsedRun =>
  runOf([...(input.passed ?? []).map((name) => testCase(name)), ...(input.failed ?? []).map((name) => testCase(name, 'failed', `${name} failed`)), ...(input.skipped ?? []).map((name) => testCase(name, 'skipped'))], status);

describe('the failing sets against the baseline', () => {
  it('sorts each failure into new, known or flaky, and the passing known failures into fixed', () => {
    const sets = compareToBaseline(
      checkpoint({ passed: ['fixed one', 'other'], failed: ['new one', 'known one', 'flaky one', 'new two'], skipped: ['skipped known'] }),
      baseline({ known: keys('known one', 'fixed one', 'gone', 'skipped known'), flaky: keys('flaky one'), executed: 10 }),
      noBaseFailures,
    );
    expect(sets.against, 'compared with the baseline').toBe('baseline');
    expect(sets.baselineState, 'the state of the baseline').toBe('red');
    expect(names(sets.new), 'neither known nor flaky, in report order').toEqual(['new one', 'new two']);
    expect(names(sets.known), 'in the known list').toEqual(['known one']);
    expect(names(sets.flaky), 'in the flaky list').toEqual(['flaky one']);
    expect(names(sets.fixed), 'known on the base and passing here; a known test that is skipped or does not run is not fixed').toEqual(['fixed one']);
    expect(sets.truncated, 'no set is cut').toBe(false);
  });

  it('gives a test that is in both lists to known', () => {
    const sets = compareToBaseline(checkpoint({ failed: ['t'] }), baseline({ known: keys('t'), flaky: keys('t') }), noBaseFailures);
    expect([names(sets.known), names(sets.flaky)], 'known wins').toEqual([['t'], []]);
  });

  it('counts how many more tests ran on the base than here, and never a negative number', () => {
    expect(compareToBaseline(checkpoint({ passed: ['a', 'b', 'c'], failed: ['d'] }), baseline({ executed: 10 }), noBaseFailures).missing, 'ten on the base, four here').toBe(6);
    expect(compareToBaseline(checkpoint({ passed: ['a', 'b'] }), baseline({ executed: 2 }), noBaseFailures).missing, 'the same count').toBe(0);
    expect(compareToBaseline(checkpoint({ passed: ['a', 'b', 'c'] }), baseline({ executed: 2 }), noBaseFailures).missing, 'more here than on the base').toBe(0);
    expect(compareToBaseline(checkpoint({ passed: ['a'], skipped: ['s1', 's2', 's3'] }), baseline({ executed: 1 }), noBaseFailures).missing, 'skipped tests are not executed tests').toBe(0);
  });

  it('shows a fixed test with the text that the base recorded for its failure, and with its own name when the base has none', () => {
    const base = baseline({ known: keys('fixed one', 'fixed two') });
    const sets = compareToBaseline(checkpoint({ passed: ['fixed one', 'fixed two'] }), base, new Map([[testCase('fixed one').key, ref('fixed one', 'how it failed on the base')]]));
    expect(sets.fixed, 'the base text, then the name from this run').toEqual([ref('fixed one', 'how it failed on the base'), { ...ref('fixed two'), message: null }]);
  });

  it('compares with a baseline that is clean, flaky or has no tests, and with a checkpoint that has no failure', () => {
    for (const state of ['clean', 'flaky', 'no_tests'] as const) {
      expect(compareToBaseline(checkpoint({ passed: ['a'], failed: ['b'] }), baseline({ state }), noBaseFailures).against, `a ${state} baseline`).toBe('baseline');
    }
    const quiet = compareToBaseline(checkpoint({ passed: ['a'] }), baseline({ known: keys('x') }), noBaseFailures);
    expect([quiet.new, quiet.known, quiet.flaky, quiet.fixed], 'empty sets').toEqual([[], [], [], []]);
  });

  it('cuts every set at the number of failures a store keeps and says so', () => {
    const many = Array.from({ length: REPORT_LIMITS.storedFailures + 3 }, (_, index) => `t${index}`);
    const sets = compareToBaseline(checkpoint({ failed: many }), baseline(), noBaseFailures);
    expect(sets.new.length, 'new is cut').toBe(REPORT_LIMITS.storedFailures);
    expect(sets.truncated, 'the cut is reported').toBe(true);
    const known = compareToBaseline(checkpoint({ failed: many }), baseline({ known: keys(...many) }), noBaseFailures);
    expect([known.known.length, known.truncated], 'known is cut').toEqual([REPORT_LIMITS.storedFailures, true]);
    const flaky = compareToBaseline(checkpoint({ failed: many }), baseline({ flaky: keys(...many) }), noBaseFailures);
    expect([flaky.flaky.length, flaky.truncated], 'flaky is cut').toEqual([REPORT_LIMITS.storedFailures, true]);
    const fixed = compareToBaseline(checkpoint({ passed: many }), baseline({ known: keys(...many) }), noBaseFailures);
    expect([fixed.fixed.length, fixed.truncated], 'fixed is cut').toEqual([REPORT_LIMITS.storedFailures, true]);
    const exact = compareToBaseline(checkpoint({ failed: many.slice(0, REPORT_LIMITS.storedFailures) }), baseline(), noBaseFailures);
    expect([exact.new.length, exact.truncated], 'a set at the limit is not cut').toEqual([REPORT_LIMITS.storedFailures, false]);
  });
});

describe('a comparison without a usable baseline', () => {
  const run = checkpoint({ passed: ['a'], failed: ['b', 'c'] });

  it('lists every failure of the run as new when there is no baseline', () => {
    const sets = compareToBaseline(run, undefined, noBaseFailures);
    expect(sets, 'no comparison, all failures in new').toEqual({ against: 'none', baselineState: null, new: [ref('b'), ref('c')], known: [], flaky: [], fixed: [], missing: 0, truncated: false });
  });

  it('lists every failure when the baseline is unparsed, and keeps its state', () => {
    const sets = compareToBaseline(run, baseline({ state: 'unparsed', known: keys('b') }), noBaseFailures);
    expect([sets.against, sets.baselineState, names(sets.new), sets.known], 'known is not used').toEqual(['none', 'unparsed', ['b', 'c'], []]);
  });

  it.each(['partial', 'refused', 'missing', 'not_configured'] as const)('lists every failure when the report of the run is %s', (status) => {
    const sets = compareToBaseline(checkpoint({ passed: ['a'], failed: ['b'] }, status), baseline({ known: keys('b') }), noBaseFailures);
    expect([sets.against, sets.baselineState, names(sets.new), sets.known, sets.missing], 'a baseline is not used for a run that is not fully read').toEqual(['none', 'red', ['b'], [], 0]);
  });

  it('cuts the list and says so', () => {
    const many = Array.from({ length: REPORT_LIMITS.storedFailures + 1 }, (_, index) => `t${index}`);
    const sets = compareToBaseline(checkpoint({ failed: many }), undefined, noBaseFailures);
    expect([sets.new.length, sets.truncated], 'cut at the limit').toEqual([REPORT_LIMITS.storedFailures, true]);
  });
});
