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

/** The target of a link destination, or `undefined` for a scheme that does not act (`javascript:`, `file:`, `command:`, ...). */
export function noteLinkTarget(destination: string): { readonly targetKind: NoteLinkKind; readonly target: string } | undefined {
  const agide = AGIDE_LINK.exec(destination);
  if (agide) return { targetKind: AGIDE_KINDS[agide[1] as string] as NoteLinkKind, target: agide[2] as string };
  if (destination.length > 2048) return undefined;
  try {
    const url = new URL(destination);
    return url.protocol === 'http:' || url.protocol === 'https:' ? { targetKind: 'url', target: destination } : undefined;
  } catch {
    return undefined;
  }
}

/** The title a note takes from its text: the first heading, cut to the title limit; `undefined` without a heading. */
export function titleFromFacts(facts: MarkdownFacts): string | undefined {
  const text = facts.headings.find((heading) => heading.text !== '')?.text;
  return text === undefined ? undefined : text.slice(0, NOTE_TITLE_MAX);
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const TASK_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]+/;
const INLINE_LINK = /\[[^\]\n]*\]\(\s*<?([^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const ANGLE_LINK = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+)>/g;
const BARE_URL = /https?:\/\/[^\s<>[\]]+/g;
const CODE_SPAN = /(`+)(?:(?!\1)[\s\S])*?\1/g;

const blank = (text: string): string => text.replace(CODE_SPAN, (span) => ' '.repeat(span.length));

function trimUrl(url: string): string {
  let result = url;
  for (;;) {
    const last = result.at(-1);
    if (last !== undefined && '.,;:!?\'"*_~'.includes(last)) result = result.slice(0, -1);
    else if (last === ')' && result.split(')').length > result.split('(').length) result = result.slice(0, -1);
    else return result;
  }
}

/** The links of one line outside code spans, in column order. */
function linksOfLine(rawLine: string): string[] {
  let line = blank(rawLine);
  const found: { at: number; destination: string }[] = [];
  const take = (pattern: RegExp, destination: (match: RegExpExecArray) => string): void => {
    line = line.replace(pattern, (...args: unknown[]) => {
      const match = args.slice(0, -2) as unknown as RegExpExecArray;
      const at = args.at(-2) as number;
      found.push({ at, destination: destination(match) });
      return ' '.repeat((match[0] as string).length);
    });
  };
  take(INLINE_LINK, (match) => match[1] as string);
  take(ANGLE_LINK, (match) => match[1] as string);
  take(BARE_URL, (match) => trimUrl(match[0] as string));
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
    const heading = HEADING.exec(line);
    if (heading) headings.push({ depth: (heading[1] as string).length, text: (heading[2] ?? '').trim(), line: number });
    const taskLine = TASK_ITEM.test(line);
    for (const destination of linksOfLine(line)) {
      const target = noteLinkTarget(destination);
      if (target) links.push({ ...target, line: number, taskLine: taskLine && target.targetKind === 'task' });
    }
  }
  return { headings, links };
};
