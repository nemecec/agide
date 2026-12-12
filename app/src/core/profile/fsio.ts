import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

/** Creates the directory and its parents, then sets the mode of the last one: `mkdir` obeys the umask. */
export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: DIR_MODE });
  chmodSync(path, DIR_MODE);
}

/** Writes a temporary file next to the target with mode 0600, syncs it and renames it over the target. */
export function writeFileAtomic(path: string, content: string): void {
  const tmp = join(dirname(path), `${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', FILE_MODE);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(tmp);
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(tmp, path);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

export interface ReadLimits {
  readonly maxBytes: number;
}

function readOwnRegularBytes(path: string, maxBytes: number): Buffer | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) return undefined;
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return undefined;
    const readLimit = maxBytes + 1;
    let bytes = Buffer.allocUnsafe(info.size + 1);
    let used = 0;
    while (used < readLimit) {
      if (used === bytes.length) {
        const larger = Buffer.allocUnsafe(Math.min(bytes.length * 2, readLimit));
        bytes.copy(larger);
        bytes = larger;
      }
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    return used > maxBytes ? undefined : bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

/** An unreadable file gives undefined. Callers that distinguish malformed UTF-8 can request null for it. */
export function readOwnRegularFile(path: string, limits: ReadLimits & { reportInvalidEncoding?: false }): string | undefined;
export function readOwnRegularFile(path: string, limits: ReadLimits & { reportInvalidEncoding?: boolean }): string | null | undefined;
export function readOwnRegularFile(path: string, limits: ReadLimits & { reportInvalidEncoding?: boolean }): string | null | undefined {
  let bytes;
  try {
    bytes = readOwnRegularBytes(path, limits.maxBytes);
  } catch {
    return undefined;
  }
  if (bytes === undefined) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return limits.reportInvalidEncoding ? null : undefined;
  }
}

/** Blocks the thread for a short time. Used before Electron's `ready`, where nothing else can run. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
