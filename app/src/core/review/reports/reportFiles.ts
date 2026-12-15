import { constants as fsConstants, type BigIntStats, type Dir } from 'node:fs';
import { lstat, open, opendir, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { compileGlob } from '../rules/glob';
import type { ReportLimits } from './limits';
import { ReadStopped, ReportRefused } from './refusal';

/** The file system calls of the walk, the checked open and the removal; the tests pass a double to place a swap, a device or a failure. */
export interface ReportFs {
  open(path: string, flags: number): Promise<FileHandle>;
  opendir(path: string): Promise<Dir>;
  lstat(path: string): Promise<BigIntStats>;
  realpath(path: string): Promise<string>;
  /** Removes the name; a link is removed and not what it leads to. */
  unlink(path: string): Promise<void>;
}

export const nodeReportFs: ReportFs = {
  open: (path, flags) => open(path, flags),
  opendir: (path) => opendir(path),
  lstat: (path) => lstat(path, { bigint: true }),
  realpath: (path) => realpath(path),
  unlink: (path) => unlink(path),
};

/** A directory that report globs start in: the checkout, or the temporary directory of the run for a `$TMPDIR/` glob. */
export interface ReportRoot {
  readonly path: string;
  /** The resolved path; a file is read only when its resolved path lies below it. */
  readonly real: string;
  readonly device: bigint;
}

export interface ReportRoots {
  readonly checkout: ReportRoot | undefined;
  readonly temp: ReportRoot | undefined;
}

export interface ReportFile {
  readonly root: ReportRoot;
  readonly absolute: string;
}

export interface FoundFiles {
  readonly files: readonly ReportFile[];
  /** The limit that ended the search early, as app text; null when the search ran to its end. */
  readonly cut: string | null;
}

export const TEMP_PREFIX = '$TMPDIR/';

const READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const META = /[*?{}]/;
const CHUNK_BYTES = 64 * 1024;

async function rootOf(fs: ReportFs, path: string): Promise<ReportRoot | undefined> {
  try {
    const info = await fs.lstat(path);
    if (!info.isDirectory()) return undefined;
    return { path, real: await fs.realpath(path), device: info.dev };
  } catch {
    return undefined;
  }
}

export async function resolveRoots(fs: ReportFs, checkout: string, tempDirectory: string): Promise<ReportRoots> {
  return { checkout: await rootOf(fs, checkout), temp: await rootOf(fs, tempDirectory) };
}

type Segment = { readonly deep: true } | { readonly deep: false; readonly matches: RegExp };

interface Pattern {
  readonly root: ReportRoot;
  /** Matches the path of a file relative to the root. */
  readonly regex: RegExp;
  /** The leading directories of the glob that hold no wildcard: the walk starts below them. */
  readonly literal: readonly string[];
  readonly segments: readonly Segment[];
}

/** The parts of a glob split at the slashes outside braces. */
function topLevelParts(glob: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at];
    if (char === '{') depth += 1;
    else if (char === '}' && depth > 0) depth -= 1;
    else if (char === '/' && depth === 0) {
      parts.push(glob.slice(from, at));
      from = at + 1;
    }
  }
  parts.push(glob.slice(from));
  return parts.filter((part) => part !== '');
}

/**
 * A glob is anchored at its root: a glob of one segment, such as `junit.xml`, names the files of the root, and only a glob
 * with a double star segment reaches every depth, so that the directories of a project (`node_modules`, `target`) are
 * walked only when a glob says so.
 */
