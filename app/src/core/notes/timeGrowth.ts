/**
 * Time checks for the tests of the extraction that hold on a loaded machine. A check runs the work on a text and on a text
 * of `GROWTH_SIZE_FACTOR` times its size, the two in turn, and keeps the fastest run of each: a busy machine slows some runs,
 * and the fastest is the one it slowed least. Linear work then takes about the size factor as long on the larger text, and
 * quadratic work its square. The check fails when the larger text takes more than `GROWTH_TIME_LIMIT` times as long and
 * long enough to matter, or when a text takes longer than the ceiling.
 */

export const GROWTH_SIZE_FACTOR = 8;
/**
 * The ratio of the fastest times above which the growth is not linear: three times the size factor, since a loaded machine
 * slows the larger text more (its garbage collection takes longer); a quadratic shape gives the square of the size factor.
 */
export const GROWTH_TIME_LIMIT = 24;
/** Below this time of the larger text, the smaller one takes a few milliseconds: the ratio is noise of short runs and does not count. */
export const GROWTH_FLOOR_MS = 200;
/** No text of a check takes longer than this, on any machine. */
export const TIME_CEILING_MS = 5_000;
export const GROWTH_RUNS = 5;

export interface GrowthTiming {
  readonly smallMs: number;
  readonly largeMs: number;
}

async function timed(work: () => unknown): Promise<number> {
  const started = performance.now();
  await work();
  return performance.now() - started;
}

/**
 * The fastest run of `work` on `small` and on `large`, the two taken in turn; `work` may return a promise, which is awaited.
 * The measurement ends when the fastest run of the smaller text is above the ceiling, or that of the larger text above twice
 * the ceiling: the check fails then, and a quadratic shape does not run again.
 */
export async function measureGrowth(work: (text: string) => unknown, small: string, large: string, runs = GROWTH_RUNS): Promise<GrowthTiming> {
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run += 1) {
    smallMs = Math.min(smallMs, await timed(() => work(small)));
    if (smallMs > TIME_CEILING_MS) break;
    largeMs = Math.min(largeMs, await timed(() => work(large)));
    if (largeMs > 2 * TIME_CEILING_MS) break;
  }
  return { smallMs, largeMs };
}

const ms = (value: number): string => (Number.isFinite(value) ? `${String(Math.round(value))} ms` : 'not run');

/** Why a timing is not linear growth within the ceiling, or `undefined` when it is. */
export function growthProblem(timing: GrowthTiming): string | undefined {
  const times = `${ms(timing.smallMs)}, then ${ms(timing.largeMs)} for ${String(GROWTH_SIZE_FACTOR)} times the text`;
  if (timing.smallMs > TIME_CEILING_MS || timing.largeMs > TIME_CEILING_MS) return `above the ceiling of ${ms(TIME_CEILING_MS)}: ${times}`;
  if (timing.largeMs > GROWTH_FLOOR_MS && timing.largeMs > GROWTH_TIME_LIMIT * timing.smallMs) return `more than ${String(GROWTH_TIME_LIMIT)} times as long: ${times}`;
  return undefined;
}

/** The fastest of `runs` runs of `work`, for a check against a ceiling or against the time of another text. */
export async function fastestRun(work: () => unknown, runs = GROWTH_RUNS): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run += 1) {
    best = Math.min(best, await timed(work));
    if (best > 2 * TIME_CEILING_MS) break;
  }
  return best;
}
