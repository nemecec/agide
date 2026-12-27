/// <reference lib="es2024.string" />
import { isAbsolute } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { ClaudeFs } from '../../claudefs';
import { summaryTextOf } from '../../summary/summaryText';
import { entriesOfTranscriptLine } from '../../summary/transcriptInput';
import { IMPORT_TOOLTIP_MAX, JobError } from '../types';
import type { ImportCandidate, ImportSource, TranscriptScanner } from '../types';
import { transcriptFile } from './transcriptFile';
import type { DesktopEntry, LocatedSourceFinder } from './discovery';

const HEAD = 256 * 1024;
const TAIL = 512 * 1024;
const MAX_TAIL = 4 * 1024 * 1024;
const LINE = 1024 * 1024;
type TitleKind = ImportCandidate['titleFrom'];
type Titles = Partial<Record<TitleKind, string>>;
interface Facts {
  titles: Titles;
  cwd: string;
  entrypoint: ImportCandidate['entrypoint'];
  gitBranch?: string;
  timestamp?: string;
}

export function titleOf(titles: Titles): Pick<ImportCandidate, 'title' | 'titleFrom'> {
  for (const titleFrom of ['desktop', 'custom', 'ai', 'summary', 'prompt'] as const) {
    const raw = titles[titleFrom];
    if (!raw) continue;
    let title = summaryTextOf(raw.toWellFormed(), titleFrom === 'prompt' ? 120 : 4096);
    if (title.length > 4096) {
      // The command schema counts UTF-16 units. Keep the end of an escape and a surrogate pair together.
      const pieces = title.match(/\\u\{[0-9A-F]+\}|[\s\S]/gu) ?? [];
      title = '';
      for (const piece of pieces) {
        if (title.length + piece.length > 4096) break;
        title += piece;
      }
    }
    if (title) return { title, titleFrom };
  }
  return { title: '', titleFrom: 'prompt' };
}

function timestamp(value: unknown): string | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function* lines(data: Buffer, aligned: boolean, eof: boolean): Generator<string> {
  let at = aligned ? 0 : data.indexOf(10) + 1;
  if (!aligned && at === 0) return;
  while (at < data.length) {
    let end = data.indexOf(10, at);
    if (end < 0) {
      if (!eof) return;
      end = data.length;
    }
    if (end > at && end - at <= LINE) yield data.toString('utf8', at, end);
    at = end + 1;
  }
}

function collect(facts: Facts, data: Buffer, aligned: boolean, eof: boolean, head: boolean): boolean {
  let hasTitle = false;
  for (const line of lines(data, aligned, eof)) {
    let value;
    try { value = JSON.parse(line); } catch { continue; }
    if (!value || typeof value !== 'object') continue;
    const type = value.type;
    const kind = type === 'custom-title' ? 'custom' : type === 'ai-title' ? 'ai' : type === 'summary' ? 'summary' : undefined;
    if (kind) {
      const title = value[kind === 'summary' ? 'summary' : kind + 'Title'];
      if (typeof title === 'string' && title.trim()) {
        facts.titles[kind] = title;
        hasTitle = true;
      }
    } else if (type !== 'user' && type !== 'assistant' && type !== 'last-prompt') continue;
    const time = timestamp(value.timestamp);
    if (time) facts.timestamp = time;
    if (!head || (type !== 'user' && type !== 'assistant')) continue;
    if (!facts.cwd && typeof value.cwd === 'string' && value.cwd.length <= 4096 && isAbsolute(value.cwd)) facts.cwd = value.cwd;
    if (!facts.gitBranch && typeof value.gitBranch === 'string' && value.gitBranch.length <= 4096) facts.gitBranch = value.gitBranch;
    if (facts.entrypoint === 'unknown') {
      if (value.entrypoint === 'claude-desktop' || value.entrypoint === 'desktop') facts.entrypoint = 'desktop';
      else if (value.entrypoint === 'cli') facts.entrypoint = 'cli';
      else if (typeof value.entrypoint === 'string' && /^sdk(?:-|$)/.test(value.entrypoint)) facts.entrypoint = 'sdk';
    }
    if (!facts.titles.prompt && type === 'user') {
      const prompt = entriesOfTranscriptLine(line).map(e => e.text).join(' ');
      if (prompt) facts.titles.prompt = prompt;
    }
  }
  return hasTitle;
}

function readFacts(fs: ClaudeFs, path: string, size: number, facts: Facts): boolean {
  const bytes = fs.readRange(path, 0, Math.min(size, HEAD));
  if (!bytes) return false;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  collect(facts, head, true, head.length === size, true);
  if (size <= head.length) return true;
  let suffix: Buffer = Buffer.alloc(0);
  let end = size;
  for (let limit = TAIL; ; limit *= 2) {
    const start = Math.max(0, size - limit);
    const boundary = Math.max(0, start - 1);
    const cached = head.subarray(boundary, Math.min(end, head.length));
    const offset = boundary + cached.length;
    const fresh = offset < end ? fs.readRange(path, offset, end - offset) : Buffer.alloc(0);
    if (!fresh) return false;
    suffix = Buffer.concat([cached, fresh, suffix]);
    if (collect(facts, suffix.subarray(start - boundary), start === 0 || suffix[0] === 10, true, false)) break;
    if (start === 0 || limit >= MAX_TAIL) break;
    end = boundary;
  }
  return true;
}

