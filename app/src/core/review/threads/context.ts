import { createHash } from 'node:crypto';
import { cutAtCharacter } from '../../inbox/text';
import { languageFor } from '../../editor/languages';
import { EDITOR_LIMITS } from '../../editor/limits';
import type { AnchorSnapshot, ChangesetId, Hunk, SnapshotLine, SymbolHit } from '../schemas';
import type { SymbolFinder } from '../types';
import { hunkHeaderOf, hunkLines, numberOn, sideLines, type HunkLine } from './hunkLines';

export interface ContextCommit {
  readonly id: ChangesetId;
  readonly baseCommit: string;
  readonly checkpointCommit: string;
}

export interface CaptureContextInput {
  readonly changeset: ContextCommit;
  readonly path: string;
  readonly side: 'new' | 'old';
  readonly startLine: number;
  readonly endLine: number;
  /** The stored hunks of the file, in order. */
  readonly hunks: readonly Hunk[];
  /** The whole text of the side when it could be read; only the new side's text is used. */
  readonly text?: string;
  /** The lexical symbol rule of w-threads; without it, or when it finds nothing, the hunk's section is the hit. */
  readonly symbolOf?: SymbolFinder;
}

export const reviewRef = (changesetId: string): string => `refs/agide/review/${changesetId}`;

/** A line cut to `EDITOR_LIMITS.lineMaxChars` characters without splitting a character. */
export function cutLine(text: string): string {
  return text.length <= EDITOR_LIMITS.lineMaxChars ? text : Array.from(text).slice(0, EDITOR_LIMITS.lineMaxChars).join('');
}

/** The hash a snapshot keeps of its selected lines: the side and the full text of the lines that the side has. */
export const selectedHash = (side: 'new' | 'old', texts: readonly string[]): string => createHash('sha256').update(`${side}\n${texts.join('\n')}`).digest('hex');

const SECTION_KINDS: readonly (readonly [RegExp, SymbolHit['kind']])[] = [
  [/\b(?:class)\b/u, 'class'],
  [/\b(?:interface)\b/u, 'interface'],
  [/\b(?:enum)\b/u, 'enum'],
  [/\b(?:struct)\b/u, 'struct'],
  [/\b(?:trait)\b/u, 'trait'],
  [/\b(?:impl)\b/u, 'impl'],
  [/\b(?:object)\b/u, 'object'],
  [/\b(?:mod|module|namespace)\b/u, 'module'],
  [/\b(?:type)\b/u, 'type'],
];

/** The hit that git's hunk section gives when the lexical rule finds nothing. */
export function sectionHit(hunk: Hunk, side: 'new' | 'old'): SymbolHit | undefined {
  const name = hunk.section?.trim();
  if (name === undefined || name === '') return undefined;
  return { name: cutAtCharacter(cutLine(name), 300), kind: SECTION_KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? 'function', line: side === 'new' ? hunk.newStart : hunk.oldStart, how: 'hunk_section' };
}

const toSnapshotLine = (line: HunkLine, side: 'new' | 'old', selected: boolean): SnapshotLine => ({ number: numberOn(line, side), mark: line.mark, text: cutLine(line.text), selected });

/** The lines of a hunk with the selection marked; a line the side lacks counts as selected between the first and the last selected line. */
function wholeLines(lines: readonly HunkLine[], side: 'new' | 'old', startLine: number, endLine: number): SnapshotLine[] {
  const inRange = (line: HunkLine): boolean => {
    const number = numberOn(line, side);
    return number !== null && number >= startLine && number <= endLine;
  };
  const first = lines.findIndex(inRange);
  const last = lines.findLastIndex(inRange);
  return lines.map((line, index) => toSnapshotLine(line, side, inRange(line) || (numberOn(line, side) === null && index > first && index < last)));
}

/** The lines the selection and a margin cover, from the hunk (the whole text is not used). */
function hunkContext(lines: readonly HunkLine[], side: 'new' | 'old', startLine: number, endLine: number): SnapshotLine[] {
  const all = wholeLines(lines, side, startLine, endLine);
  const first = all.findIndex((line) => line.selected);
  const last = all.findLastIndex((line) => line.selected);
  if (first < 0) return [];
  return all.slice(Math.max(0, first - EDITOR_LIMITS.contextLines), last + 1 + EDITOR_LIMITS.contextLines);
}

/** The lines of the new text with the selection and a margin; marks come from the hunks, lines outside every hunk are context. */
function textContext(text: string, marks: ReadonlyMap<number, HunkLine>, startLine: number, endLine: number): SnapshotLine[] {
  const lines = text.split('\n');
  const result: SnapshotLine[] = [];
  const from = Math.max(1, startLine - EDITOR_LIMITS.contextLines);
  const to = Math.min(lines.length, endLine + EDITOR_LIMITS.contextLines);
  for (let number = from; number <= to; number += 1) {
    const raw = lines[number - 1] as string;
    result.push({ number, mark: marks.get(number)?.mark === '+' ? '+' : ' ', text: cutLine(raw), selected: number >= startLine && number <= endLine });
  }
  return result;
}

