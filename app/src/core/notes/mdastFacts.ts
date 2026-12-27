import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { noteLinkTarget, scanMarkdown, type ExtractMarkdownFacts, type MarkdownFacts, type MarkdownHeading } from './markdown';
import type { NoteLink } from './types';

/**
 * The extraction of Markdown facts on mdast (0044 section 4.10): headings and links of the tree that
 * `mdast-util-from-markdown` builds with the GFM extension. It satisfies `describeMarkdownFactsContract`. Raw HTML
 * nodes and images are not links: the rendered view shows both as text.
 */

/** The part of an mdast node this file reads; the package types are not a direct dependency. */
interface MdNode {
  readonly type: string;
  readonly children?: readonly MdNode[];
  readonly value?: string;
  readonly url?: string;
  readonly depth?: number;
  readonly checked?: boolean | null;
  readonly position?: { readonly start: { readonly line: number } };
}

const OPTIONS = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

function plainText(node: MdNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (node.type === 'image') return '';
  return (node.children ?? []).map(plainText).join('');
}

export const extractMdastFacts: ExtractMarkdownFacts = (text) => {
  const headings: MarkdownHeading[] = [];
  const links: NoteLink[] = [];
  const visit = (node: MdNode, inTaskItem: boolean): void => {
    if (node.type === 'heading') {
      headings.push({ depth: node.depth ?? 1, text: plainText(node).trim(), line: node.position?.start.line ?? 1 });
    } else if (node.type === 'link' || node.type === 'definition') {
      const target = noteLinkTarget(node.url ?? '');
      if (target) links.push({ ...target, line: node.position?.start.line ?? 1, taskLine: inTaskItem && target.targetKind === 'task' });
    }
    const task = node.type === 'listItem' ? typeof node.checked === 'boolean' : inTaskItem;
    for (const child of node.children ?? []) visit(child, task);
  };
  visit(fromMarkdown(text, OPTIONS) as unknown as MdNode, false);
  return { headings, links };
};

/**
 * mdast is not linear on some shapes: `]` characters cost it the square of their number within a block, setext headings the
 * square of the lines of the text, list items more than their number (most of all lines with several list markers), runs of
 * emphasis markers and deep nesting more, and the nesting of quotes overflows its stack. The services extract at every
 * change on the main thread and agents write text, so mdast reads a text only within these bounds. The slowest text found
 * within them, a table row of 10,000 characters with reference starts among its cells, took 83 ms on a loaded machine
 * (docs/measurements/w-notes.md, fix round 3). Any other text is read by the line scanner, which is linear, after mdast has
 * read its first lines when they are within the bounds.
 */
export const MDAST_MAX_CHARS = 10_000;
export const MDAST_MAX_LINES = 1_000;
/** Quote markers and list markers on one line, with two columns of indentation counting as one level. */
export const MDAST_MAX_NESTING = 16;
/** Quote and list markers that open a container, in the whole text. */
export const MDAST_MAX_CONTAINER_MARKERS = 1_000;
/** Consecutive `*`, `_` and `~` characters. */
export const MDAST_MAX_MARKER_RUN = 32;
/** `*`, `_` and `~` characters between two blank lines. */
export const MDAST_MAX_MARKERS_PER_BLOCK = 1_000;
/** `[` and `]` characters between two blank lines. */
export const MDAST_MAX_BRACKETS_PER_BLOCK = 400;
/** Backticks between two blank lines. */
export const MDAST_MAX_BACKTICKS_PER_BLOCK = 400;

const isBlank = (line: string): boolean => line.trim() === '';

/** The length of the list marker at `index` (`-`, `*`, `+` or a number with `.` or `)`, then a space or the end of the line), or 0. */
function listMarkerLength(line: string, index: number): number {
  let end = index;
  const first = line[index];
  if (first === '-' || first === '*' || first === '+') end += 1;
  else {
    while (end < line.length && end - index < 9 && line[end] !== undefined && line[end]! >= '0' && line[end]! <= '9') end += 1;
    if (end === index || (line[end] !== '.' && line[end] !== ')')) return 0;
    end += 1;
  }
  return end === line.length || line[end] === ' ' || line[end] === '\t' ? end - index : 0;
}