export function createTranscriptScanner({ fs }: { fs: ClaudeFs }, finder: LocatedSourceFinder): TranscriptScanner & {
  refreshListed(row: ImportCandidate, signal: AbortSignal): ImportCandidate;
  resolveListed(source: ImportSource, id: string, signal: AbortSignal, listed?: ImportCandidate): Promise<ImportCandidate | undefined>;
} {
  const locations = new WeakMap<ImportCandidate, { path: string | undefined; cwd: string }>();

  function transcriptStat(path: string | undefined) {
    const stat = path === undefined ? undefined : fs.lstatFull(path);
    return stat?.kind === 'file' && stat.uid === fs.currentUid ? stat : undefined;
  }

  function workingDirectory(path: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const real = path && fs.realpath(path);
    signal?.throwIfAborted();
    return { cwd: real || path, recordedCwd: path, cwdExists: !!real && fs.directoryExists(real) };
  }

  function fileFacts(stat: ReturnType<typeof transcriptStat>) {
    // The file time has a fraction of a millisecond, so a file written in this millisecond is ahead of the clock.
    const distance = stat ? Math.abs(Date.now() - stat.mtimeMs) : Infinity;
    return { sizeBytes: stat?.size ?? 0, maybeRunning: distance <= 120_000 };
  }

  function candidate(source: ImportSource, id: string, path: string | undefined, meta: DesktopEntry | undefined): ImportCandidate | undefined {
    const catalog = finder.details(source)!.catalog;
    const stat = transcriptStat(path);
    if (path && !stat) return undefined;
    const facts: Facts = { titles: {}, cwd: '', entrypoint: 'unknown' };
    if (path && !readFacts(fs, path, stat!.size, facts)) return undefined;
    const desktopAccount = meta && catalog.accounts.get(meta.accountId);
    const account = meta ? desktopAccount : source.account;
    const otherSourceIds = [...(catalog.sourceIds.get(id.toLowerCase()) ?? [])].filter(sourceId => sourceId !== source.sourceId).slice(0, IMPORT_TOOLTIP_MAX);
    if (meta?.title) facts.titles.desktop = meta.title;
    const row: ImportCandidate = {
      sourceId: source.sourceId, sessionId: id, ...titleOf(facts.titles), ...workingDirectory(facts.cwd),
      ...(facts.gitBranch && { gitBranch: facts.gitBranch }), entrypoint: facts.entrypoint,
      lastActiveAt: timestamp(meta?.lastActivityAt) ?? facts.timestamp ?? (stat ? new Date(stat.mtimeMs).toISOString() : ''),
      ...fileFacts(stat),
      accountFrom: meta ? 'desktop' : 'folder',
      ...(otherSourceIds.length > 0 && { otherSourceIds }),
      ...(meta && meta.prior.length > 0 && { priorCliSessionIds: meta.prior }),
      ...(account && { account: { email: account.email, ...(account.organization !== undefined && { organization: account.organization }) } }),
      ...(meta?.archived !== undefined && { archived: meta.archived }), imports: [],
    };
    locations.set(row, { path, cwd: facts.cwd });
    return row;
  }
  async function candidateOf(source: ImportSource, id: string, signal: AbortSignal, listed?: ImportCandidate) {
    signal.throwIfAborted();
    const details = finder.details(source);
    if (!details || source.kind !== 'claude' || details.catalog.prior.has(id.toLowerCase())) return;
    let best = details.selectedFile;
    if (best?.id !== id) {
      const files = transcriptFile(fs, details.folder, id, details.projects ?? []);
      let step = files.next();
      let count = 0;
      try {
        while (!step.done) {
          if (++count % 64 === 0) await setImmediate();
          signal.throwIfAborted();
          step = files.next();
        }
        best = step.value;
      } finally { files.return(undefined); }
    }
    if (!best) return;
    const location = listed && locations.get(listed);
    if (listed && location?.path === best.path) {
      const row = { ...listed, sizeBytes: best.size };
      locations.set(row, location);
      return { candidate: row, file: best };
    }
    const row = candidate(source, id, best.path, details.catalog.desktop.get(id.toLowerCase()));
    return row && { candidate: row, file: { path: best.path, size: row.sizeBytes } };
  }

  async function resolveListed(source: ImportSource, id: string, signal: AbortSignal, listed?: ImportCandidate) {
    try {
      return (await candidateOf(source, id, signal, listed))?.candidate;
    } catch (error) {
      if (!(error instanceof JobError && error.code === 'link_refused')) throw error;
      return undefined;
    }
  }

  return {
    candidateOf,
    refreshListed(row, signal) {
      const { path, cwd } = locations.get(row)!;
      const directory = workingDirectory(cwd, signal);
      signal.throwIfAborted();
      return { ...row, ...directory, ...fileFacts(transcriptStat(path)) };
    },
    resolveListed,
    async *scan(source, signal, selectedIds) {
      signal.throwIfAborted();
      const details = finder.details(source);
      if (!details) return;
      const { catalog } = details;
      let count = 0;
      if (source.kind === 'desktop') {
        for (const [id, meta] of catalog.desktop) {
          if (++count % 16 === 0) await setImmediate();
          signal.throwIfAborted();
          if (meta.source !== source || catalog.prior.has(id)) continue;
          const transcript = catalog.transcripts.get(id);
          const spelling = transcript?.id ?? meta.sessionId;
          if (selectedIds && !selectedIds.has(spelling.toLowerCase())) continue;
          const row = selectedIds && transcript?.source.incomplete
            ? await resolveListed(transcript.source, spelling, signal)
            : candidate(transcript?.source ?? source, spelling, transcript?.path, meta);
          if (row) yield row;
        }
      } else {
        for (const { id, path } of details.files) {
          if (++count % 16 === 0) await setImmediate();
          signal.throwIfAborted();
          if (catalog.prior.has(id.toLowerCase()) || (selectedIds && !selectedIds.has(id.toLowerCase()))) continue;
          const row = selectedIds && source.incomplete
            ? await resolveListed(source, id, signal)
            : candidate(source, id, path, catalog.desktop.get(id.toLowerCase()));
          if (row) yield row;
        }
      }
    },
  };
}
