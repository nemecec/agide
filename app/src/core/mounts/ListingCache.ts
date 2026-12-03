import type { MountEntry, MountPath } from './types';

/**
 * What the watcher compares a batch against (0044 section 4.8): the directories whose listing the user's view asked for, as
 * they were listed, per mount. The mount service fills it when it lists a directory; the watcher reads and replaces it.
 * Entries are the raw ones of the file system, hidden names included, so the entry count can follow them.
 */
export class ListingCache {
  private readonly mounts = new Map<string, Map<MountPath, ReadonlyMap<string, MountEntry>>>();

  set(mountId: string, directory: MountPath, entries: readonly MountEntry[]): void {
    let directories = this.mounts.get(mountId);
    if (directories === undefined) {
      directories = new Map();
      this.mounts.set(mountId, directories);
    }
    directories.set(directory, new Map(entries.map((entry) => [entry.name, entry])));
  }

  get(mountId: string, directory: MountPath): ReadonlyMap<string, MountEntry> | undefined {
    return this.mounts.get(mountId)?.get(directory);
  }

  has(mountId: string, directory: MountPath): boolean {
    return this.mounts.get(mountId)?.has(directory) ?? false;
  }

  directories(mountId: string): MountPath[] {
    return [...(this.mounts.get(mountId)?.keys() ?? [])];
  }

  /** A directory that is gone, and everything cached below it. */
  drop(mountId: string, directory: MountPath): void {
    const directories = this.mounts.get(mountId);
    if (directories === undefined) return;
    for (const key of [...directories.keys()]) if (directory === '' || key === directory || key.startsWith(`${directory}/`)) directories.delete(key);
  }

  clear(mountId: string): void {
    this.mounts.delete(mountId);
  }
}
