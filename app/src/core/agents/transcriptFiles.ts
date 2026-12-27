import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { closeSync, constants, createReadStream, createWriteStream, fstatSync, lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, readSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { cutAtCharacter } from '../inbox/text';
import { contains } from '../isolation/hostLaunch';
import { openChild, openDirectory, openIn, type HeldDirectory } from '../claudefs/directories';
import { hostPath, openRegularFile, readRegularDescriptor, readRegularFile, openRegularAt } from '../profile/fsio';
import { asRecord, str } from './normalise/payload';
import { TRANSCRIPT_PAGE_SIZE, type TranscriptEntry, type TranscriptCursor } from './view';

export const VIEW_LIMIT_BYTES = 20 * 1024 * 1024;

const within = (root: string, path: string): boolean => root !== path && contains(root, path);

export interface OpenedTranscript { readonly fd: number; readonly path: string }

/**
 * The reader or copier takes ownership of this descriptor. The directory that holds a root may be behind links of the
 * user; the root and everything below it are not links. A path may name the root as given or by its resolved parent.
 */
export function openTranscript(path: string, roots: readonly string[], exactName = false): OpenedTranscript | undefined {
  const absolute = resolve(path);
  for (const root of roots.map((entry) => resolve(entry))) {
    try {
      const anchored = join(realpathSync(dirname(root)), basename(root));
      const spelled = [root, anchored].find((form) => within(form, absolute));
      if (spelled === undefined) continue;
      const directory = openDirectory(dirname(absolute), false, dirname(spelled), exactName);
      try {
        if (exactName && !readdirSync(directory.path).includes(basename(absolute))) continue;
        return { fd: openRegularAt(directory, basename(absolute)), path: join(anchored, relative(spelled, absolute)) };
      } finally { closeSync(directory.fd); }
    } catch { /* An unavailable root has no transcripts. */ }
  }
  return undefined;
}

/** Discovery only; readers use openTranscript to retain the checked descriptor. */
export function safeTranscriptPath(path: string, roots: readonly string[]): string | undefined {
  const opened = openTranscript(path, roots);
  if (!opened) return undefined;
  closeSync(opened.fd);
  return opened.path;
}

const NAME_LIMIT_BYTES = 255;

/** Hex names preserve identity on volumes that fold case. A key whose hex form is longer than a file name may be is named by its hash. */
export function transcriptCopyName(key: string): string {
  if (key === 'main') return 'session~main.jsonl.gz';
  const kind = /^[A-Za-z0-9_-]{1,128}$/.test(key) ? 'agent' : 'key';
  const name = `${kind}~${Buffer.from(key).toString('hex')}.jsonl.gz`;
  return name.length <= NAME_LIMIT_BYTES ? name : `long~${createHash('sha256').update(key).digest('hex')}.jsonl.gz`;
}

/** Validated names from profiles with earlier archive naming. */
export function transcriptCopyNames(key: string): string[] {
  const names = [transcriptCopyName(key)];
  if (/^[A-Za-z0-9_-]{1,128}$/.test(key) || /^wf:[A-Za-z0-9_-]{1,128}:[0-9]+$/.test(key)) names.push(`${key}.jsonl.gz`);
  const encoded = `key~${Buffer.from(key).toString('hex')}.jsonl.gz`;
  if (!names.includes(encoded)) names.push(encoded);
  return names;
}

export function readTranscriptFile(path: string, maxBytes: number, tail = false, roots?: readonly string[]): ReturnType<typeof readRegularDescriptor> | undefined {
  if (roots === undefined) return readRegularFile(path, maxBytes, tail);
  const opened = openTranscript(path, roots);
  if (!opened) return undefined;
  try { return readRegularDescriptor(opened.fd, maxBytes, tail); }
  catch { return undefined; }
  finally { closeSync(opened.fd); }
}

export type { TranscriptEntry, TranscriptRole } from './view';

export interface TranscriptView {
  readonly entries: readonly TranscriptEntry[];
  readonly truncated: boolean;
  readonly previous?: TranscriptCursor;
}

const RAW_LIMIT = 2000;
const clip = (text: string): string => (text.length > RAW_LIMIT ? `${cutAtCharacter(text, RAW_LIMIT)}…` : text);

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : (str(asRecord(part)?.['text']) ?? JSON.stringify(part)))).join('\n');
  return JSON.stringify(content);
}

