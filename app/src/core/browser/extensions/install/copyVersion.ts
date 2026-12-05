import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileTreeHash, isLeftOutOfCopy } from '../treeHash';
import { ExtensionError } from '../types';
import { HAS_CONTROL_CHARACTER, MAX_FOLDER_DEPTH, readRegularFile, sameFile, type FileIdentity, type FolderLimits } from './storeFiles';
import { MAX_VERIFIED_CONTENTS_BYTES } from './verifiedContents';

export interface CopiedVersion {
  /** The bytes of every file that was copied, by relative path. */
  readonly files: ReadonlyMap<string, Buffer>;
  /** The tree hash root of each copied file. */
  readonly roots: ReadonlyMap<string, Buffer>;
  /** The size of the copied files. */
  readonly bytes: number;
  /** The bytes of `_metadata/verified_contents.json`, which is read for the check and not copied. */
  readonly verifiedContents: Buffer | undefined;
}

const VERIFIED_CONTENTS = '_metadata/verified_contents.json';
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** A folder of the walk: where it is, the identity it had when the walk entered it, and its name in the refusals (`.` for the version folder). */
interface Folder {
  readonly path: string;
  readonly entered: FileIdentity;
  readonly label: string;
}

const refuse = (reason: string, message: string): ExtensionError => new ExtensionError('refused', message, reason);
const named = (relative: string): string => JSON.stringify(relative);
const changedFolder = (folder: Folder): ExtensionError => refuse('changed', `${named(folder.label)} changed while the folder was read.`);
const notTheFile = (relative: string): string => `${named(relative)} is not a regular file, or it changed while it was read.`;

/** The code of a system error that says the name is a link: `O_NOFOLLOW` refuses one that took the place of a file. */
const isLinkError = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ELOOP';