function patternOf(roots: ReportRoots, source: string): Pattern | undefined {
  const temp = source.startsWith(TEMP_PREFIX);
  const root = temp ? roots.temp : roots.checkout;
  const glob = (temp ? source.slice(TEMP_PREFIX.length) : source).replace(/^\.\//, '');
  if (root === undefined || glob === '') return undefined;
  const parts = topLevelParts(glob);
  if (parts.includes('..')) return undefined;
  let literal = 0;
  while (literal < parts.length - 1 && !META.test(parts[literal]!)) literal += 1;
  const segments = parts.slice(literal).map((part): Segment => (part.includes('**') || part.includes('/') ? { deep: true } : { deep: false, matches: compileGlob(part) }));
  return { root, regex: compileGlob(`/${glob}`), literal: parts.slice(0, literal), segments };
}

/** The positions of the pattern that a path can be at, counting a deep segment that matches no directory at all. */
function withSkips(segments: readonly Segment[], reach: ReadonlySet<number>): Set<number> {
  const all = new Set(reach);
  for (const index of all) if (segments[index]?.deep === true) all.add(index + 1);
  return all;
}

/** The positions after one more directory name; empty when no file below can match. */
function advance(segments: readonly Segment[], reach: ReadonlySet<number>, name: string): Set<number> {
  const next = new Set<number>();
  for (const index of withSkips(segments, reach)) {
    const segment = segments[index];
    if (segment === undefined) continue;
    if (segment.deep) next.add(index);
    else if (segment.matches.test(name)) next.add(index + 1);
  }
  return next;
}

const canHoldMatch = (segments: readonly Segment[], reach: ReadonlySet<number>): boolean => [...withSkips(segments, reach)].some((index) => index < segments.length);

const byName = (a: { readonly name: string }, b: { readonly name: string }): number => (a.name < b.name ? -1 : 1);

interface Walk {
  readonly fs: ReportFs;
  readonly limits: ReportLimits;
  readonly stop: () => string | null;
  /** Called for each file that a glob matches, with its path relative to the root. */
  readonly matched: (root: ReportRoot, absolute: string, relative: string) => Promise<void> | void;
  /** Called for a directory of a glob that cannot be examined or listed, with the error; the walk goes on without what lies below it. */
  readonly unreachable: (error: unknown) => void;
  entries: number;
  /** A limit that ended the search. */
  cut: string | null;
  /** A directory that the glob could match lay below the depth limit; the search goes on beside it. */
  tooDeep: boolean;
}

const CUT = {
  entries: 'the search for report files reached its entry limit',
  depth: 'the search for report files reached its depth limit',
  files: 'more report files matched than the limit allows',
} as const;

const REMOVAL = {
  moved: 'a directory of a report glob changed while the report files were removed',
  failed: 'a report file could not be removed',
  unreachable: 'a directory of a report glob could not be listed, so that report files below it may remain',
} as const;

/** The directory that the literal part of a glob names, when every step of it is a real directory and not a link. */
async function startOf(walk: Walk, pattern: Pattern): Promise<string | undefined> {
  let path = pattern.root.path;
  for (const part of pattern.literal) {
    path = join(path, part);
    const info = await walk.fs.lstat(path).catch((error: unknown) => (walk.unreachable(error), undefined));
    if (info === undefined || !info.isDirectory()) return undefined;
  }
  return path;
}

async function walkPattern(walk: Walk, pattern: Pattern): Promise<void> {
  if (pattern.literal.length > walk.limits.walkDepth) {
    walk.tooDeep = true;
    return;
  }
  const start = await startOf(walk, pattern);
  if (start === undefined) return;
  const pending: { readonly path: string; readonly relative: string; readonly depth: number; readonly reach: ReadonlySet<number> }[] = [
    { path: start, relative: pattern.literal.join('/'), depth: pattern.literal.length, reach: new Set([0]) },
  ];
  while (pending.length > 0 && walk.cut === null) {
    const directory = pending.pop()!;
    walk.cut = walk.stop();
    if (walk.cut !== null) return;
    const subdirectories: typeof pending = [];
    for (const entry of await listing(walk, directory.path)) {
      const relative = directory.relative === '' ? entry.name : `${directory.relative}/${entry.name}`;
      if (!entry.isDirectory()) {
        if (pattern.regex.test(relative)) await walk.matched(pattern.root, join(directory.path, entry.name), relative);
        continue;
      }
      const reach = advance(pattern.segments, directory.reach, entry.name);
      if (!canHoldMatch(pattern.segments, reach)) continue;
      if (directory.depth + 1 > walk.limits.walkDepth) walk.tooDeep = true;
      else subdirectories.push({ path: join(directory.path, entry.name), relative, depth: directory.depth + 1, reach });
    }
    pending.push(...subdirectories.reverse());
  }
}

/** The entries of one directory by name, counted against the entry limit; fewer than all of them once the limit is reached. */
async function listing(walk: Walk, path: string): Promise<{ readonly name: string; isDirectory(): boolean }[]> {
  const entries: { readonly name: string; isDirectory(): boolean }[] = [];
  try {
    for await (const entry of await walk.fs.opendir(path)) {
      walk.entries += 1;
      if (walk.entries > walk.limits.walkEntries) {
        walk.cut ??= CUT.entries;
        break;
      }
      entries.push(entry);
    }
  } catch (error) {
    // A directory that cannot be listed holds no report for the walk; the entries listed so far stay.
    walk.unreachable(error);
  }
  return entries.sort(byName);
}

async function walkGlobs(walk: Walk, roots: ReportRoots, globs: readonly string[]): Promise<void> {
  for (const glob of globs) {
    if (walk.cut !== null) return;
    const pattern = patternOf(roots, glob);
    if (pattern !== undefined) await walkPattern(walk, pattern);
  }
}

/** The limit that ended a walk, as app text; null when it ran to its end. */
const cutOf = (walk: Walk): string | null => walk.cut ?? (walk.tooDeep ? CUT.depth : null);

/**
 * The files that the globs match below the checkout or the temporary directory. The walk starts at the literal directory
 * part of a glob, enters only directories the glob can match, and never follows a link: a link is a candidate when
 * its name matches and is refused later by the checked open. `stop` names a reason to end the search early.
 */
export async function findReportFiles(fs: ReportFs, roots: ReportRoots, globs: readonly string[], limits: ReportLimits, stop: () => string | null): Promise<FoundFiles> {
  const files = new Map<string, ReportFile>();
  const walk: Walk = {
    fs,
    limits,
    stop,
    entries: 0,
    cut: null,
    tooDeep: false,
    unreachable: () => undefined,
    matched: (root, absolute) => {
      if (files.has(absolute)) return;
      if (files.size >= limits.files) walk.cut ??= CUT.files;
      else files.set(absolute, { root, absolute });
    },
  };
  await walkGlobs(walk, roots, globs);
  return { files: [...files.values()], cut: cutOf(walk) };
}

export interface RemovedReports {
  /** The files and links that were unlinked. */
  readonly removed: number;
  /** False when a limit ended the walk or a matching path could not be removed: a report may be left in place, so the reports of the run must not be read. */
  readonly complete: boolean;
  /** The first limit or failure that made the removal incomplete, as app text; null when complete. */
  readonly reason: string | null;
}

/**
 * Removes the files that the globs match, with the walk, the roots and the rules about links of `findReportFiles`: a link
 * at a matching path is unlinked and never what it leads to. Only the limits on entries, depth and time apply, not the
 * limit on files. A limit that ends the walk, a directory that differs from the one the walk listed, and a file that cannot
 * be removed leave the result incomplete, so that a caller can refuse to read the reports of that run.
 */
export async function removeReportFiles(fs: ReportFs, roots: ReportRoots, globs: readonly string[], limits: ReportLimits, stop: () => string | null): Promise<RemovedReports> {
  let removed = 0;
  let failure: string | null = null;
  const walk: Walk = {
    fs,
    limits,
    stop,
    entries: 0,
    cut: null,
    tooDeep: false,
    unreachable: (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= REMOVAL.unreachable;
    },
    matched: async (root, absolute, relative) => {
      const outcome = await unlinkChecked(fs, root, absolute, relative);
      if (outcome === 'removed') removed += 1;
      else if (outcome !== 'gone') failure ??= outcome.failure;
    },
  };
  await walkGlobs(walk, roots, globs);
  const reason = cutOf(walk) ?? failure;
  return { removed, complete: reason === null, reason };
}

type Unlinked = 'removed' | 'gone' | { readonly failure: string };

/**
 * Unlinks one file after its directory has been resolved again: the directory must be the one the walk listed, so that a
 * directory swapped for a link after the listing does not lead the unlink to a file outside the root. The last step of
 * the path is never followed.
 */
async function unlinkChecked(fs: ReportFs, root: ReportRoot, absolute: string, relative: string): Promise<Unlinked> {
  const directory = await fs.realpath(dirname(absolute)).catch(() => undefined);
  if (directory !== join(root.real, dirname(relative))) return { failure: REMOVAL.moved };
  try {
    await fs.unlink(absolute);
    return 'removed';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : { failure: REMOVAL.failed };
  }
}

const inside = (path: string, root: string): boolean => path.startsWith(root.endsWith(sep) ? root : root + sep);

const sameFile = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;

export interface OpenedReport {
  readonly handle: FileHandle;
  readonly size: number;
}

/**
 * The checked open: `O_NOFOLLOW` and `O_NONBLOCK`, then the descriptor must show a regular file with one link on the
 * device of its root and within the size limit, and a second resolve of the path must lie below the root and name the
 * same device and inode. A parent directory swapped for a link after the walk is caught by the second resolve.
 * Throws `ReportRefused` for a file that breaks a rule; the caller closes the handle of a returned file.
 */
export async function openReportFile(fs: ReportFs, file: ReportFile, limits: ReportLimits): Promise<OpenedReport> {
  let handle: FileHandle;
  try {
    handle = await fs.open(file.absolute, READ_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ReportRefused(code === 'ELOOP' ? 'a report file is a link' : 'a report file could not be opened');
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new ReportRefused('a report file is not a regular file');
    if (info.nlink !== 1n) throw new ReportRefused('a report file has more than one hard link');
    if (info.dev !== file.root.device) throw new ReportRefused('a report file is on another device');
    if (info.size > BigInt(limits.fileBytes)) throw new ReportRefused('a report file is over the size limit');
    const real = await fs.realpath(file.absolute).catch(() => undefined);
    if (real === undefined || !inside(real, file.root.real)) throw new ReportRefused('a report file lies outside the directory it belongs to');
    const again = await fs.lstat(real).catch(() => undefined);
    if (again === undefined || !sameFile(info, again)) throw new ReportRefused('a report file changed between two looks at it');
    return { handle, size: Number(info.size) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * The chunks of an opened report. More bytes than `maxBytes` (a file that grows while it is read) end it with the error
 * of `over`, which refuses the file by default; a reason from `stop` ends the whole read.
 */
export async function* readChunks(handle: FileHandle, maxBytes: number, stop: () => string | null, over: () => Error = () => new ReportRefused('a report file is over the size limit')): AsyncGenerator<Uint8Array> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let total = 0;
  for (;;) {
    const reason = stop();
    if (reason !== null) throw new ReadStopped(reason);
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null);
    if (bytesRead === 0) return;
    total += bytesRead;
    if (total > maxBytes) throw over();
    yield buffer.subarray(0, bytesRead);
  }
}
