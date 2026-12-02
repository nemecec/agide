import { lineByLineDwellMs, type ReviewSettings } from '../../../core/review/settings';
import type { LineRange } from '../../editor/types';

/**
 * The measure behind the seen marks of the diff (0047 section 5.7), as pure functions; w-review-ui builds the hook that
 * feeds them the visible ranges of the editor and a timer. A hunk is in view when the share of its lines in the visible
 * ranges reaches the ratio. At rungs C and D the ratio is a half and the time is `review.dwellMs`; at rung E the whole hunk
 * must be in view for `lineByLineDwellMs`.
 */

/** The number of lines two ranges share. */
const overlap = (a: LineRange, b: LineRange): number => Math.max(0, Math.min(a.endLine, b.endLine) - Math.max(a.startLine, b.startLine) + 1);

/** The share, from 0 to 1, of the lines of `hunk` that lie in the visible ranges. */
export function hunkShareInView(hunk: LineRange, visible: readonly LineRange[]): number {
  const lines = hunk.endLine - hunk.startLine + 1;
  if (lines <= 0) return 0;
  let seen = 0;
  for (let line = hunk.startLine; line <= hunk.endLine; line += 1) if (visible.some((range) => overlap({ startLine: line, endLine: line }, range) > 0)) seen += 1;
  return seen / lines;
}

export interface DwellRule {
  /** The share of the hunk that must be in view. */
  readonly ratio: number;
  /** How long it must stay so, in a focused window and a visible document. */
  readonly ms: number;
}

/** The rule for a hunk with `changedLines` changed lines: rungs C and D read half of it for the dwell time; rung E reads all of it for the walk's time. */
export function dwellRule(rung: 'A' | 'B' | 'C' | 'D' | 'E', settings: Pick<ReviewSettings, 'dwellMs' | 'lineByLine'>, changedLines: number): DwellRule {
  return rung === 'E' ? { ratio: 1, ms: lineByLineDwellMs(settings, changedLines) } : { ratio: 0.5, ms: settings.dwellMs };
}