export const TRANSCRIPT_ENTRY_LIMIT = TRANSCRIPT_PAGE_SIZE;

function blockEntry(part: unknown, type: 'user' | 'assistant'): TranscriptEntry {
  const block = asRecord(part);
  switch (block?.['type']) {
    case 'text': return { role: type, text: clip(str(block['text']) ?? '') };
    case 'tool_use': return { role: 'tool_use', text: clip(`${str(block['name']) ?? 'tool'} ${JSON.stringify(block['input'] ?? {})}`) };
    case 'tool_result': return { role: 'tool_result', text: clip(contentText(block['content'])) };
    default: return { role: 'raw', text: clip(JSON.stringify(part)) };
  }
}

function linePage(line: string, limit: number, before?: number): { entries: TranscriptEntry[]; remaining: number } {
  let entry: Record<string, unknown> | undefined;
  try { entry = asRecord(JSON.parse(line)); } catch { /* Unknown lines are shown as text. */ }
  const type = entry?.['type'];
  const message = asRecord(entry?.['message']);
  if (!entry || (type !== 'user' && type !== 'assistant') || !message) return { entries: [{ role: 'raw', text: clip(line) }], remaining: 0 };
  const content = message['content'];
  if (typeof content === 'string') return { entries: [{ role: type, text: clip(content) }], remaining: 0 };
  if (!Array.isArray(content)) return { entries: [{ role: 'raw', text: clip(line) }], remaining: 0 };
  const end = Math.min(before ?? content.length, content.length);
  const start = Math.max(0, end - limit);
  return { entries: content.slice(start, end).map(part => blockEntry(part, type)), remaining: start };
}

/** A bounded set of the final entries of a transcript line. */
export function entriesOfLine(line: string): TranscriptEntry[] {
  return linePage(line, TRANSCRIPT_ENTRY_LIMIT).entries;
}

async function transcriptWindow(fd: number, compressed: boolean, limit: number, before: number | undefined, transfer: () => void): Promise<{ bytes: Buffer; start: number }> {
  const size = fstatSync(fd).size;
  if (!compressed) {
    const end = Math.min(before ?? size, size);
    const start = Math.max(0, end - limit);
    const bytes = Buffer.alloc(end - start);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, start + read);
      if (!count) break;
      read += count;
    }
    return { bytes: bytes.subarray(0, read), start };
  }
  if (size > ARCHIVE_LIMIT_BYTES) throw new Error('Transcript exceeds copy limit.');
  const input = createReadStream('', { fd, autoClose: true, ...(size ? { start: 0, end: size - 1 } : {}) });
  transfer();
  const unzip = createGunzip();
  const chunks: Buffer[] = [];
  let retained = 0;
  let total = 0;
  let end = 0;
  const pumping = pipeline(input, unzip);
  // Observe source failures while the decompressor is being consumed.
  void pumping.catch(() => undefined);
  try {
    for await (const chunk of unzip) {
      const bytes = chunk as Buffer;
      const take = Math.max(0, Math.min(bytes.length, (before ?? Infinity) - total));
      total += bytes.length;
      if (total > ARCHIVE_LIMIT_BYTES) throw new Error('Transcript exceeds expansion limit.');
      if (!take) continue;
      chunks.push(bytes.subarray(0, take));
      retained += take;
      end += take;
      while (retained > limit && chunks.length) {
        const first = chunks[0]!;
        const drop = Math.min(retained - limit, first.length);
        if (drop === first.length) chunks.shift();
        else chunks[0] = first.subarray(drop);
        retained -= drop;
      }
    }
    await pumping;
    return { bytes: Buffer.concat(chunks, retained), start: end - retained };
  } finally { input.destroy(); unzip.destroy(); await pumping.catch(() => undefined); }
}

