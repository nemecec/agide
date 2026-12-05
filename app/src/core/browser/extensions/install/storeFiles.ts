import { constants } from 'node:fs';
import { chmod, lstat, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ExtensionError } from '../types';
import { fileTreeHash, folderTreeHash, type FileRoot } from '../treeHash';

/** Files of the extension store on disk: removal of read-only trees, locking, and the hash of a stored folder. */

export interface FolderLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
}

/** The limits of an import: 4,000 files and 300 MB. */
export const IMPORT_LIMITS: FolderLimits = { maxFiles: 4000, maxBytes: 300 * 1024 * 1024 };

/** A folder of an extension is at most this many levels deep. */
export const MAX_FOLDER_DEPTH = 32;

/** Control characters in a name could make two folders give the same lines of a tree hash. */
export const HAS_CONTROL_CHARACTER = /\p{Cc}/u;

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The device and the inode of a file: what makes it the same file when it is looked at again. */
export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export const sameFile = (a: FileIdentity, b: FileIdentity): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * The bytes of a regular file of at most `maxBytes`, or `undefined` for a file that is something else, is larger, is not the file
 * `expected` names, or does not hold the number of bytes its size said. The file is opened without following a link and without
 * blocking, so a link or a FIFO that took the place of a file since the caller looked at it is not read. At most one byte more than
 * the size that the open file reports is read, so a file that grows or lies about its size cannot make the read unbounded.
 */
export async function readRegularFile(path: string, maxBytes: number, expected?: FileIdentity): Promise<Buffer | undefined> {
  const handle = await open(path, READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes || (expected !== undefined && !sameFile(stat, expected))) return undefined;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length === stat.size ? buffer.subarray(0, length) : undefined;
  } finally {
    await handle.close();
  }
}

/** Removes a tree whose directories may be read-only. A link is removed and never followed. A path that is not there is not an error. */
export async function removeTree(path: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isDirectory()) {
    await unlink(path);
    return;
  }
  await chmod(path, 0o700);
  for (const name of await readdir(path)) await removeTree(join(path, name));
  await rmdir(path);
}

/** Marks the files of a folder 0444 and its directories, the folder itself included, 0555. The folder holds regular files and directories only. */
export async function lockFolder(root: string): Promise<void> {
  const lock = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await lock(path);
      else if (entry.isFile()) await chmod(path, 0o444);
    }
    await chmod(directory, 0o555);
  };
  await lock(root);
}

/**
 * The tree hash of the folder as it is on disk now, over every regular file it holds; the record's hash was made over the same
 * set. `undefined` when the folder is missing or is a link, when it holds anything that is not a regular file or a directory, a name
 * that `folderTreeHash` refuses (a control character), more files or bytes than the limits or more levels than a folder has, or a
 * file that cannot be read. A folder that cannot be hashed does not match its record.
 */
export async function hashStoredFolder(root: string, limits: FolderLimits): Promise<string | undefined> {
  const roots: FileRoot[] = [];
  let bytes = 0;
  const walk = async (directory: string, prefix: string, depth: number): Promise<boolean> => {
    if (depth > MAX_FOLDER_DEPTH) return false;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!(await walk(path, relative, depth + 1))) return false;
        continue;
      }
      if (!entry.isFile()) return false;
      if (roots.length >= limits.maxFiles) return false;
      const data = await readRegularFile(path, limits.maxBytes - bytes);
      if (data === undefined) return false;
      bytes += data.length;
      roots.push({ path: relative, root: fileTreeHash(data) });
    }
    return true;
  };
  try {
    const stat = await lstat(root);
    if (!stat.isDirectory()) return undefined;
    if (!(await walk(root, '', 0))) return undefined;
    return folderTreeHash(roots);
  } catch (error) {
    if (error instanceof ExtensionError || (error as NodeJS.ErrnoException).code !== undefined) return undefined;
    throw error;
  }
}
