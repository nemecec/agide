import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export type FsKind = 'file' | 'directory' | 'symlink' | 'other';

export interface FsStat {
  readonly kind: FsKind;
  readonly size: number;
  readonly mode: number;
}

/** The file system as the copy engine uses it. Reads never write; writes keep to the modes the caller gives. */
export interface CopyFs {
  /** The entry itself; a symbolic link reports `symlink`. Undefined when nothing exists. */
  lstat(path: string): FsStat | undefined;
  /** The entry a symbolic link leads to. Undefined when nothing exists there. */
  stat(path: string): FsStat | undefined;
  /** The real path with the case of the names on disk. Undefined when nothing exists there. */
  realpath(path: string): string | undefined;
  /** Names in the directory; empty when it cannot be read. */
  readdir(path: string): string[];
  /** Undefined when the file cannot be read. */
  readFile(path: string): Buffer | undefined;
  /** Creates the directory and missing parents with mode 0700. */
  ensureDir(path: string): void;
  /** Creates the file and fails with `false` when the path exists already (also as a link). */
  writeNew(path: string, data: Buffer, mode: number): boolean;
  /** Writes next to the target and renames over it, so a reader never sees a partial file. */
  writeReplace(path: string, data: Buffer, mode: number): void;
}

const kindOf = (stats: Stats): FsKind => (stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'other');
const toStat = (stats: Stats): FsStat => ({ kind: kindOf(stats), size: stats.size, mode: stats.mode });

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written === 0) throw new Error('Write made no progress.');
    offset += written;
  }
}

export const nodeCopyFs: CopyFs = {
  lstat(path) {
    try {
      return toStat(lstatSync(path));
    } catch {
      return undefined;
    }
  },
  stat(path) {
    try {
      return toStat(statSync(path));
    } catch {
      return undefined;
    }
  },
  realpath(path) {
    try {
      return realpathSync.native(path);
    } catch {
      return undefined;
    }
  },
  readdir(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  readFile(path) {
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  },
  ensureDir(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  },
  writeNew(path, data, mode) {
    const tmp = join(dirname(path), `copy-${randomBytes(12).toString('hex')}.tmp`);
    const fd = openSync(tmp, 'wx', mode);
    try {
      try {
        writeAll(fd, data);
      } finally { closeSync(fd); }
      chmodSync(tmp, mode);
      // link is the atomic no-replace publication available in Node on supported platforms.
      try {
        try { linkSync(tmp, path); }
        catch (error) {
          if (!['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          copyFileSync(tmp, path, constants.COPYFILE_EXCL);
        }
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
      return true;
    } finally { unlinkSync(tmp); }
  },
  writeReplace(path, data, mode) {
    const tmp = join(dirname(path), `${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(tmp, 'wx', mode);
    try {
      writeAll(fd, data);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      unlinkSync(tmp);
      throw error;
    }
    closeSync(fd);
    try {
      chmodSync(tmp, mode);
      renameSync(tmp, path);
    } catch (error) {
      unlinkSync(tmp);
      throw error;
    }
  },
};
