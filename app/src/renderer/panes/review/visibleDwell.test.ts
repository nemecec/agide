import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_SETTINGS, lineByLineDwellMs } from '../../../core/review/settings';
import { dwellRule, hunkShareInView } from './visibleDwell';

describe('hunkShareInView', () => {
  const hunk = { startLine: 10, endLine: 19 };
  it('counts the lines of the hunk that lie in the visible ranges, also across several ranges', () => {
    expect(hunkShareInView(hunk, [{ startLine: 1, endLine: 14 }]), 'the first five of ten').toBe(0.5);
    expect(hunkShareInView(hunk, [{ startLine: 1, endLine: 12 }, { startLine: 17, endLine: 40 }]), 'three at the top and three at the bottom').toBe(0.6);
    expect(hunkShareInView(hunk, [{ startLine: 1, endLine: 100 }]), 'all of it').toBe(1);
    expect(hunkShareInView(hunk, [{ startLine: 30, endLine: 40 }]), 'none of it').toBe(0);
    expect(hunkShareInView({ startLine: 5, endLine: 4 }, [{ startLine: 1, endLine: 9 }]), 'an empty hunk').toBe(0);
  });
});

describe('dwellRule', () => {
  it('reads half of a hunk for the dwell time at rungs C and D, and all of it for the walk\'s time at rung E', () => {
    expect(dwellRule('C', DEFAULT_REVIEW_SETTINGS, 40), 'rung C').toEqual({ ratio: 0.5, ms: 1_500 });
    expect(dwellRule('D', DEFAULT_REVIEW_SETTINGS, 40), 'rung D').toEqual({ ratio: 0.5, ms: 1_500 });
    expect(dwellRule('E', DEFAULT_REVIEW_SETTINGS, 8), 'rung E with eight changed lines').toEqual({ ratio: 1, ms: 2_300 });
  });
});

describe('lineByLineDwellMs', () => {
  it('adds the time per changed line to the dwell time, up to the maximum, and never goes below the dwell time', () => {
    const settings = DEFAULT_REVIEW_SETTINGS;
    expect(lineByLineDwellMs(settings, 0), 'no changed line').toBe(1_500);
    expect(lineByLineDwellMs(settings, 20), '1.5 s plus 2 s').toBe(3_500);
    expect(lineByLineDwellMs(settings, 500), 'capped at ten seconds').toBe(10_000);
    expect(lineByLineDwellMs({ dwellMs: 12_000, lineByLine: { perLineMs: 100, maxMs: 10_000 } }, 5), 'a dwell time above the maximum stays').toBe(12_000);
    expect(lineByLineDwellMs({ dwellMs: 1_000, lineByLine: { perLineMs: 250, maxMs: 5_000 } }, 4), 'settings change the pace').toBe(2_000);
  });
});
