import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { openDirectory } from '../claudefs/directories';

export type AppendFailure = 'missing' | 'linked' | 'not_regular' | 'unreadable' | 'truncated';
export interface AppendedLines {
  status: 'ok';
  lines: string[];
  offset: number;
  readEnd: number;
  size: number;
  mtimeMs: number;
  tail: Buffer;
  bytes: Buffer;
  identity: string;
  before: string;
  fingerprint: string;
}

export function resolveTranscriptPath(path: string): string | undefined {
  if (!isAbsolute(path) || normalize(path) !== path) return;
  const parent = dirname(path);
  const project = basename(parent) === 'subagents' ? dirname(dirname(parent)) : parent;
  try { return join(realpathSync(project), relative(project, path)); } catch { return; }
}

export function checkTranscriptParent(path: string, anchor: string): AppendFailure | undefined {
  if (!isAbsolute(anchor) || normalize(anchor) !== anchor || !isAbsolute(path) || normalize(path) !== path) return 'unreadable';
  const suffix = relative(anchor, path);
  if (!suffix || suffix === '..' || suffix.startsWith('../')) return 'unreadable';
  let directory = anchor;
  try {
    for (const component of suffix.split('/').slice(0, -1)) {
      directory = join(directory, component);
      const entry = lstatSync(directory, { throwIfNoEntry: false });
      if (!entry) return 'missing';
      if (entry.isSymbolicLink()) return 'linked';
      if (!entry.isDirectory()) return 'not_regular';
    }
  } catch { return 'unreadable'; }
}

interface ReadBudget { remaining: number }

/** The bytes before the start of a read that tell whether the file is the one of the read before. */
export const CHECKPOINT_BYTES = 256;

export function readAppendedFrom(path: string, offset: number | 'tail', maxBytes: number, anchor?: string, checkpoint = false, budget?: ReadBudget) {
  if (anchor !== undefined) {
    const failure = checkTranscriptParent(path, anchor);
    if (failure) return { status: failure };
    return readTranscriptRange(path, offset, maxBytes, checkpoint, budget, true);
  }
  const resolved = resolveTranscriptPath(path);
  return resolved ? readTranscriptRange(resolved, offset, maxBytes, checkpoint, budget) : { status: 'missing' as const };
}

export function readTranscriptRange(path: string, startAt: number | 'tail', maxBytes: number, checkpoint = false, budget?: ReadBudget, requireSingleLink = false): AppendedLines | { status: AppendFailure } {
  if ((startAt !== 'tail' && (!Number.isSafeInteger(startAt) || startAt < 0)) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return { status: 'unreadable' };
  let parent: ReturnType<typeof openDirectory> | undefined;
  let fd: number | undefined;
  try {
    parent = openDirectory(dirname(path));
    const name = join(parent.path, basename(path));
    const entry = lstatSync(name, { throwIfNoEntry: false });
    if (!entry) return { status: 'missing' };
    if (entry.isSymbolicLink()) return { status: 'linked' };
    if (!entry.isFile()) return { status: 'not_regular' };
    fd = openSync(name, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return { status: 'unreadable' };
    if (requireSingleLink && stat.nlink !== 1) return { status: 'unreadable' };
    const offset = startAt === 'tail' ? Math.max(0, stat.size - maxBytes) : startAt;
    if (stat.size < offset) return { status: 'truncated' };
    const prefix = checkpoint ? Math.min(CHECKPOINT_BYTES, offset) : 0;
    const available = budget ? budget.remaining - prefix : maxBytes;
    if (available < 0 || (available === 0 && stat.size > offset)) return { status: 'unreadable' };
    const length = Math.min(maxBytes, available, stat.size - offset);
    const data = Buffer.alloc(prefix + length);
    let filled = 0;
    while (filled < data.length) {
      const n = readSync(fd, data, filled, data.length - filled, offset - prefix + filled);
      if (!n) return { status: 'truncated' };
      filled += n;
      if (budget) budget.remaining -= n;
    }
    const current = lstatSync(name, { throwIfNoEntry: false });
    if (current?.isSymbolicLink()) return { status: 'linked' };
    if (!current || current.dev !== stat.dev || current.ino !== stat.ino) return { status: 'unreadable' };
    const bytes = data.subarray(prefix);
    const lines: string[] = [];
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      lines.push(bytes.toString('utf8', start, end));
      start = end + 1;
    }
    const hash = (end: number) => checkpoint ? createHash('sha256').update(data.subarray(Math.max(0, end - CHECKPOINT_BYTES), end)).digest('hex').slice(0, 32) : '';
    return { status: 'ok', lines, offset: offset + start, readEnd: offset + bytes.length, bytes,
      size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), tail: bytes.subarray(start), identity: stat.dev + ':' + stat.ino,
      before: hash(prefix), fingerprint: hash(prefix + start) };
  } catch {
    return { status: 'unreadable' };
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (parent) closeSync(parent.fd);
  }
}
