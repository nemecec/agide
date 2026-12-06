import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ResolvedProfile } from '../../profile/index';
import { NO_MACHINE_LOCKS, type MachineLocks } from '../machineLocks';
import { SqliteMachineLocks } from './SqliteMachineLocks';

/**
 * What the lock directory of the machine is built from: the profile id, the data directory and, from the process, the pid. The
 * lock directory makes its own random instance id per process.
 */
export interface MachineLocksDeps {
  /** The profile process's own profile; absent in tests, where the profile runs alone. */
  readonly profile?: ResolvedProfile;
  /** The profile's data directory. */
  readonly dataDir: string;
  /** Hears why the lock directory could not be opened (the profile then runs alone) and what the port answered on its own. Default: `console.warn`. */
  readonly onError?: (message: string) => void;
}

/** The lock directory under the app root, beside `profiles/` and `registry/`: the path the sandbox denies to agent sessions. */
export function machineLockDirectory(root: string): string {
  return join(root, 'coord');
}

const inside = (path: string, folder: string): boolean => {
  const rest = relative(resolve(folder), resolve(path));
  return rest.split(sep)[0] !== '..' && !isAbsolute(rest);
};

/**
 * The lock directory of the machine (0050 section 5.13, section 14 amendment 3), `<app root>/coord/`, shared by the profiles of
 * the machine. A directory that cannot be opened (it lies in the profile's data directory, a file of another kind holds the
 * ledger's place, the disk refuses) leaves the profile alone on the machine, as it is without a profile.
 */
export function createMachineLocks(deps: MachineLocksDeps): MachineLocks {
  if (deps.profile === undefined) return NO_MACHINE_LOCKS;
  const directory = machineLockDirectory(deps.profile.root);
  const warn = deps.onError ?? ((message: string) => console.warn(message));
  if (inside(directory, deps.dataDir) || inside(deps.dataDir, directory)) {
    warn(`Agide runs this profile without the machine lock directory: ${directory} and the data directory overlap.`);
    return NO_MACHINE_LOCKS;
  }
  try {
    return SqliteMachineLocks.open({ directory, identity: { profileId: deps.profile.id, instanceId: randomUUID(), pid: process.pid }, onError: warn });
  } catch (error) {
    warn(`Agide runs this profile without the machine lock directory: ${(error as Error).message}`);
    return NO_MACHINE_LOCKS;
  }
}
