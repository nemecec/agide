import { cutAtCharacter } from '../inbox/text';
import { NOTE_TITLE_MAX, type NoteLink, type NoteLinkKind } from './types';

/**
 * What the services need to know of a Markdown text (0044 sections 4.2 and 4.10): its headings and its links. The
 * contract of the parser: w-notes builds the extraction on mdast (`mdast-util-from-markdown` with the GFM extension)
 * and runs `describeMarkdownFactsContract` over it. `scanMarkdown` is the line scanner that the in-memory service uses; it
 * satisfies the same contract.
 */

export interface MarkdownHeading {
  readonly depth: number;
  readonly text: string;
  readonly line: number;
}

export interface MarkdownFacts {
  /** ATX headings in document order; headings inside code fences are not headings. */
  readonly headings: readonly MarkdownHeading[];
  /** Links in document order: `agide:` links and `http` and `https` URLs, each with its line. */
  readonly links: readonly NoteLink[];
}

export type ExtractMarkdownFacts = (text: string) => MarkdownFacts;

const AGIDE_KINDS: Readonly<Record<string, NoteLinkKind>> = { task: 'task', note: 'note', node: 'node', item: 'item' };
const AGIDE_LINK = /^agide:(task|note|node|item)\/([A-Za-z0-9_-]{1,128})$/;

/**
 * True when the URL parser reads the scheme `http` or `https` at the start of the destination. Like the parser, it skips
 * leading spaces and control characters, drops tabs and line breaks, and folds the case of the scheme. A destination that
 * fails this check would fail the parser or give another scheme, so the parser does not see it: its refusal is slow.
 */
function startsWithWebScheme(destination: string): boolean {
  let index = 0;
  while (index < destination.length && destination.charCodeAt(index) <= 32) index += 1;
  let scheme = '';
  for (; index < destination.length && scheme.length < 'https:'.length; index += 1) {
    const code = destination.charCodeAt(index);
    if (code === 9 || code === 10 || code === 13) continue;
    scheme += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : destination.charAt(index);
    if (code === 58) break;
  }
  return scheme === 'http:' || scheme === 'https:';
}

/** The target of a link destination, or `undefined` for a scheme that does not act (`javascript:`, `file:`, `command:`, ...). */
export function noteLinkTarget(destination: string): { readonly targetKind: NoteLinkKind; readonly target: string } | undefined {
  const agide = AGIDE_LINK.exec(destination);
  if (agide) return { targetKind: AGIDE_KINDS[agide[1] as string] as NoteLinkKind, target: agide[2] as string };
  if (destination.length > 2048 || !startsWithWebScheme(destination)) return undefined;
  const url = URL.parse(destination);
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') ? { targetKind: 'url', target: destination } : undefined;
}

/** The title a note takes from its text: the first heading, cut to the title limit; `undefined` without a heading. */
export function titleFromFacts(facts: MarkdownFacts): string | undefined {
  const text = facts.headings.find((heading) => heading.text !== '')?.text;
  return text === undefined ? undefined : cutAtCharacter(text, NOTE_TITLE_MAX);
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TASK_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]+/;

/*
 * The scanner reads each line in time proportional to its length: every search below moves forward only, or looks up a
 * position that one backward pass over the line computed, so no shape of a line makes it slow.
 */

/** The characters of `\s` in a JavaScript regular expression. */
function isSpace(code: number): boolean {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13);
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/** For each position, the first position at or after it whose character `stops` says; the length of the line when there is none. */
function nextWhere(line: string, stops: (code: number) => boolean): Int32Array {
  const next = new Int32Array(line.length + 1);
  next[line.length] = line.length;
  for (let index = line.length - 1; index >= 0; index -= 1) next[index] = stops(line.charCodeAt(index)) ? index : (next[index + 1] as number);
  return next;
}

/** The depth and text of an ATX heading line, or `undefined` for any other line. */
function atxHeading(line: string): { readonly depth: number; readonly text: string } | undefined {
  let index = 0;
  while (index < 3 && line[index] === ' ') index += 1;
  let hashes = 0;
  while (line[index + hashes] === '#') hashes += 1;
  if (hashes === 0 || hashes > 6) return undefined;
  index += hashes;
  if (index === line.length) return { depth: hashes, text: '' };
  if (line[index] !== ' ' && line[index] !== '\t') return undefined;
  const blankOrTab = (at: number): boolean => line[at] === ' ' || line[at] === '\t';
  while (blankOrTab(index)) index += 1;
  let end = line.length;
  while (end > index && blankOrTab(end - 1)) end -= 1;
  let closing = end;
  while (closing > index && line[closing - 1] === '#') closing -= 1;
  if (closing < end && closing > index && blankOrTab(closing - 1)) {
    while (blankOrTab(closing - 1)) closing -= 1;
    end = closing;
  }
  return { depth: hashes, text: line.slice(index, end).trim() };
}

