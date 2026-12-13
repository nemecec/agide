import { parse } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate } from 'node:timers/promises';
import type { Label, RefScanEvidence, SessionRefOffset, SessionRefsStore } from '../import/types';
import { readAppendedFrom, type AppendFailure } from '../usage/readAppended';
import { changesSince, labelId } from './labels';
import { LINE_CAP, scanSlice, type ScanContext } from './scanTranscriptLines';
import { SkippedResult } from './skippedResult';

const UTF8_BOM = Buffer.from('\uFEFF');
const SLICE_BYTES = 1024 * 1024;
// File-only callers can have neither a record timestamp nor a session creation time.
const UNKNOWN_FIRST_SEEN_AT = new Date(0).toISOString();
export interface ScanTranscriptDeps extends Omit<ScanContext, 'firstSeenAt'> {
  sessionId: string;
  path: string;
  anchor?: string | undefined;
  store: Pick<SessionRefsStore, 'offsetOf' | 'labelsOf' | 'evidenceOf' | 'commitScan'>;
  firstSeenAt?: string;
  readSlice?: typeof readAppendedFrom;
  signal?: Pick<AbortSignal, 'aborted'>;
  yield?: () => Promise<void>;
}
export type ScanTranscriptResult = { status: 'ok' | 'capacity' | 'aborted' | 'superseded' | AppendFailure };

class ContinuedLine {
  private readonly decoder = new StringDecoder('utf8');
  private readonly skipped: SkippedResult;
  constructor(private readonly first: Buffer, evidence: RefScanEvidence) {
    this.skipped = new SkippedResult(new Set(evidence.jiraTools.map(([id]) => id)), !evidence.sawPrompt);
    this.feed(first);
  }
  feed(bytes: Buffer): void { this.skipped.feed(this.decoder.write(bytes)); }
  finish(suffix: Buffer, length: number, atStart: boolean) {
    if (length === LINE_CAP) return this.first.toString('utf8');
    if (atStart && length <= LINE_CAP + UTF8_BOM.length && this.first.subarray(0, UTF8_BOM.length).equals(UTF8_BOM)) {
      return Buffer.concat([this.first, suffix]).toString('utf8');
    }
    this.skipped.feed(this.decoder.end(suffix));
    return this.skipped;
  }
}

function rebuildLabels(before: Label[], supplied: readonly Label[]) {
  const kept: Label[] = [];
  const tasks = new Map(supplied.map(row => [labelId(row), row]));
  for (const row of before) {
    let source: Label | undefined = row;
    if (!row.suppressed && row.addedBy === 'scan') {
      const task = tasks.get(labelId(row));
      source = task && { ...task, firstSeenAt: row.firstSeenAt };
    }
    if (source) kept.push(source.inUserMessage ? { ...source, inUserMessage: false } : source);
  }
  return kept;
}

function rebuildEvidence(previous?: RefScanEvidence): RefScanEvidence {
  return {
    sawPrompt: false, sawPrCreate: false, jiraTools: [],
    links: previous?.links ?? [],
    independentMentions: previous?.independentMentions?.filter(row => row.addedBy !== 'scan')
      .map(row => ({ ...row, inUserMessage: false })) ?? [],
  };
}

export async function scanTranscriptForRefs(deps: ScanTranscriptDeps): Promise<ScanTranscriptResult> {
  const { sessionId, path, store } = deps;
  const anchor = deps.anchor ?? parse(path).root;
  const pause = deps.yield ?? (() => setImmediate());
  if (deps.signal?.aborted) return { status: 'aborted' };
  let saved = store.offsetOf(sessionId);
  let rebuild = !!saved && (saved.path !== path || (!saved.fingerprint && !!saved.evidence));
  let position = rebuild ? 0 : saved?.offset ?? 0;
  let continuation: ContinuedLine | undefined;
  let status: 'ok' | 'capacity' = 'ok';
  while (!deps.signal?.aborted) {
    const read = (deps.readSlice ?? readAppendedFrom)(path, position, SLICE_BYTES, anchor, true);
    if (deps.signal?.aborted) return { status: 'aborted' };
    if (read.status === 'truncated' && position > 0) {
      rebuild = true;
      continuation = undefined;
      position = 0;
      continue;
    }
    if (read.status !== 'ok') return { status: read.status };
    if (!rebuild && saved && ((saved.identity && saved.identity !== read.identity) ||
      (position === saved.offset && saved.fingerprint && saved.fingerprint !== read.before))) {
      rebuild = true;
      continuation = undefined;
      position = 0;
      continue;
    }
    const atEnd = read.readEnd >= read.size;
    if (!rebuild && atEnd && saved?.offset === read.size && saved.fingerprint === read.before && saved.mtimeMs === read.mtimeMs) return { status };
    const lines: (string | SkippedResult)[] = read.lines;
    const lastOffset = rebuild ? 0 : saved?.offset ?? 0;
    if (continuation && lines.length) {
      const end = read.bytes.indexOf(10);
      lines[0] = continuation.finish(read.bytes.subarray(0, end), position + end - lastOffset, lastOffset === 0);
      continuation = undefined;
    }
    const before = store.labelsOf(sessionId);
    const previous = saved ? saved.evidence : store.evidenceOf(sessionId);
    const supplied = previous?.taskLabels ?? [];
    const kept = rebuild ? rebuildLabels(before, supplied) : before;
    const undatedAt = saved?.evidence?.undatedAt ?? deps.firstSeenAt ?? UNKNOWN_FIRST_SEEN_AT;
    const priorEvidence = rebuild ? rebuildEvidence(previous) : previous;
    const batch = scanSlice(lines, { ...deps, firstSeenAt: undatedAt }, priorEvidence, kept, lastOffset === 0, atEnd ? supplied : []);
    const evidence = { ...batch.evidence, undatedAt,
      ...(supplied.length && { taskLabels: supplied }),
    };
    if (batch.status === 'capacity') status = 'capacity';
    const offset = read.offset > position ? read.offset : lastOffset;
    const fingerprint = offset === read.offset ? read.fingerprint : saved?.fingerprint;
    const checkpoint: SessionRefOffset = { path, offset, identity: read.identity, mtimeMs: read.mtimeMs, evidence };
    if (fingerprint !== undefined) checkpoint.fingerprint = fingerprint;
    const changes = rebuild
      ? { removed: before, updated: [...batch.rows.values()] }
      : changesSince(before, batch.rows, batch.removed);
    if (deps.signal?.aborted) return { status: 'aborted' };
    store.commitScan(sessionId, changes, checkpoint);
    if (atEnd) return { status };
    if (read.offset === position) {
      if (continuation) continuation.feed(read.tail);
      else continuation = new ContinuedLine(read.tail, batch.evidence);
      position = read.readEnd;
    } else position = offset;
    rebuild = false;
    await pause();
    if (deps.signal?.aborted) return { status: 'aborted' };
    saved = store.offsetOf(sessionId);
    if (saved?.path !== path || saved.offset !== offset || saved.mtimeMs !== read.mtimeMs ||
      saved.identity !== checkpoint.identity || saved.fingerprint !== fingerprint) return { status: 'superseded' };
  }
  return { status: 'aborted' };
}
