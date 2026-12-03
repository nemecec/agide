import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MountFixture } from './mountServiceContract';

/**
 * The layout of a mount test on the real disk, below one temporary directory of its own. Every path it returns is a real path
 * (`/var` is `/private/var` on macOS), as the contract suite compares them. `dispose` removes the whole directory.
 */
export class NodeMountFixture implements MountFixture {
  readonly base = realpathSync.native(mkdtempSync(join(tmpdir(), 'agide-mounts-')));
  private count = 0;
  private readonly removedInodes = new Set<number>();

  /**
   * Node has no `mkfifo`, and the scan of host-side process starts (`hostToolsGuard.test.ts`) lists no program for a file that
   * is not a test, so the test file that needs FIFOs passes the function that makes one.
   */
  constructor(private readonly options: { readonly makeFifo?: (path: string) => void } = {}) {}

  root(name: string): string {
    this.count += 1;
    const path = join(this.base, `vault-${String(this.count)}-${name}`);
    mkdirSync(path);
    return path;
  }

  dir(path: string): void {
    mkdirSync(path, { recursive: true });
    this.avoidReusedInode(path);
  }

  file(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }

  link(path: string, target: string): void {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  }

  hardLink(path: string, existing: string): void {
    mkdirSync(dirname(path), { recursive: true });
    linkSync(existing, path);
  }

  fifo(path: string): void {
    if (this.options.makeFifo === undefined) throw new Error('this fixture was made without a way to create a FIFO');
    mkdirSync(dirname(path), { recursive: true });
    this.options.makeFifo(path);
  }

  remove(path: string): void {
    try {
      this.removedInodes.add(statSync(path).ino);
    } catch {
      // nothing is there
    }
    rmSync(path, { recursive: true, force: true });
  }

  rename(from: string, to: string): void {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  }

  write(path: string, text: string): void {
    writeFileSync(path, text);
  }

  read(path: string): string | undefined {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    rmSync(this.base, { recursive: true, force: true });
  }

  /**
   * A directory made where another was just removed can take the old inode on some file systems (ext4 does), and then it is
   * the same directory to a check by device and inode. The tests that replace a root need a different one, so the old inode
   * is kept busy until the new directory has another.
   */
  private avoidReusedInode(path: string): void {
    const parked: string[] = [];
    for (let attempt = 0; attempt < 100 && this.removedInodes.has(statSync(path).ino); attempt += 1) {
      const aside = `${path}.parked-${String(attempt)}`;
      renameSync(path, aside);
      parked.push(aside);
      mkdirSync(path);
    }
    for (const aside of parked) rmSync(aside, { recursive: true, force: true });
  }
}
