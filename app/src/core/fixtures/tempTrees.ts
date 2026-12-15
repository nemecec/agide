import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Temporary directories and their removal for tests, also when a fixture made a tree read-only on purpose. */

/** Gives the owner access to every directory at and below `path`, so that the tree can be emptied. Links are not followed. */
function restoreOwnerAccess(path: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  try {
    chmodSync(path, (stat.mode & 0o7777) | 0o700);
  } catch {
    // A directory of another owner stays as it is; the removal reports it.
  }
  let names: string[] = [];
  try {
    names = readdirSync(path);
  } catch {
    return;
  }
  for (const name of names) restoreOwnerAccess(join(path, name));
}

/**
 * Removes each path with everything below it. A path that does not exist is fine. Every path is tried even when an
 * earlier one fails; the failures are thrown together at the end.
 */
export function removeTrees(...paths: readonly (string | undefined)[]): void {
  const failures: unknown[] = [];
  for (const path of paths) {
    if (path === undefined) continue;
    try {
      // `resolve` drops a trailing slash, which would make a link read as the directory it points at.
      const tree = resolve(path);
      restoreOwnerAccess(tree);
      rmSync(tree, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'temporary trees could not be removed');
}

const made: string[] = [];

/** A new directory named `agide-<label>-…` below the temporary directory, which `removeTempDirs` removes. */
export function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `agide-${label}-`));
  made.push(dir);
  return dir;
}

/** Removes every directory that `tempDir` made since the last call. Meant for an `afterEach` or `afterAll`. */
export function removeTempDirs(): void {
  removeTrees(...made.splice(0));
}
