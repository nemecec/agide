import { createHash, randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, open, readdir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { refusedFileNoteTarget, type RefusedRootsLayout } from '../mounts/refusedRoots';
import { NOTE_BODY_MAX, type FileRefusal, type NoteFiles, type NoteFileStamp, type TrustedFileIdentity } from './types';

/**
 * The file side of file-backed notes on the real file system (0044 sections 4.7 and 4.9). A save writes a temporary file
 * with `O_CREAT`, `O_EXCL` and `O_NOFOLLOW` in the target's real directory and renames it over the target, so a link at
 * the target is replaced and never written through. A read follows the stored path's real location, refuses the places
 * that file notes may not use, opens with `O_NOFOLLOW` and `O_NONBLOCK`, and takes regular files of valid UTF-8 only.
 * Node has no `openat` or `renameat`: the directory is resolved again right before the `rename`, and the inode that landed
 * is compared with the temporary file's after it. A byte order mark belongs to the file and not to the text of the note: a
 * read leaves it out, and a save of the note's own file writes it again.
 *
 * A read that is given the identity the note stored (`trusted`) refuses a regular file with more than one hard link unless
 * it is that file: a hard link to a file that a sandbox denies would otherwise bring that file's text into the note and to
 * agents. Protected places are compared without regard to case, since the volumes of a Mac are case-insensitive by default;
 * a name that exists is taken in the spelling the directory lists.
 */

export interface NodeNoteFilesOptions {
  /** The places file notes may not use, read afresh at each use. */
  readonly layout: () => RefusedRootsLayout;
  /** The largest file a note reads, in bytes. */
  readonly maxBytes?: number;
  /** Test seam: run after preparation, before the final target checks. */
  readonly beforeRename?: () => void | Promise<void>;
}

const MAX_BYTES = NOTE_BODY_MAX * 4;
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const absent = (error: unknown): boolean => codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR';
const stampOf = (text: string, stat: Stats): NoteFileStamp => ({ sha256: sha256(text), size: Buffer.byteLength(text), mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino });
const fold = (path: string): string => path.normalize('NFC').toLowerCase();
const refused = (refusal: FileRefusal): { ok: false; reason: 'refused'; refusal: FileRefusal } => ({ ok: false, reason: 'refused', refusal });

const kindRefusal = (stat: Stats): FileRefusal | undefined => {
  if (stat.isFile()) return undefined;
  if (stat.isDirectory()) return 'directory';
  if (stat.isFIFO()) return 'pipe';
  if (stat.isCharacterDevice() || stat.isBlockDevice()) return 'device';
  return 'not_regular';
};

/** The spelling of `name` that `directory` lists: the name itself when listed, else the one entry that differs in case only. */
async function nameOnDisk(directory: string, name: string): Promise<string> {
  const entries = await readdir(directory).catch(() => [] as string[]);
  if (entries.includes(name)) return name;
  const same = entries.filter((entry) => fold(entry) === fold(name));
  return same.length === 1 ? (same[0] as string) : name;
}

export class NodeNoteFiles implements NoteFiles {
  constructor(private readonly options: NodeNoteFilesOptions) {}

  async write(path: string, text: string, options: { overwrite: boolean; expected?: NoteFileStamp }): ReturnType<NoteFiles['write']> {
    if (!isAbsolute(path) || path.includes('\u0000') || path.endsWith('/')) return { ok: false, reason: 'refused' };
    const directory = await realpath(dirname(path)).catch(() => undefined);
    if (directory === undefined) return this.writeUnlocked(path, text, options);
    const key = fold(join(directory, await nameOnDisk(directory, basename(path))));
    const previous = NodeNoteFiles.writes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    NodeNoteFiles.writes.set(key, pending);
    await previous;
    try {
      return await this.writeUnlocked(path, text, options);
    } finally {
      release();
      if (NodeNoteFiles.writes.get(key) === pending) NodeNoteFiles.writes.delete(key);
    }
  }

  private static readonly writes = new Map<string, Promise<void>>();

  private async writeUnlocked(path: string, text: string, options: { overwrite: boolean; expected?: NoteFileStamp }): ReturnType<NoteFiles['write']> {
    const name = basename(path);
    if (!isAbsolute(path) || path.includes('\u0000') || name === '' || name === '.' || name === '..' || path.endsWith('/')) return { ok: false, reason: 'refused' };
    const directory = dirname(path);
    let realDirectory: string;
    try {
      realDirectory = await realpath(directory);
    } catch (error) {
      if (absent(error)) return { ok: false, reason: 'missing' };
      throw error;
    }
    if (this.protectedTarget(join(realDirectory, name))) return refused('protected');
    const lstatOf = (entry: string): Promise<Stats | undefined> => lstat(entry).catch((error: unknown) => (absent(error) ? undefined : Promise.reject(error)));
    const listed = (await lstatOf(join(realDirectory, name))) === undefined ? name : await nameOnDisk(realDirectory, name);
    const target = join(realDirectory, listed);
    if (this.protectedTarget(target)) return refused('protected');
    return this.replace(target, directory, realDirectory, listed, text, options);
  }

  private async replace(target: string, directory: string, realDirectory: string, listed: string, text: string, options: { overwrite: boolean; expected?: NoteFileStamp }): ReturnType<NoteFiles['write']> {
    const existing = await lstat(target).catch((error: unknown) => absent(error) ? undefined : Promise.reject(error));
    const checked = options.expected === undefined ? undefined : await lstat(target, { bigint: true }).catch((error: unknown) => absent(error) ? undefined : Promise.reject(error));
    if (existing && !existing.isFile() && !existing.isSymbolicLink()) return refused(kindRefusal(existing) ?? 'not_regular');
    let content = text;
    if (options.expected !== undefined) {
      if (!existing) return { ok: false, reason: 'missing' };
      if (!existing.isFile()) return refused('link');
      const current = await this.read(target, { trusted: { dev: options.expected.dev, ino: options.expected.ino } });
      if (!current.ok) return current.refusal === undefined ? { ok: false, reason: current.reason } : { ok: false, reason: current.reason, refusal: current.refusal };
      const expected = options.expected;
      if (current.stamp.sha256 !== expected.sha256 || current.stamp.size !== expected.size || current.stamp.mtimeMs !== expected.mtimeMs) return { ok: false, reason: 'conflict' };
      // Only the mark makes the file longer than its text.
      if (current.stamp.size > Buffer.byteLength(current.text)) content = `\uFEFF${text}`;
    } else if (existing && !options.overwrite) return { ok: false, reason: 'exists' };

    const temporary = join(realDirectory, `.${listed}.${randomBytes(6).toString('hex')}.tmp`);
    const mode = existing?.isFile() ? existing.mode & 0o777 : 0o666;
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
    try {
      await handle.writeFile(content, 'utf8');
      if (existing?.isFile()) await handle.chmod(existing.mode & 0o7777);
      await handle.sync();
      const written = await handle.stat();
      await handle.close();
      await this.options.beforeRename?.();
      if ((await realpath(directory).catch(() => undefined)) !== realDirectory) {
        await unlink(temporary).catch(() => undefined);
        return refused('unstable');
      }
      if (options.expected !== undefined) {
        const latest = await lstat(target, { bigint: true }).catch((error: unknown) => absent(error) ? undefined : Promise.reject(error));
        if (!latest || !checked || latest.dev !== checked.dev || latest.ino !== checked.ino || latest.size !== checked.size || latest.mtimeNs !== checked.mtimeNs) {
          await unlink(temporary);
          return { ok: false, reason: latest ? 'conflict' : 'missing' };
        }
        // An edit can keep the size and the time.
        const current = await this.read(target, { trusted: options.expected });
        if (!current.ok) {
          await unlink(temporary);
          return current.refusal === undefined ? { ok: false, reason: current.reason } : { ok: false, reason: current.reason, refusal: current.refusal };
        }
        if (current.stamp.sha256 !== options.expected.sha256) {
          await unlink(temporary);
          return { ok: false, reason: 'conflict' };
        }
      }
      if (options.overwrite || options.expected !== undefined) await rename(temporary, target);
      else {
        try {
          await link(temporary, target);
        } finally {
          await unlink(temporary).catch(() => undefined);
        }
      }
      const landed = await lstat(target);
      if (landed.ino !== written.ino || landed.dev !== written.dev) throw new Error(`the file of the note was written to ${target}, which is not the file that was checked; the directory was replaced while the file was written`);
      return { ok: true, realPath: target, stamp: stampOf(content, landed) };
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      if (codeOf(error) === 'EEXIST') return { ok: false, reason: 'exists' };
      if (codeOf(error) === 'EACCES' || codeOf(error) === 'EPERM' || codeOf(error) === 'EROFS') return refused('unreadable');
      throw error;
    }
  }

  /** Whether the layout protects `target`, compared without regard to case (a different spelling of a protected name is the same file on a case-insensitive volume). */
  private protectedTarget(target: string): boolean {
    const layout = this.options.layout();
    const folded = { home: fold(layout.home), protectedPaths: layout.protectedPaths.map(fold), fileNoteDirs: layout.fileNoteDirs.map(fold) };
    return refusedFileNoteTarget(fold(target), folded) !== undefined;
  }

  async read(path: string, options: { readonly trusted?: TrustedFileIdentity } = {}): ReturnType<NoteFiles['read']> {
    if (!isAbsolute(path) || path.includes('\u0000')) return { ok: false, reason: 'refused' };
    let real: string;
    try {
      real = await realpath(path);
    } catch (error) {
      if (absent(error)) return { ok: false, reason: 'missing' };
      throw error;
    }
    if (this.protectedTarget(real)) return refused('protected');
    let handle: FileHandle;
    try {
      handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (absent(error)) return { ok: false, reason: 'missing' };
      if (codeOf(error) === 'ELOOP') return refused('link');
      if (codeOf(error) === 'EACCES' || codeOf(error) === 'EPERM') return refused('unreadable');
      if (codeOf(error) === 'EISDIR') return refused('directory');
      throw error;
    }
    try {
      const stat = await handle.stat();
      const kind = kindRefusal(stat);
      if (kind !== undefined) return refused(kind);
      if (stat.size > (this.options.maxBytes ?? MAX_BYTES)) return refused('too_large');
      const trusted = options.trusted;
      if (trusted !== undefined && stat.nlink > 1 && !(stat.dev === trusted.dev && stat.ino === trusted.ino)) return refused('hard_link');
      const bytes = Buffer.alloc(stat.size);
      let filled = 0;
      while (filled < bytes.length) {
        const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const again = await realpath(path).catch(() => undefined);
      const named = await lstat(real).catch(() => undefined);
      if (again !== real || named === undefined || named.ino !== stat.ino || named.dev !== stat.dev) return refused('unstable');
      const content = bytes.subarray(0, filled);
      if (content.includes(0)) return refused('binary');
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(content);
      } catch {
        return refused('not_utf8');
      }
      if (text.length > NOTE_BODY_MAX) return refused('too_large');
      // A path that differs from its real path in case only is the file itself on a case-insensitive volume, unless it is a link.
      const sameEntry = real !== path && fold(real) === fold(path) && !(await lstat(path).then((entry) => entry.isSymbolicLink(), () => true));
      return { ok: true, text, realPath: sameEntry ? path : real, stamp: { sha256: sha256(content), size: content.length, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino } };
    } finally {
      await handle.close();
    }
  }
}
