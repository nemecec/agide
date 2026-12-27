import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, lstatSync, realpathSync, type BigIntStats, type Dirent, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isHiddenName, joinMountPath, mountPathSegments } from './pathRules';
import { isInside } from './refusedRoots';
import type { FileStamp, GuardOptions, MountEntry, MountFs, MountPath, MountRoot, Refusal, RootIdentity } from './types';

/**
 * The named points between two file system calls of a checked read or listing, where a swapped parent directory could slip
 * in. `read:` steps run for `readText` and for the read of the file a write replaces.
 */
export type GuardStep =
  | 'read:resolved'
  | 'read:resolved-again'
  | 'read:identity-checked'
  | 'read:after-read'
  | 'list:resolved'
  | 'list:stat-before'
  | 'list:read'
  | 'list:resolved-again'
  | 'list:identity-checked';

/**
 * Seams for the tests of the races of 0044 section 4.9. Each runs at the named moment of one operation, synchronously, so
 * a test can swap a path for a link at exactly that point. Only tests pass them; the app passes none.
 */
export interface GuardHooks {
  /** Runs at each named step with the real path the operation checks. Used only by tests. */
  readonly between?: (step: GuardStep, real: string) => void;
  /** `readText`: after the first resolve, before the open. */
  readonly beforeOpen?: (real: string) => void;
  /** `readText`: after the open and the `fstat`, before the second resolve. */
  readonly beforeSecondResolve?: (real: string) => void;
  /** `list`: after the entries were read, before the second resolve. */
  readonly beforeListChecked?: (real: string) => void;
  /** `writeText`: after the temporary file was written, before the directory is resolved again. */
  readonly afterTemporaryFile?: (temporary: string) => void;
  /** `writeText`: after the last check, right before the `rename`. */
  readonly beforeRename?: (temporary: string, target: string) => void;
  /** `writeText`: the name of the temporary file in the directory, in place of a random one. */
  readonly temporaryName?: (target: string) => string;
}

/** A write whose `rename` landed somewhere other than the checked path; the file at `actual` was replaced. */
export class GuardRaceError extends Error {
  constructor(
    readonly checked: string,
    readonly actual: string,
  ) {
    super(`the write was checked for ${checked} and landed at ${actual}`);
    this.name = 'GuardRaceError';
  }
}

const READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const WRITE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
const READ_CHUNK_BYTES = 64 * 1024;
/** How often a file that changes under the read is read, and the pause before the next read: a save in place ends in that time. */
const READ_ATTEMPTS = 3;
const READ_PAUSE_MS = 20;
const LIST_PARALLEL = 64;

/** How many entries of a listing get their `lstat`: the app passes the listing limit of its settings. */
export interface GuardListing {
  /** The visible entries, in the order the service shows them, that get size, time and link target; the rest only their type. */
  readonly detailedEntries?: () => number;
}

type CheckedRead = ({ readonly ok: true; readonly real: string; readonly opened: BigIntStats } & FileStamp) | { readonly ok: false; readonly reason: Refusal };

const refuse = (reason: Refusal): { readonly ok: false; readonly reason: Refusal } => ({ ok: false, reason });
const errnoOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
const sameFile = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;
/** The same text in both states. A file that another program replaces by a rename loses a link, which changes its change time and not its text. */
const sameState = (a: BigIntStats, b: BigIntStats): boolean => a.size === b.size && a.mtimeNs === b.mtimeNs && (a.ctimeNs === b.ctimeNs || a.nlink !== b.nlink);
/** `lstat` that answers `undefined` for a path that is gone, so a race is a refusal and never a thrown error. */
const lstatOf = (path: string): Promise<BigIntStats | undefined> => lstat(path, { bigint: true }).catch(() => undefined);
const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** A half of a surrogate pair: UTF-8 cannot hold it, so the file would not have the text that was given. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function opensAs(name: string): NonNullable<MountEntry['opensAs']> {
  const lower = name.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown') ? 'markdown' : lower.endsWith('.txt') ? 'text' : 'other';
}

