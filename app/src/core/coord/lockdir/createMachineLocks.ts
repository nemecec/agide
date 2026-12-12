import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ResolvedProfile } from '../../profile/index';
import { NO_MACHINE_LOCKS, type MachineLocks } from '../machineLocks';
import { messageOf, SqliteMachineLocks, type MachineLocksReportKind } from './SqliteMachineLocks';

/**
 * What the lock directory of the machine is built from: the profile id, the data directory and, from the process, the pid. The
 * lock directory makes its own random instance id per process.
 */
export interface MachineLocksDeps {
  /** The profile process's own profile; absent in tests, where the profile runs alone. */
  readonly profile?: ResolvedProfile;
  /** The profile's data directory. */
  readonly dataDir: string;
  /**
   * Hears why the lock directory could not be opened (the profile then runs alone, kind `fault`) and what the port answered on its
   * own. Default: `console.warn`.
   */
  readonly onError?: (message: string, kind: MachineLocksReportKind) => void;
  /**
   * Hears, once, that every `fault` of the open instance has ended: a fault of a write at the first later ledger write that commits,
   * a fault of the liveness check of an instance when a later check of it succeeds or it has no rows left.
   */
  readonly onRecover?: () => void;
}

/**
 * Which case the open met: `open` (the lock directory of the machine), `no_profile` (a test setup, alone), `overlap` (the lock
 * directory and the data directory overlap, which no retry changes) or `open_failed` (the open threw).
 */
export type MachineLocksOutcome = 'open' | 'no_profile' | 'overlap' | 'open_failed';

export interface MachineLocksOpening {
  readonly locks: MachineLocks;
  readonly outcome: MachineLocksOutcome;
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
 * ledger's place, the disk refuses) leaves the profile alone on the machine, as it is without a profile; the outcome says which
 * case it met, so the coordination module can show it and retry.
 */
export function createMachineLocks(deps: MachineLocksDeps): MachineLocksOpening {
  if (deps.profile === undefined) return { locks: NO_MACHINE_LOCKS, outcome: 'no_profile' };
  const directory = machineLockDirectory(deps.profile.root);
  const warn = deps.onError ?? ((message: string) => console.warn(message));
  if (inside(directory, deps.dataDir) || inside(deps.dataDir, directory)) {
    warn(`Agide runs this profile without the machine lock directory: ${directory} and the data directory overlap.`, 'fault');
    return { locks: NO_MACHINE_LOCKS, outcome: 'overlap' };
  }
  try {
    const locks = SqliteMachineLocks.open({
      directory,
      identity: { profileId: deps.profile.id, instanceId: randomUUID(), pid: process.pid },
      onError: warn,
      ...(deps.onRecover === undefined ? {} : { onRecover: deps.onRecover }),
    });
    return { locks, outcome: 'open' };
  } catch (error) {
    warn(`Agide runs this profile without the machine lock directory: ${messageOf(error)}`, 'fault');
    return { locks: NO_MACHINE_LOCKS, outcome: 'open_failed' };
  }
}
