import { closeSync, fstatSync, readSync } from 'node:fs';
import { cutAtCharacter } from '../inbox/text';
import { openRegularFile } from '../profile/fsio';
import { openTranscript } from '../agents/transcriptFiles';
import { isContextRecord, splitInjectedSpans } from '../session/injectedText';
import { SUMMARY_INPUT_MAX_CHARS } from './types';

/**
 * The text a summary run reads, taken from a transcript file (0043 section 4.7, 0021 section 5): the session's first user
 * prompt and the end of the conversation, user and assistant text only, at most `SUMMARY_INPUT_MAX_CHARS` characters.
 * Tool calls, tool results, thinking, side chains and context the CLI injected are left out. Everything here is data
 * written by the user and the agent; it only ever reaches the model's standard input.
 */

/** How far the search for the first prompt goes: a prompt with a pasted image is one line of several megabytes. */
const HEAD_MAX_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
const ENTRY_MAX_CHARS = 3_000;
const FIRST_PROMPT_MAX_CHARS = 2_000;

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
  /** True when text is left out, or when a part of the file is not searched. */
  readonly cut: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function userText(text: string): string {
  const rest = splitInjectedSpans(text).rest.trim();
  return WHOLE_TAGGED_BLOCK.test(rest) ? '' : rest;
}

interface Message {
  readonly role: SummaryEntry['role'];
  readonly blocks: readonly unknown[];
}

/** The message of one transcript line: none for a line that is not a plain user or assistant message of the main conversation. */
function messageOf(line: string): Message | undefined {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(line));
  } catch {
    return undefined;
  }
  const role = parsed?.['type'];
  if (parsed === undefined || (role !== 'user' && role !== 'assistant')) return undefined;
  if (isContextRecord(parsed)) return undefined;
  const content = record(parsed['message'])?.['content'];
  return { role, blocks: typeof content === 'string' ? [content] : Array.isArray(content) ? content : [] };
}

function entryOf(role: SummaryEntry['role'], block: unknown): SummaryEntry | undefined {
  const text = typeof block === 'string' ? block : record(block)?.['type'] === 'text' ? record(block)?.['text'] : undefined;
  if (typeof text !== 'string') return undefined;
  const kept = role === 'user' ? userText(text) : text.trim();
  return kept === '' ? undefined : { role, text: kept };
}

/** The entries one transcript line holds. */
export function entriesOfTranscriptLine(line: string): SummaryEntry[] {
  const message = messageOf(line);
  return message === undefined ? [] : message.blocks.flatMap((block) => entryOf(message.role, block) ?? []);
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

const clip = (text: string, limit: number): string => (text.length > limit ? `${cutAtCharacter(text, limit)}…` : text);

const same = (a: SummaryEntry, b: SummaryEntry): boolean => a.role === b.role && a.text === b.text;
const clipped = (entry: SummaryEntry, limit: number): SummaryEntry => ({ role: entry.role, text: clip(entry.text, limit) });
const cost = (entry: SummaryEntry): number => entry.role.length + entry.text.length + 5;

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
 * How many lines and content blocks, counted together, one search looks at. The end of a real transcript holds fewer: a
 * line of the CLI is longer than 256 bytes on average and holds one block. So only a file of tiny or broken lines, or a
 * line of countless blocks, reaches the limit, and it cannot hold the app.
 */
const STEP_LIMIT = TAIL_BYTES / 128;

/** The entries of the text one by one, from its start or from its end, so the caller stops when it has enough. Returns whether it looked at the whole text. */
function* entriesFrom(text: string, end: 'start' | 'end'): Generator<SummaryEntry, boolean> {
  const backwards = end === 'end';
  let edge = backwards ? text.length : 0;
  let steps = 0;
  while ((backwards ? edge > 0 : edge < text.length) && steps++ < STEP_LIMIT) {
    const separator = backwards ? text.lastIndexOf('\n', edge - 1) : text.indexOf('\n', edge);
    const message = messageOf(backwards ? text.slice(separator + 1, edge) : text.slice(edge, separator < 0 ? text.length : separator));
    const count = message?.blocks.length ?? 0;
    for (let i = 0; message !== undefined && i < count && steps++ < STEP_LIMIT; i++) {
      const entry = entryOf(message.role, message.blocks[backwards ? count - 1 - i : i]);
      if (entry !== undefined) yield entry;
    }
    if (separator < 0) break;
    edge = backwards ? separator : separator + 1;
  }
  return steps <= STEP_LIMIT;
}

function firstPrompt(fd: number, size: number): SummaryEntry | undefined {
  const text = readRange(fd, 0, Math.min(size, HEAD_MAX_BYTES));
  const complete = size > HEAD_MAX_BYTES ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
  for (const entry of entriesFrom(complete, 'start')) if (entry.role === 'user') return entry;
  return undefined;
}

/**
 * The newest entries of the text, oldest first, and whether the search looked at the whole text. It ends with the first entry
 * that does not fit the input, which tells `chooseEntries` that older text is left out.
 */
function newestEntries(text: string): { readonly entries: SummaryEntry[]; readonly complete: boolean } {
  const newest: SummaryEntry[] = [];
  const search = entriesFrom(text, 'end');
  let size = 0;
  let next = search.next();
  for (; next.done !== true; next = search.next()) {
    newest.push(next.value);
    size += cost(clipped(next.value, ENTRY_MAX_CHARS));
    if (size > SUMMARY_INPUT_MAX_CHARS) break;
  }
  return { entries: newest.reverse(), complete: next.done === true && next.value };
}

/**
 * Reads the first user prompt from the start of the file and the newest entries from its end, as far as they fit.
 * Throws when the file cannot be read; the text is empty for a transcript without a user or assistant message.
 */
export function readSummaryInput(path: string, root?: string): SummaryInput {
  const fd = root === undefined ? openRegularFile(path) : openTranscript(path, [root])?.fd;
  if (fd === undefined) throw new Error('Transcript unavailable.');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('the transcript is not a regular file');
    const size = stat.size;
    const first = firstPrompt(fd, size);
    const tailStart = Math.max(0, size - TAIL_BYTES);
    const tail = readRange(fd, tailStart, size - tailStart);
    const completeTail = tailStart > 0 ? tail.slice(tail.indexOf('\n') + 1) : tail;
    const { entries: all, complete } = newestEntries(completeTail);
    const entries = chooseEntries(first, all);
    // The first prompt can stand once more in front of the entries, so the comparison runs from the end.
    const front = entries.length - all.length;
    const cut = tailStart > 0 || !complete || front < 0 || all.some((entry, index) => !same(entry, entries[front + index]!));
    return { text: render(entries), transcriptBytes: size, cut };
  } finally {
    closeSync(fd);
  }
}