/** The errors of opening a path that was checked a moment ago: the path changed in between. */
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
/** The errors of a place the app may not change. */
const NOT_WRITABLE = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * The path guard of 0044 section 4.9 over Node's file system (probe P52). Every path is relative to the mount root and is
 * checked lexically, resolved with `realpathSync.native`, held inside the real root, and typed with `lstat` before any
 * content is read or written. A read opens the file with `O_NOFOLLOW` and `O_NONBLOCK`, compares the descriptor with a second
 * resolve of the path and reads only then. A write goes through a temporary file in the target's real directory and a
 * `rename`. Node has no `openat` or `renameat` and cannot ask a descriptor for its path, so a parent directory swapped for a
 * link and back between two calls is narrowed, not closed: a read and a listing compare the identity of the path before the
 * open, after the second resolve and after the read, and resolve once more after each comparison, so the swap has to land
 * between each pair of calls; a write that lands outside is reported (section 7).
 */
export class NodePathGuard implements MountFs {
  constructor(
    private readonly hooks: GuardHooks = {},
    private readonly listing: GuardListing = {},
  ) {}

  resolve(root: MountRoot, path: MountPath, options: GuardOptions = {}): ReturnType<MountFs['resolve']> {
    const parsed = mountPathSegments(path);
    if (!parsed.ok) return refuse(parsed.reason);
    if (!root.showHidden && parsed.segments.some(isHiddenName)) return refuse('hidden');
    const rootStat = lstatQuiet(root.realPath);
    if (rootStat === undefined) return refuse('missing');
    // A file root is replaced by every atomic save, so only a directory root has an identity to hold.
    if (rootStat.isSymbolicLink() || (rootStat.isDirectory() && (rootStat.dev !== root.device || rootStat.ino !== root.inode))) return refuse('changed');
    let real: string;
    try {
      real = realpathSync.native(parsed.segments.length === 0 ? root.realPath : join(root.realPath, ...parsed.segments));
    } catch {
      return refuse('missing');
    }
    if (!isInside(real, root.realPath)) return refuse('leaves_mount');
    if (!root.showHidden && real.slice(root.realPath.length).split('/').some((part) => part !== '' && isHiddenName(part))) return refuse('hidden');
    const info = lstatQuiet(real);
    if (info === undefined) return refuse('missing');
    if (info.isDirectory()) return { ok: true, real, kind: 'directory' };
    if (!info.isFile()) return refuse('not_regular');
    if (options.agent === true && info.nlink > 1) return refuse('hard_link');
    return { ok: true, real, kind: 'file' };
  }

  async identity(path: string): Promise<RootIdentity | undefined> {
    try {
      const real = await realpath(path);
      const info = await stat(real);
      if (!info.isDirectory() && !info.isFile()) return undefined;
      return { realPath: real, device: Number(info.dev), inode: Number(info.ino), kind: info.isDirectory() ? 'directory' : 'file' };
    } catch {
      return undefined;
    }
  }

  async readText(root: MountRoot, path: MountPath, maxBytes: number, options: GuardOptions = {}): ReturnType<MountFs['readText']> {
    const read = await this.checkedRead(root, path, maxBytes, options);
    if (!read.ok) return read;
    return { ok: true, text: read.text, sha256: read.sha256, size: read.size, mtimeMs: read.mtimeMs };
  }

