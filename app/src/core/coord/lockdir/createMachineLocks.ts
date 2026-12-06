import type { ResolvedProfile } from '../../profile/index';
import { NO_MACHINE_LOCKS, type MachineLocks } from '../machineLocks';

/**
 * What the lock directory of the machine is built from: the profile id, the data directory and, from the process, the pid. The
 * lock directory makes its own random instance id per process.
 */
export interface MachineLocksDeps {
  /** The profile process's own profile; absent in tests, where the profile runs alone. */
  readonly profile?: ResolvedProfile;
  /** The profile's data directory. */
  readonly dataDir: string;
}

/**
 * The lock directory of the machine (0050 section 5.13, section 14 amendment 3). Owner: w-lockdir, which owns this file and
 * `core/coord/lockdir/**`; the module calls it. Until w-lockdir builds the directory, the profile runs alone on the machine.
 */
export function createMachineLocks(_deps: MachineLocksDeps): MachineLocks {
  return NO_MACHINE_LOCKS;
}