/** Leaves out the middle of a selection longer than `selectedMaxLines`; returns the lines and how many selected lines went. */
function elide(lines: readonly SnapshotLine[], keep: number): { readonly lines: SnapshotLine[]; readonly elided: number } {
  const selected = lines.flatMap((line, index) => (line.selected ? [index] : []));
  if (selected.length <= EDITOR_LIMITS.selectedMaxLines) return { lines: [...lines], elided: 0 };
  const from = selected[keep] as number;
  const to = selected[selected.length - keep - 1] as number;
  const left = lines.filter((_, index) => index < from || index > to);
  return { lines: left, elided: selected.length - keep * 2 };
}

const sizeOf = (snapshot: AnchorSnapshot): number => JSON.stringify(snapshot).length;

/** Takes lines away until the snapshot fits `EDITOR_LIMITS.snapshotMaxChars`: context far from the selection first, then the middle of the selection. */
function fit(snapshot: AnchorSnapshot): AnchorSnapshot {
  let current = snapshot;
  while (sizeOf(current) > EDITOR_LIMITS.snapshotMaxChars) {
    const lines = [...current.lines];
    const first = lines.findIndex((line) => line.selected);
    const last = lines.findLastIndex((line) => line.selected);
    const before = first;
    const after = lines.length - 1 - last;
    if (before > 0 || after > 0) {
      if (before >= after) lines.shift();
      else lines.pop();
      current = { ...current, lines, wholeHunk: false };
      continue;
    }
    const selected = lines.flatMap((line, index) => (line.selected ? [index] : []));
    if (selected.length > 2) {
      const middle = selected[Math.floor(selected.length / 2)] as number;
      lines.splice(middle, 1);
      current = { ...current, lines, wholeHunk: false, elided: current.elided + 1 };
      continue;
    }
    current = { ...current, lines: lines.map((line) => ({ ...line, text: cutAtCharacter(line.text, Math.max(20, Math.floor(line.text.length / 2))) })), wholeHunk: false };
    if (lines.every((line) => line.text.length <= 20)) break;
  }
  return current;
}

/**
 * The context of a thread (0047 section 5.8), taken at creation and again at re-anchoring. The whole hunk when it has at most
 * `wholeHunkMaxLines` lines and holds the range; otherwise `contextLines` lines before and after, from the new text when
 * there is one and from the hunk when there is not. A selection over `selectedMaxLines` lines keeps its first and last
 * `elidedKeep` lines. The range must have passed `checkRange`.
 */
export function captureContext(input: CaptureContextInput): AnchorSnapshot {
  const { changeset, path, side, startLine, endLine, hunks } = input;
  const text = side === 'new' ? input.text : undefined;
  const holding = hunks.find((hunk) => hunkLines(hunk).some((line) => numberOn(line, side) === startLine));
  const holdingLines = holding === undefined ? [] : hunkLines(holding);
  const covered = new Set(holdingLines.map((line) => numberOn(line, side)));
  const insideHunk = holding !== undefined && covered.has(endLine);
  const whole = holding !== undefined && insideHunk && holdingLines.length <= EDITOR_LIMITS.wholeHunkMaxLines;
  let lines: SnapshotLine[];
  if (whole) lines = wholeLines(holdingLines, side, startLine, endLine);
  else if (text !== undefined) lines = textContext(text, sideLines(hunks, 'new'), startLine, endLine);
  else lines = hunkContext(holdingLines, side, startLine, endLine);

  const selectedTexts: string[] = [];
  const known = side === 'new' && text !== undefined ? undefined : sideLines(hunks, side);
  const textLines = side === 'new' && text !== undefined ? text.split('\n') : undefined;
  for (let number = startLine; number <= endLine; number += 1) {
    const raw = textLines === undefined ? known?.get(number)?.text : textLines[number - 1];
    if (raw !== undefined) selectedTexts.push(raw);
  }

  const kept = elide(lines, EDITOR_LIMITS.elidedKeep);
  const lexical = text === undefined || input.symbolOf === undefined ? undefined : input.symbolOf(text, startLine, languageFor(path));
  const symbol = lexical ?? (holding === undefined ? undefined : sectionHit(holding, side));
  const snapshot: AnchorSnapshot = {
    version: 1,
    baseCommit: changeset.baseCommit,
    checkpointCommit: changeset.checkpointCommit,
    ref: reviewRef(changeset.id),
    path,
    side,
    startLine,
    endLine,
    hunkHeader: holding === undefined ? null : hunkHeaderOf(holding),
    lines: kept.lines,
    wholeHunk: whole && kept.elided === 0,
    elided: kept.elided,
    ...(symbol === undefined ? {} : { symbol }),
    selectedSha256: selectedHash(side, selectedTexts),
  };
  return fit(snapshot);
}
