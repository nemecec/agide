import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { openDirectory, openIn } from '../claudefs/directories';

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
    const bytes = Buffer.from(content);
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written === 0) throw new Error('File write made no progress.');
      offset += written;
    }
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
  /** A malformed byte reads as U+FFFD. Without this the file is unreadable. */
  readonly replaceMalformed?: boolean;
}

function readOwnRegularBytes(path: string, maxBytes: number): Buffer | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (typeof process.getuid === 'function' && info.uid !== process.getuid())) return undefined;
    return readRegularDescriptor(fd, maxBytes, false, info).bytes;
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
    return new TextDecoder('utf-8', { fatal: limits.replaceMalformed !== true, ignoreBOM: true }).decode(bytes);
  } catch {
    return limits.reportInvalidEncoding ? null : undefined;
  }
}

/** Blocks the thread for a short time. Used before Electron's `ready`, where nothing else can run. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The system aliases are outside the directories an agent can replace. */
export function hostPath(path: string): string {
  const absolute = resolve(path);
  return process.platform === 'darwin' ? absolute.replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1') : absolute;
}

/** Links on the way to `root` are followed and links below it are not; without a `root` no link is followed. */
export function openRegularFile(path: string, root?: string): number {
  const directory = root === undefined ? openDirectory(dirname(hostPath(path)), false, '/', false) : openDirectory(dirname(resolve(path)), false, resolve(root), false);
  try { return openRegularAt(directory, basename(path)); }
  finally { closeSync(directory.fd); }
}

/** The directory must be held by the caller; name is a single directory entry. */
export function openRegularAt(directory: { readonly path: string }, name: string): number {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) throw new Error('Invalid file name.');
  const fd = openIn(directory, name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw new Error('File unavailable.');
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

export function readRegularDescriptor(fd: number, maxBytes: number, tail = false, info: Stats = fstatSync(fd)): { bytes: Buffer; size: number; mtimeMs: number } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid read limit.');
  if (!tail && info.size > maxBytes) throw new Error('File exceeds read limit.');
  const start = tail ? Math.max(0, info.size - maxBytes) : 0;
  const readLimit = tail ? Math.min(info.size, maxBytes) : maxBytes + 1;
  let bytes = Buffer.allocUnsafe(Math.min(info.size + 1, readLimit));
  let used = 0;
  while (used < readLimit) {
    if (used === bytes.length) {
      const larger = Buffer.allocUnsafe(Math.min(bytes.length * 2, readLimit));
      bytes.copy(larger);
      bytes = larger;
    }
    const count = readSync(fd, bytes, used, bytes.length - used, start + used);
    if (count === 0) break;
    used += count;
  }
  if (used > maxBytes) throw new Error('File exceeds read limit.');
  return { bytes: bytes.subarray(0, used), size: info.size, mtimeMs: info.mtimeMs };
}

export function readRegularFile(path: string, maxBytes: number, tail = false, root?: string): ReturnType<typeof readRegularDescriptor> | undefined {
  try {
    const fd = openRegularFile(path, root);
    try { return readRegularDescriptor(fd, maxBytes, tail); }
    finally { closeSync(fd); }
  } catch { return undefined; }
}

export function readRegularAt(directory: string | { readonly path: string }, name: string, maxBytes: number): ReturnType<typeof readRegularDescriptor> | undefined {
  try {
    const fd = openRegularAt(typeof directory === 'string' ? { path: directory } : directory, name);
    try { return readRegularDescriptor(fd, maxBytes); }
    finally { closeSync(fd); }
  } catch { return undefined; }
}
