import { readdirSync, lstatSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readRegularAt } from '../profile/fsio';
import { withInboxDirectory } from '../session/HookInbox';
import { transcriptMetaFinished } from '../agents/transcriptFiles';
import { outcomeFromTail, readTailLines } from '../agents/normalise/outcomeCheck';
import { parseCostState, parseUsageLine, usageFact } from '../agents/normalise/transcriptAdapter';
import type { AgentFact } from '../agents/types';
import { readAppendedFrom } from './readAppended';
import { parseStatusSnapshot, snapshotFacts, STATUS_SNAPSHOT_FILE } from './statusLine';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const STALE_TEMP_MS = 60_000;

interface FileCursor {
  offset: number;
  agentKey: string;
  /** Set while skipping the rest of a line over the size limit. */
  discarding: boolean;
}

export interface SessionWatcherOptions {
  readonly transcriptRoots?: (() => readonly string[]) | undefined;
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
  private transcriptPath: string | undefined;
  private statusMtime = 0;
  private lastSweep = 0;
  private readonly skippedTemporary = new Set<string>();
  private readonly cursors = new Map<string, FileCursor>();

  constructor(private readonly options: SessionWatcherOptions) {}

  setTranscript(path: string): void {
    if (this.transcriptPath === path) return;
    this.transcriptPath = path;
    this.cursors.set(path, this.cursors.get(path) ?? { offset: 0, agentKey: 'main', discarding: false });
  }

  poll(): void {
    const facts = [...this.readStatus(), ...this.readTranscripts()];
    this.sweepTemporaryFiles();
    if (facts.length > 0) this.options.onFacts(facts);
  }

  /** The final read: the rest of every transcript and the exit cost, when the process has written it. */
  finish(): void {
    const facts = [...this.readStatus(), ...this.readTranscripts()];
    const cost = this.exitCost();
    if (cost !== undefined) facts.push({ kind: 'session-cost', sessionId: this.options.sessionId, at: this.iso(), costUsd: cost, basis: 'cost-state' });
    if (facts.length > 0) this.options.onFacts(facts);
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

  private readStatus(): AgentFact[] {
    try {
      const read = withInboxDirectory(this.options.eventsDir, directory => readRegularAt(directory, STATUS_SNAPSHOT_FILE, 1024 * 1024));
      if (!read) return [];
      const mtime = read.mtimeMs;
      if (mtime === this.statusMtime) return [];
      this.statusMtime = mtime;
      const snapshot = parseStatusSnapshot(read.bytes.toString('utf8'));
      return snapshot ? snapshotFacts(this.options.sessionId, snapshot, this.iso()) : [];
    } catch {
      return [];
    }
  }

  private subagentDir(): string | undefined {
    return this.transcriptPath === undefined ? undefined : join(dirname(this.transcriptPath), this.options.sessionId, 'subagents');
  }

  private readTranscripts(): AgentFact[] {
    if (this.transcriptPath === undefined) return [];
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
      for (const line of this.readAppended(path, cursor)) {
        const usage = parseUsageLine(line);
        if (usage) facts.push(usageFact(this.options.sessionId, cursor.agentKey, usage, this.iso()));
      }
    }
    return facts;
  }

  private readAppended(path: string, cursor: FileCursor): string[] {
    let read = readAppendedFrom(path, cursor.offset, MAX_READ_BYTES);
    if (read.status === 'truncated') {
      cursor.offset = 0;
      cursor.discarding = false;
      read = readAppendedFrom(path, 0, MAX_READ_BYTES);
    }
    if (read.status !== 'ok') return [];
    if (cursor.discarding && read.lines.length) {
      read.lines.shift();
      cursor.discarding = false;
    }
    const lines = read.lines.filter(line => Buffer.byteLength(line) <= MAX_LINE_BYTES);
    cursor.offset = read.offset;
    if (read.tail.length > MAX_LINE_BYTES || cursor.discarding) {
      cursor.offset = read.readEnd;
      cursor.discarding = true;
    }
    return lines;
  }

  private exitCost(): number | undefined {
    if (this.transcriptPath === undefined) return undefined;
    const budget = 256 * 1024;
    const tail = readAppendedFrom(this.transcriptPath, 'tail', budget);
    if (tail.status !== 'ok') return;
    const lines = tail.lines;
    if (tail.tail.length) lines.push(tail.tail.toString('utf8'));
    if (tail.size > budget) lines.shift();
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const cost = parseCostState(lines[index] ?? '');
      if (cost !== undefined) return cost;
    }
    return undefined;
  }

  private sweepTemporaryFiles(): void {
    const now = this.options.now();
    if (now - this.lastSweep < STALE_TEMP_MS) return;
    this.lastSweep = now;
    try {
      withInboxDirectory(this.options.eventsDir, directory => {
        for (const name of readdirSync(directory)) {
          if (!name.startsWith('tmp-') || name.endsWith('.json') || this.skippedTemporary.has(name)) continue;
          const path = join(directory, name);
          try {
            if (now - lstatSync(path).mtimeMs > STALE_TEMP_MS) unlinkSync(path);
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

/** The outcome check of 0027 section 1 on an agent transcript file. */
export const outcomeOfAgentTranscript = (path: string, roots?: readonly string[]) => outcomeFromTail(readTailLines(path, undefined, roots));

export const agentKeyOfFile = (path: string): string => /^agent-(.+)\.jsonl$/.exec(basename(path))?.[1] ?? 'main';