  /**
   * The checked open of P52 with the narrowing of the parent swap; also answers the real path and the `fstat` of the descriptor
   * that was read. The text is one state of the file: a read during which the size or a time changed goes again. A file that
   * only grows during every read, such as a log, gives the start that the last two reads agree on, up to its last whole
   * character; its `fstat` is the one before that text was read, so a write that replaces a longer file is a conflict.
   */
  private async checkedRead(
    root: MountRoot,
    path: MountPath,
    maxBytes: number,
    options: GuardOptions,
  ): Promise<CheckedRead> {
    const resolved = this.resolve(root, path, options);
    if (!resolved.ok) return resolved;
    if (resolved.kind !== 'file') return refuse('not_regular');
    this.hooks.between?.('read:resolved', resolved.real);
    const before = await lstatOf(resolved.real);
    if (before === undefined) return refuse('changed');
    this.hooks.beforeOpen?.(resolved.real);
    let handle;
    try {
      handle = await open(resolved.real, READ_FLAGS);
    } catch (error) {
      const code = errnoOf(error);
      return refuse(code !== undefined && GONE.has(code) ? 'changed' : 'not_regular');
    }
    try {
      let opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) return refuse('not_regular');
      if (!sameFile(before, opened)) return refuse('changed');
      this.hooks.beforeSecondResolve?.(resolved.real);
      const checked = await this.stillThere(root, path, options, resolved.real, opened);
      if (checked !== undefined) return checked;
      let earlier: { readonly opened: BigIntStats; readonly bytes: Buffer } | undefined;
      let grows = true;
      for (let attempt = 1; ; attempt += 1) {
        if (opened.size > BigInt(maxBytes)) return refuse('too_large');
        const bytes = await readAll(handle, maxBytes);
        if (bytes === undefined) return refuse('too_large');
        this.hooks.between?.('read:after-read', resolved.real);
        const after = await this.stillThere(root, path, options, resolved.real, opened);
        if (after !== undefined) return after;
        const finished = await handle.stat({ bigint: true });
        if (sameState(opened, finished)) return textRead(resolved.real, opened, bytes);
        if (earlier !== undefined && !bytes.subarray(0, earlier.bytes.length).equals(earlier.bytes)) grows = false;
        if (attempt === READ_ATTEMPTS) {
          if (!grows || earlier === undefined) return refuse('changed');
          return textRead(resolved.real, earlier.opened, bytes.length > earlier.bytes.length ? wholeCharacters(earlier.bytes) : earlier.bytes);
        }
        earlier = { opened, bytes };
        await delay(READ_PAUSE_MS);
        opened = await handle.stat({ bigint: true });
      }
    } finally {
      await handle.close();
    }
  }

  /**
   * The path still resolves to `real` and names the descriptor's file. The `lstat` follows a parent that is a link at that
   * moment, so the path is resolved once more after it: a swap has to fall between each pair of calls to pass.
   */
  private async stillThere(root: MountRoot, path: MountPath, options: GuardOptions, real: string, opened: BigIntStats): Promise<{ readonly ok: false; readonly reason: Refusal } | undefined> {
    const again = this.resolve(root, path, options);
    if (!again.ok) return again.reason === 'missing' ? refuse('changed') : again;
    if (again.real !== real) return refuse('changed');
    this.hooks.between?.('read:resolved-again', real);
    const current = await lstatOf(real);
    if (current === undefined || !sameFile(opened, current)) return refuse('changed');
    this.hooks.between?.('read:identity-checked', real);
    if (safeRealpath(real) !== real) return refuse('changed');
    return undefined;
  }

  async writeText(
    root: MountRoot,
    path: MountPath,
    text: string,
    expectedSha256: string | null,
    maxBytes: number,
    confirm?: () => void,
  ): ReturnType<MountFs['writeText']> {
    if (text.includes('\u0000') || LONE_SURROGATE.test(text)) return refuse('binary');
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > maxBytes) return refuse('too_large');
    const parsed = mountPathSegments(path);
    if (!parsed.ok) return refuse(parsed.reason);
    if (parsed.segments.length === 0 && expectedSha256 === null) return { ok: false, reason: 'conflict' };
    const target = await this.writeTarget(root, path, parsed.segments, expectedSha256, maxBytes);
    if ('reason' in target) return { ok: false, reason: target.reason };
    return this.replace(target, bytes, confirm);
  }

  async list(root: MountRoot, path: MountPath): ReturnType<MountFs['list']> {
    const resolved = this.resolve(root, path);
    if (!resolved.ok) return resolved;
    if (resolved.kind !== 'directory') return refuse('not_regular');
    const real = resolved.real;
    this.hooks.between?.('list:resolved', real);
    const before = await lstatOf(real);
    if (before === undefined || !before.isDirectory()) return refuse('changed');
    this.hooks.between?.('list:stat-before', real);
    let dirents: Dirent[];
    try {
      dirents = await readdir(real, { withFileTypes: true });
    } catch (error) {
      const code = errnoOf(error);
      return refuse(code !== undefined && GONE.has(code) ? 'changed' : 'not_regular');
    }
    this.hooks.between?.('list:read', real);
    const read = await lstatOf(real);
    if (read === undefined || !sameFile(before, read)) return refuse('changed');
    const parsed = mountPathSegments(path);
    const directory = parsed.ok ? parsed.segments.join('/') : path;
    const detailed = await this.detailed(root, directory, real, dirents);
    const entries: MountEntry[] = [];
    for (const dirent of dirents) {
      if (!detailed.has(dirent.name)) entries.push(typeOnly(directory, dirent));
      else {
        const entry = detailed.get(dirent.name);
        if (entry !== undefined) entries.push(entry);
      }
    }
    this.hooks.beforeListChecked?.(real);
    const again = this.resolve(root, path);
    if (!again.ok || again.real !== real) return refuse('changed');
    this.hooks.between?.('list:resolved-again', real);
    const after = await lstatOf(real);
    if (after === undefined || !sameFile(before, after)) return refuse('changed');
    this.hooks.between?.('list:identity-checked', real);
    if (safeRealpath(real) !== real) return refuse('changed');
    return { ok: true, entries };
  }

  /**
   * `lstat` and the link target for every entry, or with a listing limit for the entries the service shows first
   * (directories, then names) up to the limit; a name hidden by its own spelling is not shown then, so it is skipped. An
   * entry that vanished in between maps to `undefined`.
   */
  private async detailed(root: MountRoot, directory: MountPath, real: string, dirents: readonly Dirent[]): Promise<Map<string, MountEntry | undefined>> {
    const limit = this.listing.detailedEntries?.();
    const candidates = limit === undefined ? dirents : dirents.filter((dirent) => root.showHidden || !isHiddenName(dirent.name)).sort(listingOrder);
    const detailed = new Map<string, MountEntry | undefined>();
    let visible = 0;
    for (let start = 0; start < candidates.length && (limit === undefined || visible < limit); ) {
      const batch = candidates.slice(start, start + Math.min(LIST_PARALLEL, limit === undefined ? LIST_PARALLEL : limit - visible));
      start += batch.length;
      const described = await Promise.all(batch.map((dirent) => this.entryOf(root, joinMountPath(directory, dirent.name), real, dirent.name)));
      batch.forEach((dirent, index) => {
        const entry = described[index];
        detailed.set(dirent.name, entry);
        if (entry !== undefined && (root.showHidden || !entry.hidden)) visible += 1;
      });
    }
    return detailed;
  }

  private async entryOf(root: MountRoot, path: MountPath, directory: string, name: string): Promise<MountEntry | undefined> {
    const location = join(directory, name);
    let info: Stats;
    try {
      info = await lstat(location);
    } catch {
      return undefined;
    }
    const hidden = isHiddenName(name);
    if (info.isDirectory()) return { name, path, type: 'directory', hidden };
    if (info.isFile()) return { name, path, type: 'file', size: info.size, mtimeMs: info.mtimeMs, hidden, opensAs: opensAs(name) };
    if (!info.isSymbolicLink()) return { name, path, type: 'other', hidden };
    let real: string;
    try {
      real = await realpath(location);
    } catch {
      return { name, path, type: 'link', hidden, link: 'dangling' };
    }
    if (!isInside(real, root.realPath)) return { name, path, type: 'link', hidden, link: 'outside' };
    const below = real.slice(root.realPath.length).split('/').some((part) => part !== '' && isHiddenName(part));
    return { name, path, type: 'link', hidden: hidden || below, link: 'inside' };
  }

  /** Where a write goes: the real path of an existing file whose hash matches, or the place of a new file; else the refusal. */
  private async writeTarget(
    root: MountRoot,
    path: MountPath,
    segments: readonly string[],
    expectedSha256: string | null,
    maxBytes: number,
  ): Promise<{ readonly real: string; readonly original: BigIntStats | undefined } | { readonly reason: Refusal | 'conflict' }> {
    const existing = this.resolve(root, path);
    if (existing.ok) {
      if (existing.kind !== 'file') return { reason: 'not_regular' };
      if (expectedSha256 === null) return { reason: 'conflict' };
      const current = await this.checkedRead(root, path, maxBytes, {});
      if (!current.ok) return { reason: current.reason };
      if (current.sha256 !== expectedSha256) return { reason: 'conflict' };
      // The identity, time and size of the file that was hashed: the `fstat` of the descriptor it was read from.
      return { real: current.real, original: current.opened };
    }
    if (existing.reason !== 'missing' || expectedSha256 !== null || segments.length === 0) return { reason: existing.reason };
    const parent = this.resolve(root, segments.slice(0, -1).join('/'));
    if (!parent.ok) return { reason: parent.reason };
    if (parent.kind !== 'directory') return { reason: 'not_regular' };
    const real = join(parent.real, segments.at(-1) as string);
    // A link that dangles stands there: the guard does not replace it.
    return (await lstatOf(real)) === undefined ? { real, original: undefined } : { reason: 'missing' };
  }

  /** Temporary file, the checks of section 4.9, `rename`, and the check of where the file landed. */
  private async replace(target: { readonly real: string; readonly original: BigIntStats | undefined }, bytes: Buffer, confirm?: () => void): ReturnType<MountFs['writeText']> {
    const directory = dirname(target.real);
    const temporary = join(directory, this.hooks.temporaryName?.(target.real) ?? `.${basename(target.real).slice(0, 60)}.${randomBytes(6).toString('hex')}.tmp`);
    let handle;
    try {
      handle = await open(temporary, WRITE_FLAGS, 0o666);
    } catch (error) {
      const code = errnoOf(error);
      if (code !== undefined && NOT_WRITABLE.has(code)) return refuse('read_only');
      if (code !== undefined && GONE.has(code)) return refuse('changed');
      throw error;
    }
    let written: BigIntStats;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      if (target.original !== undefined) await handle.chmod(Number(target.original.mode & 0o7777n));
      written = await handle.stat({ bigint: true });
    } catch (error) {
      await handle.close();
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await handle.close();
    const abandon = async (reason: Refusal | 'conflict'): Promise<{ readonly ok: false; readonly reason: Refusal | 'conflict' }> => {
      await unlink(temporary).catch(() => undefined);
      return { ok: false, reason };
    };
    this.hooks.afterTemporaryFile?.(temporary);
    const stillThere = await lstatOf(temporary);
    if (stillThere === undefined || !sameFile(stillThere, written) || safeRealpath(directory) !== directory) return abandon('changed');
    const present = await lstatOf(target.real);
    if (target.original === undefined ? present !== undefined : present === undefined || !sameFile(present, target.original) || present.mtimeNs !== target.original.mtimeNs || present.size !== target.original.size) {
      return abandon('conflict');
    }
    this.hooks.beforeRename?.(temporary, target.real);
    try {
      confirm?.();
      await rename(temporary, target.real);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      const code = errnoOf(error);
      if (code !== undefined && NOT_WRITABLE.has(code)) return refuse('read_only');
      if (code !== undefined && GONE.has(code)) return refuse('changed');
      throw error;
    }
    const landedAt = safeRealpath(target.real);
    const landed = landedAt === undefined ? undefined : await lstatOf(landedAt);
    if (landedAt !== target.real || landed === undefined || !sameFile(landed, written)) {
      throw new GuardRaceError(target.real, landedAt ?? 'a path that no longer resolves');
    }
    return { ok: true, sha256: sha256Of(bytes) };
  }
}

