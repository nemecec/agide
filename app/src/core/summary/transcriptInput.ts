import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { SUMMARY_INPUT_MAX_CHARS } from './types';

/**
 * The text a summary run reads, taken from a transcript file (0043 section 4.7, 0021 section 5): the session's first user
 * prompt and the end of the conversation, user and assistant text only, at most `SUMMARY_INPUT_MAX_CHARS` characters.
 * Tool calls, tool results, thinking, side chains and context the CLI injected are left out. Everything here is data
 * written by the user and the agent; it only ever reaches the model's standard input.
 */

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
const ENTRY_MAX_CHARS = 3_000;
const FIRST_PROMPT_MAX_CHARS = 2_000;

/** Blocks the CLI writes into user entries that the user did not type. */
const INJECTED_SPANS = /<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args|task-notification|user-prompt-submit-hook|bash-input|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>/g;
/** A text that is one tagged block of another name (an IDE note, a hook result) is context, not a prompt. */
const WHOLE_TAGGED_BLOCK = /^<([a-z][\w-]*)[\s>][\s\S]*<\/\1>$/;

export interface SummaryEntry {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface SummaryInput {
  /** The entries as text, oldest first, at most `SUMMARY_INPUT_MAX_CHARS` characters. */
  readonly text: string;
  /** Size of the transcript file when it was read; the staleness counter of the summary. */
  readonly transcriptBytes: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function userText(text: string): string {
  const rest = text.replace(INJECTED_SPANS, '').trim();
  return WHOLE_TAGGED_BLOCK.test(rest) ? '' : rest;
}

/** The entries one transcript line holds: none for a line that is not a plain user or assistant message of the main conversation. */
export function entriesOfTranscriptLine(line: string): SummaryEntry[] {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(line));
  } catch {
    return [];
  }
  const role = parsed?.['type'];
  if (parsed === undefined || (role !== 'user' && role !== 'assistant')) return [];
  if (parsed['isMeta'] === true || parsed['isSidechain'] === true || parsed['isCompactSummary'] === true) return [];
  const content = record(parsed['message'])?.['content'];
  const blocks: unknown[] = typeof content === 'string' ? [content] : Array.isArray(content) ? content : [];
  const entries: SummaryEntry[] = [];
  for (const block of blocks) {
    const text = typeof block === 'string' ? block : record(block)?.['type'] === 'text' ? record(block)?.['text'] : undefined;
    if (typeof text !== 'string') continue;
    const kept = role === 'user' ? userText(text) : text.trim();
    if (kept !== '') entries.push({ role, text: kept });
  }
  return entries;
}

function readRange(fd: number, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const read = readSync(fd, buffer, filled, length - filled, start + filled);
    if (read === 0) break;
    filled += read;
  }
  return buffer.subarray(0, filled).toString('utf8');
}

const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}…` : text);

const same = (a: SummaryEntry, b: SummaryEntry): boolean => a.role === b.role && a.text === b.text;
const clipped = (entry: SummaryEntry, limit: number): SummaryEntry => ({ role: entry.role, text: clip(entry.text, limit) });
const cost = (entry: SummaryEntry): number => entry.role.length + entry.text.length + 4;

/**
 * Picks the first prompt and the newest entries that fit the budget, oldest first. The first prompt comes first unless
 * the newest entries reach back to it.
 */
export function chooseEntries(first: SummaryEntry | undefined, all: readonly SummaryEntry[], budget: number = SUMMARY_INPUT_MAX_CHARS): SummaryEntry[] {
  const head = first === undefined ? undefined : clipped(first, FIRST_PROMPT_MAX_CHARS);
  let remaining = budget - (head === undefined ? 0 : cost(head));
  const newest: SummaryEntry[] = [];
  for (const entry of [...all].reverse()) {
    const next = clipped(entry, ENTRY_MAX_CHARS);
    if (cost(next) > remaining) break;
    remaining -= cost(next);
    newest.push(next);
  }
  newest.reverse();
  const reachesFirst = first !== undefined && newest.length > 0 && newest.length === all.length && all[0] !== undefined && same(all[0], first);
  return head === undefined || reachesFirst ? newest : [head, ...newest];
}

const render = (entries: readonly SummaryEntry[]): string => entries.map((entry) => `[${entry.role}]\n${entry.text}`).join('\n\n');

/**
 * Reads the first user prompt from the start of the file and the newest entries from its end, as far as they fit.
 * Throws when the file cannot be read; the text is empty for a transcript without a user or assistant message.
 */
export function readSummaryInput(path: string): SummaryInput {
  // The path was checked when the request came, but the read comes later, after the profile's queue: an open that does
  // not wait and a check of what was opened keep a FIFO or a link swapped in meanwhile from blocking the main process.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('the transcript is not a regular file');
    const size = stat.size;
    const headLines = readRange(fd, 0, Math.min(size, HEAD_BYTES)).split('\n');
    if (size > HEAD_BYTES) headLines.pop();
    const first = headLines.flatMap(entriesOfTranscriptLine).find((entry) => entry.role === 'user');
    const tailStart = Math.max(0, size - TAIL_BYTES);
    const tailLines = readRange(fd, tailStart, size - tailStart).split('\n');
    if (tailStart > 0) tailLines.shift();
    const entries = chooseEntries(first, tailLines.flatMap(entriesOfTranscriptLine));
    return { text: render(entries), transcriptBytes: size };
  } finally {
    closeSync(fd);
  }
}