/** The quote and list markers that open containers at the start of a line, and their depth: the markers plus one level for two columns of indentation before the first. */
function containersOf(line: string): { readonly markers: number; readonly depth: number } {
  let index = 0;
  let markers = 0;
  let indent = 0;
  for (;;) {
    let column = 0;
    while (line[index] === ' ' || line[index] === '\t') {
      column += line[index] === '\t' ? 4 : 1;
      index += 1;
    }
    if (markers === 0) indent = column;
    const marker = line[index] === '>' ? 1 : listMarkerLength(line, index);
    if (marker === 0) break;
    markers += 1;
    index += marker;
    if (markers > MDAST_MAX_NESTING) break;
  }
  return { markers, depth: markers === 0 ? 0 : markers + Math.floor(indent / 2) };
}

interface LineCounts {
  /** The longest run of `*`, `_` and `~`. */
  run: number;
  markers: number;
  brackets: number;
  backticks: number;
}

function countsOf(line: string): LineCounts {
  const counts = { run: 0, markers: 0, brackets: 0, backticks: 0 };
  let run = 0;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code === 42 || code === 95 || code === 126) {
      run += 1;
      counts.markers += 1;
      if (run > counts.run) counts.run = run;
      continue;
    }
    run = 0;
    if (code === 91 || code === 93) counts.brackets += 1;
    else if (code === 96) counts.backticks += 1;
  }
  return counts;
}

/** True when mdast takes the text in bounded time: the size, the lines, the nesting, the container markers and the markers of each block are within the limits above. */
export function withinMdastBounds(text: string, maxChars = MDAST_MAX_CHARS): boolean {
  if (text.length > maxChars) return false;
  const lines = text.split(/\r\n|\r|\n/u);
  if (lines.length > MDAST_MAX_LINES) return false;
  const block = { markers: 0, brackets: 0, backticks: 0 };
  let containers = 0;
  for (const line of lines) {
    if (isBlank(line)) {
      block.markers = 0;
      block.brackets = 0;
      block.backticks = 0;
      continue;
    }
    const opened = containersOf(line);
    if (opened.depth > MDAST_MAX_NESTING) return false;
    containers += opened.markers;
    if (containers > MDAST_MAX_CONTAINER_MARKERS) return false;
    const counts = countsOf(line);
    block.markers += counts.markers;
    block.brackets += counts.brackets;
    block.backticks += counts.backticks;
    if (counts.run > MDAST_MAX_MARKER_RUN || block.markers > MDAST_MAX_MARKERS_PER_BLOCK) return false;
    if (block.brackets > MDAST_MAX_BRACKETS_PER_BLOCK || block.backticks > MDAST_MAX_BACKTICKS_PER_BLOCK) return false;
  }
  return true;
}

/** The first part of a text that mdast may read: its whole lines within the size limit, and how many lines that is. */
function headOf(text: string): { readonly text: string; readonly lines: number } | undefined {
  const within = text.slice(0, MDAST_MAX_CHARS);
  const end = Math.max(within.lastIndexOf('\n'), within.lastIndexOf('\r')) + 1;
  if (end === 0) return undefined;
  const head = text.slice(0, end);
  return { text: head, lines: head.split(/\r\n|\r|\n/u).length - 1 };
}

/**
 * The extraction the services use. mdast reads a text within the bounds. Any other text is read by the line scanner, except for
 * the lines of its first part, which mdast reads when that part is within the bounds, so the title and the links at the start of
 * a long note are those mdast gives. A text on which mdast fails goes to the scanner. It never throws.
 */
export function createNoteFactsExtractor(mdast: ExtractMarkdownFacts = extractMdastFacts): ExtractMarkdownFacts {
  const bounded = (text: string): MarkdownFacts | undefined => {
    if (!withinMdastBounds(text)) return undefined;
    try {
      return mdast(text);
    } catch {
      // mdast gave up on this text; the scanner reads it.
      return undefined;
    }
  };
  return (text) => {
    const whole = bounded(text);
    if (whole !== undefined) return whole;
    const scanned = scanMarkdown(text);
    const head = headOf(text);
    const first = head === undefined ? undefined : bounded(head.text);
    if (head === undefined || first === undefined) return scanned;
    return {
      headings: [...first.headings, ...scanned.headings.filter((heading) => heading.line > head.lines)],
      links: [...first.links, ...scanned.links.filter((link) => link.line > head.lines)],
    };
  };
}

export const extractNoteFacts: ExtractMarkdownFacts = createNoteFactsExtractor();
