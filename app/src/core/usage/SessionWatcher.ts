import { existsSync, readdirSync, lstatSync, unlinkSync, fstatSync, closeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { openRegularAt, readRegularDescriptor } from '../profile/fsio';
import { withInboxDirectory } from '../session/HookInbox';
import { transcriptMetaFinished } from '../agents/transcriptFiles';
import { outcomeFromTail, readTailLines } from '../agents/normalise/outcomeCheck';
import { parseCostState, parseUsageLine, usageFact } from '../agents/normalise/transcriptAdapter';
import type { AgentFact } from '../agents/types';
import { CHECKPOINT_BYTES, readAppendedFrom } from './readAppended';
import { parseStatusSnapshot, snapshotFacts, STATUS_SNAPSHOT_FILE } from './statusLine';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const STALE_TEMP_MS = 60_000;
const COST_BLOCK_BYTES = 1024 * 1024;
/** Blocks of a cost search overlap by more than the length of a cost line, so no such line is cut in both. */
const COST_LINE_BYTES = 64 * 1024;
const EXIT_COST_BYTES = 256 * 1024;
const SAVED_COST_BYTES = 16 * 1024 * 1024;

interface FileCursor {
  offset: number;
  fingerprint?: string;
  agentKey: string;
  /** Set while skipping the rest of a line over the size limit. */
  discarding: boolean;
  observed?: { size: number; mtimeMs: number; ino: number };
  read?: { size: number; mtimeMs: number; ino: number };
}

export interface SessionWatcherOptions {
  readonly transcriptRoots?: (() => readonly string[]) | undefined;
  readonly initialTranscripts?: readonly string[];
  /** The transcript of the session that this one is a fork of, for the launch that makes the fork. */
  readonly forkOf?: string | undefined;
  readonly sessionId: string;
  /** The session's hook inbox directory on the host; the status snapshot lands there. */
  readonly eventsDir: string;
  readonly now: () => number;
  readonly onFacts: (facts: AgentFact[]) => void;
}

/**
 * Reads what one running session writes: the status snapshot (cost and plan usage) and the appended lines of the
 * main transcript and of `subagents/agent-*.jsonl` (usage by message id). It keeps a byte offset per file and
 * parses complete lines only. `poll` is called on a timer for running sessions; `finish` reads the rest and the
 * `cost-state` the CLI writes at exit (0027 section 7).
 */
export class SessionWatcher {
  /** The cost that the CLI saved last in the transcript that the process opens. */
  readonly savedCost: number | undefined;
  /** The transcript of the parent, until it is read, and the messages and costs in it. */
  private parent: { path: string; cursor: FileCursor } | undefined;
  private readonly copiedMessages = new Set<string>();
  private readonly copiedCosts = new Set<number>();
  private transcriptPath: string | undefined;
  private statusVersion: string | undefined;
  private readonly initialFiles = new Map<string, { size: number; identity: string }>();
  private bytesRead = 0;
  private exitOffset = 0;
  private lastCost: number | undefined;
  private lastSweep = 0;
  private readonly skippedTemporary = new Set<string>();
  private readonly cursors = new Map<string, FileCursor>();

  constructor(private readonly options: SessionWatcherOptions) {
    this.statusVersion = this.statusFile()?.version;
    for (const path of options.initialTranscripts ?? []) {
      this.rememberInitial(path);
      try {
        const dir = join(dirname(path), options.sessionId, 'subagents');
        for (const name of readdirSync(dir)) if (/^agent-.+\.jsonl$/.test(name)) this.rememberInitial(join(dir, name));
      } catch { /* No subagents yet. */ }
    }
    const { forkOf } = options;
    if (forkOf !== undefined) this.parent = { path: forkOf, cursor: { offset: 0, agentKey: 'main', discarding: false } };
    for (const path of forkOf === undefined ? [...(options.initialTranscripts ?? [])].reverse() : [forkOf]) this.savedCost ??= lastCost(path, 0, SAVED_COST_BYTES);
  }

  private rememberInitial(path: string): void {
    const read = readAppendedFrom(path, 'tail', 1);
    if (read.status === 'ok') this.initialFiles.set(path, { size: read.size, identity: read.identity });
  }

  setTranscript(path: string): void {
    if (this.transcriptPath === path) return;
    this.transcriptPath = path;
    this.exitOffset = this.initialFiles.get(path)?.size ?? 0;
    this.cursors.set(path, this.cursors.get(path) ?? { offset: 0, agentKey: 'main', discarding: false });
  }

  poll(): void {
    const facts = [...this.readTranscripts({ remaining: MAX_READ_BYTES }), ...this.readStatus()];
    this.sweepTemporaryFiles();
    if (facts.length > 0) this.options.onFacts(facts);
  }

  /** The final read: the rest of every transcript and the exit cost, when the process has written it. */
  finish(deadline = Infinity): void {
    for (let pass = 0; pass < 64 && performance.now() < deadline; pass += 1) {
      const before = this.bytesRead;
      const facts = this.readTranscripts({ remaining: Number.isFinite(deadline) ? CHECKPOINT_BYTES + MAX_LINE_BYTES + 1 : MAX_READ_BYTES }, deadline);
      if (facts.length) this.options.onFacts(facts);
      if (before === this.bytesRead) break;
    }
    if (performance.now() >= deadline) return;
    const facts = this.readStatus();
    const cost = this.exitCost();
    if (cost !== undefined) facts.push({ kind: 'session-cost', sessionId: this.options.sessionId, at: this.iso(), costUsd: cost, basis: 'cost-state' });
    if (facts.length) this.options.onFacts(facts);
  }

  /** The `.meta.json` of a finished agent says whether it finished (repair after a crash). */
  agentFinished(agentId: string): boolean {
    const dir = this.subagentDir();
    if (dir === undefined) return false;
    return transcriptMetaFinished(join(dir, `agent-${agentId}.jsonl`), this.options.transcriptRoots?.());
  }

  private iso(): string {
    return new Date(this.options.now()).toISOString();
  }

  private statusFile() {
    try {
      return withInboxDirectory(this.options.eventsDir, directory => {
        const fd = openRegularAt({ path: directory }, STATUS_SNAPSHOT_FILE);
        try {
          const info = fstatSync(fd);
          return { ...readRegularDescriptor(fd, 1024 * 1024, false, info), version: `${info.mtimeMs}:${info.size}:${info.ino}` };
        } finally { closeSync(fd); }
      });
    } catch { return undefined; }
  }

  private readStatus(): AgentFact[] {
    try {
      const read = this.statusFile();
      if (!read) return [];
      const mtime = read.mtimeMs;
      if (read.version === this.statusVersion) return [];
      this.statusVersion = read.version;
      const snapshot = parseStatusSnapshot(read.bytes.toString('utf8'));
      if (!snapshot) return [];
      const requested = snapshot.costUsd === undefined || snapshot.costUsd !== this.lastCost;
      this.lastCost = snapshot.costUsd;
      return snapshotFacts(this.options.sessionId, requested ? snapshot : { ...snapshot, plan: [] }, new Date(Math.min(mtime, this.options.now())).toISOString());
    } catch {
      return [];
    }
  }

  private subagentDir(): string | undefined {
    return this.transcriptPath === undefined ? undefined : join(dirname(this.transcriptPath), this.options.sessionId, 'subagents');
  }

  private readTranscripts(budget: { remaining: number }, deadline = Infinity): AgentFact[] {
    if (this.transcriptPath === undefined || !this.readParent(this.transcriptPath, budget)) return [];
    const facts: AgentFact[] = [];
    const dir = this.subagentDir();
    if (dir !== undefined) {
      try {
        for (const name of readdirSync(dir)) {
          const match = /^agent-(.+)\.jsonl$/.exec(name);
          const path = join(dir, name);
          if (match?.[1] !== undefined && !this.cursors.has(path)) this.cursors.set(path, { offset: 0, agentKey: match[1], discarding: false });
        }
      } catch {
        // No subagents yet.
      }
    }
    for (const [path, cursor] of this.cursors) {
      if (budget.remaining <= 0 || performance.now() >= deadline) break;
      for (const { line, history } of this.readAppended(path, cursor, budget)) {
        const usage = parseUsageLine(line);
        if (usage) facts.push({ ...usageFact(this.options.sessionId, cursor.agentKey, usage, this.iso()), ...(history || this.copiedMessages.has(usage.messageId) ? { history: true as const } : {}) } as AgentFact);
      }
    }
    return facts;
  }

  /**
   * A fork starts with the turns of its parent. They are known by their message ids. The parent is read when the transcript of
   * the fork exists, so it holds every turn that the CLI copied. Returns whether the transcript of the fork can be read.
   */
  private readParent(transcript: string, budget: { remaining: number }): boolean {
    if (!this.parent) return true;
    if (!existsSync(transcript)) return false;
    const { path, cursor } = this.parent;
    const before = this.bytesRead;
    for (const { line } of this.readAppended(path, cursor, budget)) {
      const messageId = parseUsageLine(line)?.messageId;
      if (messageId !== undefined) this.copiedMessages.add(messageId);
      const cost = parseCostState(line);
      if (cost !== undefined) this.copiedCosts.add(cost);
    }
    if (this.bytesRead > before && !cursor.read) return false;
    this.parent = undefined;
    return true;
  }

  private readAppended(path: string, cursor: FileCursor, budget: { remaining: number }): { line: string; history: boolean }[] {
    let file;
    try { file = lstatSync(path); } catch { return []; }
    if (cursor.read && cursor.read.size === file.size && cursor.read.mtimeMs === file.mtimeMs && cursor.read.ino === file.ino) return [];
    if (cursor.observed && (cursor.observed.ino !== file.ino || file.size < cursor.observed.size || (file.size === cursor.observed.size && file.mtimeMs !== cursor.observed.mtimeMs))) {
      this.resetCursor(path, cursor);
    }
    cursor.observed = { size: file.size, mtimeMs: file.mtimeMs, ino: file.ino };
    const limit = Math.min(MAX_READ_BYTES, budget.remaining);
    const before = budget.remaining;
    let read = readAppendedFrom(path, cursor.offset, limit, undefined, true, budget);
    if (read.status === 'truncated' || (read.status === 'ok' && cursor.fingerprint !== undefined && read.before !== cursor.fingerprint)) {
      this.resetCursor(path, cursor);
      read = readAppendedFrom(path, 0, limit, undefined, true, budget);
    }
    // Bytes read for the comparison count too: the last reads go on as long as a pass reads something.
    this.bytesRead += before - budget.remaining;
    if (read.status !== 'ok') return [];
    if (read.readEnd >= read.size) cursor.read = { size: file.size, mtimeMs: file.mtimeMs, ino: file.ino };
    else delete cursor.read;
    if (cursor.discarding && read.lines.length) {
      read.lines.shift();
      cursor.discarding = false;
    }
    let end = read.offset - read.lines.reduce((bytes, line) => bytes + Buffer.byteLength(line) + 1, 0);
    const initial = this.initialFiles.get(path);
    const lines = read.lines.map(line => {
      end += Buffer.byteLength(line) + 1;
      return { line, history: initial?.identity === read.identity && end <= initial.size };
    }).filter(({ line }) => Buffer.byteLength(line) <= MAX_LINE_BYTES);
    cursor.offset = read.offset;
    cursor.fingerprint = read.fingerprint;
    if (read.tail.length > MAX_LINE_BYTES || cursor.discarding) {
      cursor.offset = read.readEnd;
      cursor.discarding = true;
      delete cursor.fingerprint;
    }
    return lines;
  }

  private resetCursor(path: string, cursor: FileCursor): void {
    cursor.offset = 0;
    cursor.discarding = false;
    delete cursor.fingerprint;
    delete cursor.read;
    this.initialFiles.delete(path);
    if (path === this.transcriptPath) this.exitOffset = 0;
  }

  private exitCost(): number | undefined {
    // Until the parent of a fork is read, a cost in the transcript can be a copy.
    if (this.transcriptPath === undefined || this.parent) return undefined;
    const end = readAppendedFrom(this.transcriptPath, 'tail', 1);
    if (end.status !== 'ok') return;
    const initial = this.initialFiles.get(this.transcriptPath);
    if ((initial && initial.identity !== end.identity) || end.size < this.exitOffset) this.exitOffset = 0;
    if (end.size <= this.exitOffset) return;
    const cost = lastCost(this.transcriptPath, this.exitOffset, EXIT_COST_BYTES);
    return cost === undefined || this.copiedCosts.has(cost) ? undefined : cost;
  }

  private sweepTemporaryFiles(): void {
    const now = this.options.now();
    if (now - this.lastSweep < STALE_TEMP_MS) return;
    this.lastSweep = now;
    try {
      withInboxDirectory(this.options.eventsDir, (directory, held) => {
        for (const name of readdirSync(directory)) {
          if (!name.startsWith('tmp-') || name.endsWith('.json') || this.skippedTemporary.has(name)) continue;
          const path = join(directory, name);
          try {
            if (now - lstatSync(path).mtimeMs > STALE_TEMP_MS) unlinkSync(join(held.path, name));
          } catch {
            this.skippedTemporary.add(name);
          }
        }
      });
    } catch {
      // The directory is gone with the session.
    }
  }
}

/** The last cost that the CLI wrote into a transcript after `from`, searched back from the end over at most `limit` bytes. */
function lastCost(path: string, from: number, limit: number): number | undefined {
  const file = readAppendedFrom(path, 'tail', 1);
  if (file.status !== 'ok') return undefined;
  const first = Math.max(from, file.size - limit);
  for (let end = file.size; end > first; ) {
    const start = Math.max(first, end - COST_BLOCK_BYTES);
    const read = readAppendedFrom(path, start, end - start);
    if (read.status !== 'ok') return undefined;
    // The first line can be cut; it is no JSON then.
    for (const line of [...read.lines, read.tail.toString('utf8')].reverse()) {
      const cost = parseCostState(line);
      if (cost !== undefined) return cost;
    }
    end = start === first ? first : start + COST_LINE_BYTES;
  }
  return undefined;
}

/** The outcome check of 0027 section 1 on an agent transcript file. */
export const outcomeOfAgentTranscript = (path: string, roots?: readonly string[]) => outcomeFromTail(readTailLines(path, undefined, roots));

export const agentKeyOfFile = (path: string): string => /^agent-(.+)\.jsonl$/.exec(basename(path))?.[1] ?? 'main';