/** The order the service shows a listing in: directories first, then by name. */
function listingOrder(a: Dirent, b: Dirent): number {
  const aDir = a.isDirectory() ? 0 : 1;
  const bDir = b.isDirectory() ? 0 : 1;
  return aDir - bDir || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** An entry past the listing limit: its type from the directory, without size, time or link target. */
function typeOnly(directory: MountPath, dirent: Dirent): MountEntry {
  const path = joinMountPath(directory, dirent.name);
  const hidden = isHiddenName(dirent.name);
  if (dirent.isDirectory()) return { name: dirent.name, path, type: 'directory', hidden };
  if (dirent.isFile()) return { name: dirent.name, path, type: 'file', hidden, opensAs: opensAs(dirent.name) };
  return { name: dirent.name, path, type: dirent.isSymbolicLink() ? 'link' : 'other', hidden };
}

/** `lstatSync` that answers `undefined` for any failure, as a link loop that appeared since the resolve. */
function lstatQuiet(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** The answer of a checked read: the text of `bytes`, with the time of the file in the state `opened`. */
function textRead(real: string, opened: BigIntStats, bytes: Buffer): CheckedRead {
  const text = decode(bytes);
  if (text === undefined) return refuse('binary');
  return { ok: true, real, opened, text, sha256: sha256Of(bytes), size: bytes.length, mtimeMs: millisecondsOf(opened.mtimeNs) };
}

/** The number that `Stats.mtimeMs` has for the same time: the seconds and the rest are converted apart, as a double does not hold all nanoseconds. */
const millisecondsOf = (ns: bigint): number => Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;

/** `bytes` without the first bytes of a character at the end: a program that writes a log in blocks can end one inside a character. */
function wholeCharacters(bytes: Buffer): Buffer {
  let start = bytes.length - 1;
  while (start > bytes.length - 4 && start > 0 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
  const first = bytes[start] ?? 0;
  const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  return start + length > bytes.length ? bytes.subarray(0, start) : bytes;
}

/** Reads the descriptor from its start to its end; `undefined` when it holds more than `maxBytes`. */
async function readAll(handle: Awaited<ReturnType<typeof open>>, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - total + 1));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return undefined;
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Text is valid UTF-8 without a NUL byte (P52 decides from the first 8 KB; the whole file is held to the rule a write keeps, so
 * a file that opens can be saved). The byte order mark stays in the text, so a save keeps it.
 */
function decode(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}
