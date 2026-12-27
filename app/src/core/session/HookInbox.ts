import { closeSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openDirectory, type HeldDirectory } from '../claudefs/directories';
import { hostPath, readRegularAt } from '../profile/fsio';
import { HOOK_FILE_SUFFIX } from './hooks';

const directories = new Map<string, HeldDirectory>();

/** The inboxes of a profile lie in one directory of its data directory: the user may reach that one through a link, and nothing below it is a link. */
const openInbox = (dir: string, create = false): HeldDirectory => openDirectory(resolve(dir), create, dirname(dirname(resolve(dir))));

/** Runs through the directory that a running session holds; the inbox of an ended one is opened for the call. */
export function withInboxDirectory<T>(dir: string, read: (path: string, directory: HeldDirectory) => T): T | undefined {
  const held = directories.get(hostPath(dir));
  if (held) return through(held, read);
  let directory;
  try { directory = openInbox(dir); } catch { return undefined; }
  try { return through(directory, read); } finally { closeSync(directory.fd); }
}

function through<T>(directory: HeldDirectory, read: (path: string, directory: HeldDirectory) => T): T {
  const path = directory.path;
  const result = read(path, directory);
  if (directory.path !== path) throw new Error('Directory unavailable.');
  return result;
}

/** Reads bounded regular payloads through the directory held from the launch to the last drain. */
export class HookInbox {
  private timer: NodeJS.Timeout | undefined;
  private readonly directory: HeldDirectory;
  private readonly skipped = new Set<string>();
  private released = false;

  constructor(private readonly dir: string, private readonly onRecord: (record: unknown) => void, intervalMs = 50) {
    this.directory = openInbox(dir, true);
    directories.set(hostPath(dir), this.directory);
    this.clear();
    this.timer = setInterval(() => this.drain(), intervalMs);
    this.timer.unref();
  }

  drain(): void {
    if (this.released) return;
    let files: { name: string; mtime: bigint }[];
    try {
      const names = readdirSync(this.directory.path).filter(name => name.endsWith(HOOK_FILE_SUFFIX) && !this.skipped.has(name));
      const path = this.directory.path;
      files = names.map(name => ({ name, mtime: mtimeOf(join(path, name)) }))
        .sort((a, b) => a.mtime === b.mtime ? a.name.localeCompare(b.name) : a.mtime < b.mtime ? -1 : 1);
    } catch { return; }
    for (const { name } of files) {
      let read;
      try { read = through(this.directory, path => readRegularAt(path, name, 16 * 1024 * 1024)); }
      catch { return; }
      this.remove(name);
      if (read) this.deliver(read.bytes.toString('utf8'));
      // A record can end the session: its last drain has read the rest and closed the directory.
      if (this.released) return;
    }
  }

  /** The session ended: the last drain, then the directory is closed. Its files stay for the readers of the snapshot. */
  stop(): void {
    this.end(false);
  }

  /** The launch failed: nothing of the inbox stays. */
  dispose(): void {
    this.end(true);
  }

  private end(remove: boolean): void {
    if (this.released) return;
    clearInterval(this.timer);
    try {
      this.drain();
    } finally {
      if (!this.released) this.release(remove);
    }
  }

  private release(remove: boolean): void {
    if (remove) this.clear();
    this.released = true;
    if (directories.get(hostPath(this.dir)) === this.directory) directories.delete(hostPath(this.dir));
    closeSync(this.directory.fd);
    if (remove) try { rmdirSync(this.dir); } catch { /* A replaced or nonempty directory stays. */ }
  }

  private remove(name: string): void {
    try { unlinkSync(join(this.directory.path, name)); }
    catch { this.skipped.add(name); }
  }

  private clear(): void {
    try { for (const name of readdirSync(this.directory.path)) this.remove(name); }
    catch { /* The directory may have been removed. */ }
  }

  private deliver(text: string): void {
    if (!text.trim()) return;
    let record: unknown;
    try { record = JSON.parse(text); } catch { return; }
    this.onRecord(record);
  }
}

function mtimeOf(path: string): bigint {
  try { return lstatSync(path, { bigint: true }).mtimeNs; } catch { return 0n; }
}