/** A page from the end of the file or before a cursor, with bounded bytes and entries. */
export async function readTranscript(path: string | OpenedTranscript, compressed = false, limit = VIEW_LIMIT_BYTES, before?: TranscriptCursor): Promise<TranscriptView> {
  const fd = typeof path === 'string' ? openRegularFile(path) : path.fd;
  let window: { bytes: Buffer; start: number };
  let held = true;
  try { window = await transcriptWindow(fd, compressed, Math.max(1, Math.min(limit, VIEW_LIMIT_BYTES)), before?.end, () => { held = false; }); }
  finally { if (held) closeSync(fd); }
  const { bytes, start: offset } = window;
  const entries: TranscriptEntry[] = [];
  let end = bytes.length;
  let block = before?.block;
  while (end > 0) {
    if (bytes[end - 1] === 10) { end--; continue; }
    const start = bytes.lastIndexOf(10, end - 1) + 1;
    if (start === 0 && offset > 0 && entries.length > 0) return { entries, truncated: true, previous: { end: offset + end } };
    const line = bytes.subarray(start, end).toString('utf8');
    if (line.trim() !== '') {
      const page = linePage(line, TRANSCRIPT_ENTRY_LIMIT - entries.length, block);
      entries.unshift(...page.entries);
      if (page.remaining > 0) return { entries, truncated: true, previous: { end: offset + end, block: page.remaining } };
    }
    block = undefined;
    end = start > 0 ? start - 1 : 0;
    if (entries.length >= TRANSCRIPT_ENTRY_LIMIT) break;
  }
  const previous = offset + end > 0 ? { end: offset + end } : undefined;
  return { entries, truncated: previous !== undefined, ...(previous === undefined ? {} : { previous }) };
}

const ARCHIVE_LIMIT_BYTES = 256 * 1024 * 1024;

/** The temporary names of the copies that run. Another one belongs to a copy that was cut off: one process of the app writes the archive. */
const copying = new Set<string>();
const TEMPORARY_NAME = /^tmp-[a-f0-9]{24}$/;
const COPY_NAME = /^(?:[A-Za-z0-9_-]{1,128}|(?:key|agent)~[a-f0-9]+|long~[a-f0-9]{64}|session~main|wf:[A-Za-z0-9_-]{1,128}:[0-9]+)\.jsonl\.gz$/;

