import {
  DEFAULT_HOLD_MINUTES,
  DISK_HOME_FLOOR_MIB,
  DISK_HOME_MAX_AMOUNT_MIB,
  DOCKER_DISK_LIMIT_MIB,
  IDLE_RELEASE_MINUTES,
  MAX_HOLD_MINUTES,
  YIELD_GRACE_MINUTES,
  type BuiltinResourceId,
  type ResourceDefinition,
} from './types';

/**
 * The built-in resources (0050 section 5.2): free disk of the home volume, on by default; the read-only count of app-started
 * agents; Docker's disk use, which the user turns on, since each reading runs `docker system df`. The module writes them as rows
 * with `builtin = 1` at its first start; the user can switch them off and change the floor or the limit, not remove them.
 */
export function builtinDefinition(id: BuiltinResourceId, homeDir: string, rank: number): ResourceDefinition {
  const hold = { defaultHoldMinutes: DEFAULT_HOLD_MINUTES, maxHoldMinutes: MAX_HOLD_MINUTES, idleReleaseMinutes: IDLE_RELEASE_MINUTES, yieldGraceMinutes: YIELD_GRACE_MINUTES };
  const common = { folderId: null, rank, builtin: true, paused: false, ...hold };
  switch (id) {
    case 'disk-home':
      return { id, title: 'Free disk', kind: 'counted', unit: 'MiB', maxAmount: DISK_HOME_MAX_AMOUNT_MIB, measure: { source: 'disk', folder: homeDir, floorMiB: DISK_HOME_FLOOR_MIB }, ...common };
    case 'app-agents':
      return { id, title: 'App-started agents', kind: 'counted', unit: 'count', measure: { source: 'app-started' }, ...common };
    case 'docker-disk':
      return { id, title: 'Docker disk', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: DOCKER_DISK_LIMIT_MIB }, ...common };
  }
}

/** The built-ins a new profile starts with: `docker-disk` waits until the user turns it on. */
export const DEFAULT_BUILTINS: readonly BuiltinResourceId[] = ['disk-home', 'app-agents'];