/**
 * The line with every code span replaced by spaces: a run of backticks opens a span that the next run of the same length
 * closes. A backslash before a run takes its first backtick out of an opening; inside a span it is a character like any other.
 */
export function blankCodeSpans(line: string): string {
  const runs: { start: number; length: number }[] = [];
  for (let index = 0; index < line.length; ) {
    if (line[index] !== '`') {
      index += 1;
      continue;
    }
    const start = index;
    while (line[index] === '`') index += 1;
    runs.push({ start, length: index - start });
  }
  if (runs.length < 2) return line;
  const byLength = new Map<number, number[]>();
  for (const [order, run] of runs.entries()) {
    const same = byLength.get(run.length);
    if (same === undefined) byLength.set(run.length, [order]);
    else same.push(order);
  }
  const cursor = new Map<number, number>();
  const spans: { from: number; to: number }[] = [];
  for (let order = 0; order < runs.length; order += 1) {
    const { start, length } = runs[order] as { start: number; length: number };
    let backslashes = 0;
    while (line[start - 1 - backslashes] === '\\') backslashes += 1;
    const escaped = backslashes % 2;
    const run = { start: start + escaped, length: length - escaped };
    const same = byLength.get(run.length) ?? [];
    let at = cursor.get(run.length) ?? 0;
    while (at < same.length && (same[at] as number) <= order) at += 1;
    cursor.set(run.length, at);
    if (at === same.length) continue;
    const close = same[at] as number;
    const closing = runs[close] as { start: number; length: number };
    spans.push({ from: run.start, to: closing.start + closing.length });
    order = close;
  }
  let result = '';
  let last = 0;
  for (const span of spans) {
    result += line.slice(last, span.from) + ' '.repeat(span.to - span.from);
    last = span.to;
  }
  return result + line.slice(last);
}

interface Found {
  readonly at: number;
  readonly end: number;
  readonly destination: string;
}

/** Replaces the found ranges of `line` with spaces, so a later pass does not read them again. */
function blankFound(line: string, found: readonly Found[]): string {
  let result = '';
  let last = 0;
  for (const entry of found) {
    result += line.slice(last, entry.at) + ' '.repeat(entry.end - entry.at);
    last = entry.end;
  }
  return result + line.slice(last);
}

/** Inline links `[text](destination "title")`. */
function inlineLinks(line: string): Found[] {
  if (!line.includes('](')) return [];
  const escaped = new Uint8Array(line.length);
  for (let index = 1; index < line.length; index += 1) {
    if (line[index - 1] === '\\' && escaped[index - 1] === 0) escaped[index] = 1;
  }
  const closeBracket = new Int32Array(line.length + 1);
  closeBracket[line.length] = line.length;
  for (let index = line.length - 1; index >= 0; index -= 1) {
    closeBracket[index] = line[index] === ']' && escaped[index] === 0 ? index : closeBracket[index + 1] as number;
  }
  const nonSpace = nextWhere(line, (code) => !isSpace(code));
  const destinationEnd = nextWhere(line, (code) => isSpace(code) || code === 41 || code === 62);
  const doubleQuote = nextWhere(line, (code) => code === 34);
  const singleQuote = nextWhere(line, (code) => code === 39);
  const closeParen = (from: number): number => {
    const at = nonSpace[from] as number;
    return line[at] === ')' ? at + 1 : -1;
  };
  const afterDestination = (from: number): number => {
    const title = nonSpace[from] as number;
    const quote = line[title];
    if (title > from && (quote === '"' || quote === "'")) {
      const closing = (quote === '"' ? doubleQuote : singleQuote)[title + 1] as number;
      if (closing < line.length) {
        const end = closeParen(closing + 1);
        if (end !== -1) return end;
      }
    }
    return closeParen(from);
  };
  const resource = (open: number): { end: number; destination: string } | undefined => {
    const start = nonSpace[open + 1] as number;
    for (const from of line[start] === '<' ? [start + 1, start] : [start]) {
      const stop = destinationEnd[from] as number;
      if (stop === from) continue;
      const end = afterDestination(line[stop] === '>' ? stop + 1 : stop);
      if (end !== -1) return { end, destination: line.slice(from, stop) };
    }
    return undefined;
  };
  const found: Found[] = [];
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] !== '[' || escaped[index] === 1) continue;
    const close = closeBracket[index + 1] as number;
    if (close >= line.length || line[close + 1] !== '(') continue;
    const match = resource(close + 1);
    if (match === undefined) continue;
    found.push({ at: index, end: match.end, destination: match.destination });
    index = match.end - 1;
  }
  return found;
}

