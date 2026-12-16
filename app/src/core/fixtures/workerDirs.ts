import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProcessId } from '../isolation/safeSignal.ts';
import { removeTrees } from './tempTrees.ts';

/** The directory of the module worker that a test run builds. Its name carries the pid of the run, so that a later run can tell a dead run from a live one. */

const NAME = /^agide-test-worker-(\d+)-[A-Za-z0-9]+$/;

/** Signal 0 only probes. A process of another user counts as alive too. */
export function isAlive(pid: number, kill: (pid: number, signal: 0) => unknown = (target, signal) => process.kill(target, signal)): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A new `agide-test-worker-<pid>-…` directory below `parent`. */
export function makeWorkerDir(parent: string = tmpdir(), pid: number = process.pid): string {
  return mkdtempSync(join(parent, `agide-test-worker-${pid}-`));
}

/**
 * Removes the worker directories below `parent` whose run is dead, which a killed run leaves behind. A name that is not
 * a worker directory or has no usable pid is left alone, and so is a directory that cannot be removed. Returns the
 * names it removed.
 */
export function sweepDeadWorkerDirs(
  parent: string = tmpdir(),
  alive: (pid: number) => boolean = isAlive,
  remove: (path: string) => void = removeTrees,
): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(parent)) {
    const match = NAME.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (!isProcessId(pid) || alive(pid)) continue;
    try {
      remove(join(parent, name));
      removed.push(name);
    } catch {
      // A directory that cannot be removed stays for the next run and does not stop this one.
    }
  }
  return removed;
}