/** Copies from the checked descriptor and publishes the completed gzip through its held directory. Only the way to `root` may lead through links. */
export async function archiveTranscript(source: string | OpenedTranscript, destination: string, root?: string, signal?: AbortSignal): Promise<void> {
  const fd = typeof source === 'string' ? openRegularFile(source) : source.fd;
  let held = true;
  try {
    const size = fstatSync(fd).size;
    if (size > ARCHIVE_LIMIT_BYTES) throw new Error('Transcript exceeds copy limit.');
    const directory = root === undefined ? openDirectory(dirname(hostPath(destination)), true) : openDirectory(dirname(resolve(destination)), true, resolve(root));
    const temporary = `tmp-${randomBytes(12).toString('hex')}`;
    copying.add(temporary);
    try {
      const output = openIn(directory, temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      const input = size ? createReadStream('', { fd, start: 0, end: size - 1 }) : Readable.from([]);
      if (size) held = false;
      await pipeline(input, createGzip(), createWriteStream('', { fd: output }), { signal });
      signal?.throwIfAborted();
      renameSync(join(directory.path, temporary), join(directory.path, basename(destination)));
    } finally {
      try { unlinkSync(join(directory.path, temporary)); } catch { /* The completed copy has its final name. */ }
      copying.delete(temporary);
      closeSync(directory.fd);
    }
  } finally { if (held) closeSync(fd); }
}

/**
 * Removes what cut-off copies left, the oldest copies until the rest is within the limit, and directories that hold
 * nothing. One directory at a time is open besides the archive. Returns the removed files.
 */
export function pruneArchive(archive: string, limitMb: number): string[] {
  let root: HeldDirectory;
  try { root = openDirectory(resolve(archive), false, dirname(resolve(archive))); } catch { return []; }
  const files: { directory: string; name: string; size: number; mtime: number }[] = [];
  const removed: string[] = [];
  const remove = (held: HeldDirectory, directory: string, name: string): void => {
    unlinkSync(join(held.path, name));
    removed.push(join(archive, directory, name));
  };
  /** Lists one directory; returns the names of the directories in it, and removes a session directory that holds nothing. */
  const list = (held: HeldDirectory, directory: string): string[] => {
    const nested: string[] = [];
    const entries = readdirSync(held.path, { withFileTypes: true });
    let kept = entries.length;
    for (const entry of entries) {
      try {
        if (entry.isDirectory()) nested.push(entry.name);
        else if (entry.isFile() && TEMPORARY_NAME.test(entry.name) && !copying.has(entry.name)) {
          remove(held, directory, entry.name);
          kept--;
        } else if (entry.isFile() && COPY_NAME.test(entry.name)) {
          const info = lstatSync(join(held.path, entry.name));
          files.push({ directory, name: entry.name, size: info.size, mtime: info.mtimeMs });
        }
      } catch { /* A removed entry needs no pruning. */ }
    }
    if (directory && !kept) rmdirSync(join(root.path, directory));
    return nested;
  };
  const inside = (directory: string, work: (held: HeldDirectory) => void): void => {
    if (!directory) return work(root);
    const held = openChild(root, directory);
    try { work(held); } finally { closeSync(held.fd); }
  };
  try {
    for (const directory of list(root, '')) {
      try { inside(directory, (held) => { list(held, directory); }); } catch { /* A replaced or removed directory needs no pruning. */ }
    }
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= limitMb * 1024 * 1024) break;
      try {
        inside(file.directory, (held) => remove(held, file.directory, file.name));
        total -= file.size;
        if (file.directory) rmdirSync(join(root.path, file.directory));
      } catch { /* Keep pruning other copies; a directory with more entries stays. */ }
    }
  } catch { /* The archive was replaced or removed. */ } finally { closeSync(root.fd); }
  return removed;
}

/** Whether the `<name>.meta.json` beside a subagent transcript says the agent finished. A missing or unreadable file says no. */
export function transcriptMetaFinished(transcriptPath: string, roots?: readonly string[]): boolean {
  const name = /^(.*)\.jsonl$/.exec(transcriptPath.split('/').pop() ?? '')?.[1] ?? '';
  const metaPath = join(dirname(transcriptPath), `${name}.meta.json`);
  try {
    return (JSON.parse(readTranscriptFile(metaPath, 1024 * 1024, false, roots)?.bytes.toString('utf8') ?? '') as { finished?: unknown }).finished === true;
  } catch {
    return false;
  }
}

/** Removes only named copies under the app archive, through held directories. */
export function removeTranscriptCopies(archive: string, sessionId: string, agentKey: string): void {
  let root: HeldDirectory | undefined;
  let directory: HeldDirectory | undefined;
  try {
    root = openDirectory(resolve(archive), false, dirname(resolve(archive)));
    directory = openChild(root, encodeURIComponent(sessionId).replace(/\./g, '%2E'));
    for (const name of transcriptCopyNames(agentKey)) {
      const path = join(directory.path, name);
      try { if (lstatSync(path).isFile()) unlinkSync(path); } catch { /* Missing copies need no removal. */ }
    }
  } catch { /* Missing or linked archive directories are left alone. */ }
  finally { if (directory) closeSync(directory.fd); if (root) closeSync(root.fd); }
}