const isSchemeStart = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isSchemeChar = (code: number): boolean => isSchemeStart(code) || (code >= 48 && code <= 57) || code === 43 || code === 46 || code === 45;

/** Angle links `<scheme:destination>`. A search from one `<` never passes the next `<`. */
function angleLinks(line: string): Found[] {
  const found: Found[] = [];
  for (let index = line.indexOf('<'); index !== -1; index = line.indexOf('<', index + 1)) {
    if (!isSchemeStart(line.charCodeAt(index + 1))) continue;
    let colon = index + 2;
    while (colon < line.length && isSchemeChar(line.charCodeAt(colon))) colon += 1;
    if (line[colon] !== ':') continue;
    let end = colon + 1;
    while (end < line.length && !isSpace(line.charCodeAt(end)) && line[end] !== '<' && line[end] !== '>') end += 1;
    if (end === colon + 1 || line[end] !== '>') continue;
    found.push({ at: index, end: end + 1, destination: line.slice(index + 1, end) });
    index = end;
  }
  return found;
}

const URL_TRAILING = '.,;:!?\'"*_~';

/** A bare URL without trailing punctuation and without a closing parenthesis that has no opening one. */
function trimUrl(url: string): string {
  let opens = 0;
  let closes = 0;
  for (const char of url) {
    if (char === '(') opens += 1;
    else if (char === ')') closes += 1;
  }
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last !== undefined && URL_TRAILING.includes(last)) end -= 1;
    else if (last === ')' && closes > opens) {
      end -= 1;
      closes -= 1;
    } else return url.slice(0, end);
  }
}

const isUrlChar = (code: number): boolean => !isSpace(code) && code !== 60 && code !== 62 && code !== 91 && code !== 93;

/** Bare `http://` and `https://` URLs. */
function bareUrls(line: string): Found[] {
  const found: Found[] = [];
  for (let index = line.indexOf('http'); index !== -1; index = line.indexOf('http', index + 1)) {
    const scheme = line.startsWith('https://', index) ? 8 : line.startsWith('http://', index) ? 7 : 0;
    if (scheme === 0 || !isUrlChar(line.charCodeAt(index + scheme))) continue;
    let end = index + scheme;
    while (end < line.length && isUrlChar(line.charCodeAt(end))) end += 1;
    found.push({ at: index, end, destination: trimUrl(line.slice(index, end)) });
    index = end - 1;
  }
  return found;
}

/** The links of one line outside code spans, in column order. */
function linksOfLine(rawLine: string): string[] {
  let line = blankCodeSpans(rawLine);
  const found: Found[] = [];
  for (const pass of [inlineLinks, angleLinks, bareUrls]) {
    const more = pass(line);
    for (const entry of more) found.push(entry);
    line = blankFound(line, more);
  }
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.destination);
}

export const scanMarkdown: ExtractMarkdownFacts = (text) => {
  const headings: MarkdownHeading[] = [];
  const links: NoteLink[] = [];
  let fence: string | undefined;
  for (const [index, line] of text.split(/\r\n|\r|\n/u).entries()) {
    const number = index + 1;
    const fenceMark = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (fenceMark !== undefined && fenceMark[0] === fence[0] && fenceMark.length >= fence.length && line.trim() === fenceMark) fence = undefined;
      continue;
    }
    if (fenceMark !== undefined) {
      fence = fenceMark;
      continue;
    }
    const heading = atxHeading(line);
    if (heading !== undefined) headings.push({ ...heading, line: number });
    const taskLine = TASK_ITEM.test(line);
    for (const destination of linksOfLine(line)) {
      const target = noteLinkTarget(destination);
      if (target) links.push({ ...target, line: number, taskLine: taskLine && target.targetKind === 'task' });
    }
  }
  return { headings, links };
};