/** The code of a system error that says the path is not there, or leads through something that is not a folder. */
const isGone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Runs `work` on the entry `relative` and turns a failure into a refusal. `gone` is the refusal for a path that is not there. */
async function reading<T>(relative: string, work: () => Promise<T>, gone?: () => ExtensionError): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isLinkError(error)) throw refuse('not_regular', `${named(relative)} is not a regular file.`);
    if (gone !== undefined && isGone(error)) throw gone();
    throw refuse('unreadable', `${named(relative)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
}

/**
 * The checked copy of a Chrome version folder into `staging`, which exists and is the user's alone. The whole folder is walked and
 * each entry must be a regular file or a directory, so a link, device or FIFO refuses the import, also among the files that the
 * copy leaves out and in `_metadata`. Names hold no control character, the tree is at most `MAX_FOLDER_DEPTH` levels deep, and
 * at most `maxFiles` files and `maxBytes` bytes are copied (the files that are left out do not count, but a folder with more than
 * four times `maxFiles` entries is refused). Source maps, `_metadata` and a `manifest.fingerprint` at the top are left out
 * (`isLeftOutOfCopy`) and not read, except `_metadata/verified_contents.json`, which is read for the check. Files are created with
 * `O_EXCL`, so two names that the volume reads as one refuse the import.
 *
 * A path is followed through its folders, so a folder that is swapped for a link while the walk runs could lead it outside the
 * version folder. Each folder is therefore looked at again after it is listed and again after each of its files is read, and must
 * be the folder (same device and inode, still a directory) that the walk entered; a file is opened without following a link and
 * must have the device and inode that the walk saw for it. A refusal for an entry that is gone, at the look at it or at its open,
 * names the folder and not the entry, whose name may come from a listing of another folder. Node has no `openat`, so a folder that is swapped for a link and put back
 * around one read is not seen: such a swap can bring the bytes of a file outside the version folder into memory and into the
 * staging folder, which belongs to the same user. The hashes of the copy are taken from the bytes that were read, so the approval
 * stays bound to them, and foreign bytes can reach an approved row only through a record of the files that lists their hash. Every
 * refusal is an `ExtensionError('refused')` with a reason; the caller removes `staging` after one.
 */
export async function copyVersionFolder(source: string, staging: string, limits: FolderLimits): Promise<CopiedVersion> {
  const files = new Map<string, Buffer>();
  const roots = new Map<string, Buffer>();
  let bytes = 0;
  let visited = 0;
  let verifiedContents: Buffer | undefined;
  const maxVisited = limits.maxFiles * 4;

  /** The look at a path of `folder`, the folder itself or an entry of it. A path that is gone says that the folder changed. */
  const lookAt = async (folder: Folder, path: string): Promise<Stats> => {
    try {
      return await lstat(path);
    } catch (error) {
      if (isGone(error)) throw changedFolder(folder);
      throw refuse('unreadable', `${named(folder.label)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
  };

  const stillEntered = async (folder: Folder): Promise<void> => {
    const now = await lookAt(folder, folder.path);
    if (!now.isDirectory() || !sameFile(now, folder.entered)) throw changedFolder(folder);
  };

  /** The bytes of a file of `folder`. They are used only when the folder is still the one that was entered after the read. */
  const readFrom = async (folder: Folder, relative: string, from: string, stat: Stats, maxBytes: number): Promise<Buffer> => {
    const data = await reading(relative, () => readRegularFile(from, maxBytes, stat), () => changedFolder(folder));
    if (data === undefined) throw refuse('not_regular', notTheFile(relative));
    await stillEntered(folder);
    return data;
  };

  const copyFile = async (folder: Folder, relative: string, from: string, stat: Stats): Promise<void> => {
    if (files.size >= limits.maxFiles || stat.size > limits.maxBytes - bytes) throw refuse('too_large', 'The folder is larger than Agide imports.');
    const data = await readFrom(folder, relative, from, stat, limits.maxBytes - bytes);
    const target = join(staging, relative);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    let handle;
    try {
      handle = await open(target, WRITE_FLAGS, 0o444);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' || isLinkError(error)) throw refuse('path', `${named(relative)} has the same name as another file once the volume reads names alike.`);
      throw error;
    }
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    bytes += data.length;
    files.set(relative, data);
    roots.set(relative, fileTreeHash(data));
  };

  const walk = async (directory: string, entered: FileIdentity, prefix: string, depth: number): Promise<void> => {
    const folder: Folder = { path: directory, entered, label: prefix === '' ? '.' : prefix };
    const entries = await reading(folder.label, () => readdir(directory, { withFileTypes: true }));
    await stillEntered(folder);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const from = join(directory, entry.name);
      const stat = await lookAt(folder, from);
      if (stat.isDirectory()) {
        if (depth + 1 > MAX_FOLDER_DEPTH) throw refuse('path', `${named(relative)} is nested deeper than an extension is.`);
        await walk(from, stat, relative, depth + 1);
        continue;
      }
      if (!stat.isFile()) throw refuse('not_regular', `${named(relative)} is not a regular file.`);
      visited += 1;
      if (visited > maxVisited) throw refuse('too_large', 'The folder is larger than Agide imports.');
      if (HAS_CONTROL_CHARACTER.test(entry.name)) throw refuse('path', `${named(relative)} has a control character in its name.`);
      if (relative === VERIFIED_CONTENTS) {
        if (stat.size > MAX_VERIFIED_CONTENTS_BYTES) throw refuse('too_large', `${named(relative)} is larger than Agide reads.`);
        verifiedContents = await readFrom(folder, relative, from, stat, MAX_VERIFIED_CONTENTS_BYTES);
        continue;
      }
      if (isLeftOutOfCopy(relative)) continue;
      await copyFile(folder, relative, from, stat);
    }
  };

  const root = await reading('.', () => lstat(source));
  if (!root.isDirectory()) throw refuse('not_regular', 'The version folder is not a folder.');
  await walk(source, root, '', 0);
  return { files, roots, bytes, verifiedContents };
}
