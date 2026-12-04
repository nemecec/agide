import type { SessionSummaryView } from '../../../core/summary/types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'} ago`;

/** How long ago a summary was made, in words: "just now", "5 minutes ago", "2 hours ago", "3 days ago". */
export function summaryAge(generatedAt: string, now: number): string {
  const made = Date.parse(generatedAt);
  if (Number.isNaN(made)) return 'at an unknown time';
  const elapsed = Math.max(0, now - made);
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return plural(Math.floor(elapsed / MINUTE), 'minute');
  if (elapsed < DAY) return plural(Math.floor(elapsed / HOUR), 'hour');
  return plural(Math.floor(elapsed / DAY), 'day');
}

/** The line under the text of a summary: "<age>, by <model>", with "out of date" when the session moved on. */
export function summaryByline(view: Pick<SessionSummaryView, 'generatedAt' | 'model' | 'stale'>, now: number): string {
  return `${summaryAge(view.generatedAt, now)}, by ${view.model}${view.stale ? ', out of date' : ''}`;
}
