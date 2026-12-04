import { describe, expect, it } from 'vitest';
import { summaryAge, summaryByline } from './summaryAge';

const base = Date.parse('2026-12-04T12:00:00.000Z');
const ago = (ms: number): string => new Date(base - ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('summaryAge', () => {
  it('says "just now" under a minute and counts minutes, hours and days after it', () => {
    expect(summaryAge(ago(59_999), base), 'just under a minute').toBe('just now');
    expect(summaryAge(ago(MINUTE), base), 'one minute').toBe('1 minute ago');
    expect(summaryAge(ago(25 * MINUTE), base), 'minutes').toBe('25 minutes ago');
    expect(summaryAge(ago(HOUR), base), 'one hour').toBe('1 hour ago');
    expect(summaryAge(ago(23 * HOUR + 59 * MINUTE), base), 'hours').toBe('23 hours ago');
    expect(summaryAge(ago(DAY), base), 'one day').toBe('1 day ago');
    expect(summaryAge(ago(3 * DAY), base), 'days').toBe('3 days ago');
  });

  it('treats a time in the future as just now and an unreadable time as unknown', () => {
    expect(summaryAge(new Date(base + HOUR).toISOString(), base), 'a clock that differs').toBe('just now');
    expect(summaryAge('not a date', base), 'an unreadable time').toBe('at an unknown time');
  });
});

describe('summaryByline', () => {
  it('names the age and the model, and says "out of date" only for a stale summary', () => {
    expect(summaryByline({ generatedAt: ago(5 * MINUTE), model: 'haiku', stale: false }, base), 'a current summary').toBe('5 minutes ago, by haiku');
    expect(summaryByline({ generatedAt: ago(5 * MINUTE), model: 'haiku', stale: true }, base), 'a stale summary').toBe('5 minutes ago, by haiku, out of date');
  });
});
