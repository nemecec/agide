import type { MountSettings } from '../notes/settings';
import type { TierTimings, WatchTier } from './types';

/**
 * The watch tier of a mount (0044 section 4.8). Up to `liveMaxEntries` entries a mount is `live`: near real time. Above
 * it the mount is `relaxed`. The tier changes with hysteresis: `live` becomes `relaxed` when the count passes the limit,
 * `relaxed` becomes `live` when it falls below this share of it, so a mount near the limit does not switch at each batch.
 */
export const RETURN_TO_LIVE_PERCENT = 90;

/**
 * `count` is `undefined` until the first walk ended, and the mount runs `relaxed` meanwhile. `current` is `undefined`
 * for the first count of a mount, which decides without the hysteresis.
 */
export function tierFor(count: number | undefined, current: WatchTier | undefined, liveMaxEntries: number): WatchTier {
  if (count === undefined) return 'relaxed';
  if (current === undefined) return count <= liveMaxEntries ? 'live' : 'relaxed';
  if (current === 'live') return count > liveMaxEntries ? 'relaxed' : 'live';
  return count * 100 < liveMaxEntries * RETURN_TO_LIVE_PERCENT ? 'live' : 'relaxed';
}

export function timingsFor(tier: WatchTier, watch: MountSettings['watch']): TierTimings {
  return watch[tier];
}
