import { afterEach, describe, expect, it, vi } from 'vitest';
import { fastestRun, GROWTH_FLOOR_MS, GROWTH_SIZE_FACTOR, GROWTH_TIME_LIMIT, growthProblem, measureGrowth, TIME_CEILING_MS } from './timeGrowth';

describe('growthProblem', () => {
  it('accepts linear growth, and any growth while the larger text stays below the floor', () => {
    expect(growthProblem({ smallMs: 10, largeMs: 10 * GROWTH_SIZE_FACTOR }), 'as many times as long as the text is larger').toBeUndefined();
    expect(growthProblem({ smallMs: 1, largeMs: GROWTH_FLOOR_MS }), 'a ratio far above the limit, at the floor').toBeUndefined();
  });

  it('refuses a ratio above the limit when the larger text takes longer than the floor', () => {
    expect(growthProblem({ smallMs: 10, largeMs: GROWTH_TIME_LIMIT * 10 + 1 }), 'just above the limit').toBe(`more than ${String(GROWTH_TIME_LIMIT)} times as long: 10 ms, then ${String(GROWTH_TIME_LIMIT * 10 + 1)} ms for ${String(GROWTH_SIZE_FACTOR)} times the text`);
    expect(growthProblem({ smallMs: 10, largeMs: GROWTH_TIME_LIMIT * 10 }), 'at the limit').toBeUndefined();
  });

  it('refuses the ratio of quadratic work and half of it, so the limit cannot rise toward the quadratic ratio', () => {
    const quadratic = GROWTH_SIZE_FACTOR ** 2;
    expect(GROWTH_SIZE_FACTOR, 'a size factor too small gives no room between linear and quadratic work').toBeGreaterThanOrEqual(8);
    expect(growthProblem({ smallMs: 10, largeMs: 10 * quadratic }), 'quadratic work').toMatch(/times as long/u);
    expect(growthProblem({ smallMs: 10, largeMs: (10 * quadratic) / 2 }), 'half the quadratic ratio').toMatch(/times as long/u);
    expect(growthProblem({ smallMs: 10, largeMs: 10 * GROWTH_SIZE_FACTOR }), 'linear work').toBeUndefined();
  });

  it('refuses a time above the ceiling for either text, also when the growth is linear', () => {
    expect(growthProblem({ smallMs: TIME_CEILING_MS / 2, largeMs: TIME_CEILING_MS + 1 }), 'the larger text').toMatch(/^above the ceiling/u);
    expect(growthProblem({ smallMs: TIME_CEILING_MS + 1, largeMs: Number.POSITIVE_INFINITY }), 'the smaller text, the larger not run').toMatch(/then not run/u);
  });
});

describe('measureGrowth', () => {
  it('takes the fastest run of each text, the two texts in turn, and awaits work that returns a promise', async () => {
    const order: string[] = [];
    const timing = await measureGrowth(async (text) => {
      order.push(text);
      await Promise.resolve();
    }, 'small', 'large', 3);
    expect(order, 'the texts in turn').toEqual(['small', 'large', 'small', 'large', 'small', 'large']);
    expect(Number.isFinite(timing.smallMs) && Number.isFinite(timing.largeMs), 'both texts were timed').toBe(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Work that moves a fake clock by the time `costs` gives each text, and the texts in the order they ran. */
  function onFakeClock(costs: Readonly<Record<string, number>>): { readonly work: (text: string) => void; readonly ran: string[] } {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const ran: string[] = [];
    return { ran, work: (text) => { ran.push(text); now += costs[text] ?? 0; } };
  }

  it('stops when the smaller text takes longer than the ceiling, without running the larger one', async () => {
    const clock = onFakeClock({ small: TIME_CEILING_MS + 1, large: 1 });
    const timing = await measureGrowth(clock.work, 'small', 'large');
    expect(clock.ran, 'one run of the smaller text').toEqual(['small']);
    expect(growthProblem(timing), 'the check fails').toMatch(/^above the ceiling/u);
  });

  it('stops when the larger text takes longer than twice the ceiling, and runs on below that', async () => {
    const slow = onFakeClock({ small: 1, large: 2 * TIME_CEILING_MS + 1 });
    expect((await measureGrowth(slow.work, 'small', 'large')).largeMs, 'the time of the one run').toBe(2 * TIME_CEILING_MS + 1);
    expect(slow.ran, 'one run of each').toEqual(['small', 'large']);
    vi.restoreAllMocks();
    const below = onFakeClock({ small: 1, large: 2 * TIME_CEILING_MS });
    await measureGrowth(below.work, 'small', 'large', 2);
    expect(below.ran, 'every run').toEqual(['small', 'large', 'small', 'large']);
  });

  it('keeps the fastest of the runs', async () => {
    let call = 0;
    const timing = await fastestRun(() => {
      call += 1;
      const until = performance.now() + (call === 1 ? 30 : 0);
      while (performance.now() < until) {
        // a slow first run
      }
    }, 3);
    expect(timing, 'the fast runs decide').toBeLessThan(30);
  });
});
