import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTES_SETTINGS, resolveNotesSettings } from '../notes/settings';
import { RETURN_TO_LIVE_PERCENT, tierFor, timingsFor } from './watchTiers';
import type { WatchTier } from './types';

const LIMIT = DEFAULT_NOTES_SETTINGS.mounts.watch.liveMaxEntries;

describe('tierFor', () => {
  it('runs relaxed until the first walk ended', () => {
    expect(tierFor(undefined, undefined, LIMIT), 'no count and no tier yet').toBe('relaxed');
    expect(tierFor(undefined, 'live', LIMIT), 'no count while live').toBe('relaxed');
  });

  it('decides the first count without the hysteresis: up to the limit is live', () => {
    expect(tierFor(0, undefined, LIMIT), 'an empty mount').toBe('live');
    expect(tierFor(LIMIT, undefined, LIMIT), 'exactly the limit').toBe('live');
    expect(tierFor(LIMIT + 1, undefined, LIMIT), 'one above the limit').toBe('relaxed');
    expect(tierFor(950, undefined, LIMIT), 'a count inside the hysteresis zone starts live').toBe('live');
  });

  it('turns live into relaxed when the count passes the limit', () => {
    expect(tierFor(LIMIT, 'live', LIMIT), 'at the limit a live mount stays live').toBe('live');
    expect(tierFor(LIMIT + 1, 'live', LIMIT), 'above the limit').toBe('relaxed');
  });

  it('turns relaxed into live only below 90 percent of the limit', () => {
    const edge = (LIMIT * RETURN_TO_LIVE_PERCENT) / 100;
    expect(tierFor(edge, 'relaxed', LIMIT), 'exactly 90 percent stays relaxed').toBe('relaxed');
    expect(tierFor(edge - 1, 'relaxed', LIMIT), 'one below 90 percent').toBe('live');
    expect(tierFor(LIMIT, 'relaxed', LIMIT), 'at the limit a relaxed mount stays relaxed').toBe('relaxed');
  });

  it('does not switch inside the zone between 90 percent and the limit, in either direction', () => {
    for (const count of [901, 950, 999, 1000]) {
      expect(tierFor(count, 'live', LIMIT), `live at ${String(count)}`).toBe('live');
      expect(tierFor(count, 'relaxed', LIMIT), `relaxed at ${String(count)}`).toBe('relaxed');
    }
  });

  it('follows a limit from the settings', () => {
    expect(tierFor(60, 'live', 50), 'a lower limit').toBe('relaxed');
    expect(tierFor(44, 'relaxed', 50), 'below 90 percent of 50').toBe('live');
    expect(tierFor(45, 'relaxed', 50), '90 percent of 50').toBe('relaxed');
  });

  it('walks a mount through a growing and a shrinking count', () => {
    let tier: WatchTier | undefined;
    const seen: WatchTier[] = [];
    for (const count of [200, 900, 1000, 1001, 1000, 950, 901, 900, 899, 1000, 1001]) {
      tier = tierFor(count, tier, LIMIT);
      seen.push(tier);
    }
    expect(seen, 'the tier at each count').toEqual(['live', 'live', 'live', 'relaxed', 'relaxed', 'relaxed', 'relaxed', 'relaxed', 'live', 'live', 'relaxed']);
  });
});

describe('timingsFor', () => {
  it('gives the timings of the tier from the settings', () => {
    const watch = resolveNotesSettings({ mounts: { watch: { relaxed: { debounceMs: 500, maxWaitMs: 3000 } } } }).mounts.watch;
    expect(timingsFor('live', watch), 'the live timings').toEqual({ debounceMs: 30, maxWaitMs: 150, reconcileSeconds: 30, walkSeconds: 30 });
    expect(timingsFor('relaxed', watch), 'the relaxed timings with a set debounce').toEqual({ debounceMs: 500, maxWaitMs: 3000, reconcileSeconds: 300, walkSeconds: 1800 });
  });
});
