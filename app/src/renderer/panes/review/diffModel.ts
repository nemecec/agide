import { EDITOR_LIMITS } from '../../../core/editor/limits';
import type { ChangesetFile, Hunk, Severity, StoredFinding, ThreadRecord } from '../../../core/review/schemas';
import type { DecorationKind, DecorationSpec, LineRange, VisibleRanges } from '../../editor/types';
import { parseHunkLines } from './hunkModel';
import { plainText } from './plainText';
import { hunkShareInView } from './visibleDwell';

/**
 * Where the stored hunks of a file lie in the two texts of the diff, and the marks and zones that follow from it (0047
 * section 5.7). Git's hunks stay the units for seen marks, anchors and navigation; Monaco draws the lines.
 */

export interface RemovedRun {
  readonly oldRange: LineRange;
  /** The line of the new side that Monaco draws the run after in inline mode; 0 above the first line. */
  readonly afterNew: number;
}

export interface HunkGeometry {
  readonly hunk: Hunk;
  /** Added and context lines on the new side; undefined for a pure removal. */
  readonly newRange: LineRange | undefined;
  /** Context and removed lines on the old side; undefined for a pure addition. */
  readonly oldRange: LineRange | undefined;
  /** Added and removed lines. */
  readonly changed: number;
  /** The line of the new side that the header zone sits below. */
  readonly headerAfter: number;
  readonly removedRuns: readonly RemovedRun[];
  /** Old line to the new line it is drawn after in inline mode: its own line for a context line, the line before the run for a removed one. */
  readonly oldToNew: ReadonlyMap<number, number>;
  /** The old lines that a thread on the old side may cover: context and removed lines of this hunk. */
  readonly oldLines: ReadonlySet<number>;
}

const span = (range: LineRange): number => range.endLine - range.startLine + 1;

export function hunkGeometry(hunk: Hunk): HunkGeometry {
  const removedRuns: RemovedRun[] = [];
  const oldToNew = new Map<number, number>();
  const oldLines = new Set<number>();
  let changed = 0;
  let lastNew = hunk.newLines > 0 ? hunk.newStart - 1 : hunk.newStart;
  let run: { start: number; end: number; afterNew: number } | undefined;
  const closeRun = (): void => {
    if (run !== undefined) removedRuns.push({ oldRange: { startLine: run.start, endLine: run.end }, afterNew: run.afterNew });
    run = undefined;
  };
  for (const line of parseHunkLines(hunk)) {
    if (line.kind === 'note') continue;
    if (line.kind === 'del' && line.oldNo !== undefined) {
      changed += 1;
      oldLines.add(line.oldNo);
      oldToNew.set(line.oldNo, lastNew);
      if (run === undefined) run = { start: line.oldNo, end: line.oldNo, afterNew: lastNew };
      else run.end = line.oldNo;
      continue;
    }
    closeRun();
    if (line.newNo !== undefined) lastNew = line.newNo;
    if (line.kind === 'add') changed += 1;
    else if (line.oldNo !== undefined) {
      oldLines.add(line.oldNo);
      oldToNew.set(line.oldNo, line.newNo ?? lastNew);
    }
  }
  closeRun();
  return {
    hunk,
    newRange: hunk.newLines > 0 ? { startLine: hunk.newStart, endLine: hunk.newStart + hunk.newLines - 1 } : undefined,
    oldRange: hunk.oldLines > 0 ? { startLine: hunk.oldStart, endLine: hunk.oldStart + hunk.oldLines - 1 } : undefined,
    changed,
    headerAfter: hunk.newLines > 0 ? Math.max(hunk.newStart - 1, 0) : hunk.newStart,
    removedRuns,
    oldToNew,
    oldLines,
  };
}

/**
 * The share of a hunk's lines that the editors show: added and context lines in the modified editor, removed lines in the original
 * editor side by side, and in inline mode by the line of the modified editor they are drawn after (0047 section 5.7).
 */
export function hunkShare(geometry: HunkGeometry, visible: VisibleRanges, sideBySide: boolean): number {
  let weight = 0;
  let sum = 0;
  if (geometry.newRange !== undefined) {
    const lines = span(geometry.newRange);
    sum += hunkShareInView(geometry.newRange, visible.modified) * lines;
    weight += lines;
  }
  for (const run of geometry.removedRuns) {
    const lines = span(run.oldRange);
    const drawn = Math.max(run.afterNew, 1);
    sum += (sideBySide ? hunkShareInView(run.oldRange, visible.original) : hunkShareInView({ startLine: drawn, endLine: drawn }, visible.modified)) * lines;
    weight += lines;
  }
  return weight === 0 ? 0 : sum / weight;
}

export interface Placement {
  readonly editor: 'original' | 'modified';
  readonly afterLine: number;
}

/**
 * Where a zone for a line sits. A line of the new side is in the modified editor. A line of the old side is in the original
 * editor side by side; inline, the original editor is a gutter, so the zone goes to the modified editor, after the line that
 * Monaco draws the removed block after.
 */
export function placeLine(side: 'new' | 'old', line: number, geometries: readonly HunkGeometry[], sideBySide: boolean): Placement | undefined {
  if (side === 'new') return { editor: 'modified', afterLine: line };
  if (sideBySide) return { editor: 'original', afterLine: line };
  for (const geometry of geometries) {
    const after = geometry.oldToNew.get(line);
    if (after !== undefined) return { editor: 'modified', afterLine: after };
  }
  return undefined;
}

/**
 * Whether a zone after the line starts inside the viewport, where Monaco shows it. Monaco lists only the lines it shows whole; a
 * zone after the last one may start at the bottom edge, so it counts as out of view, and centring its line also shows the
 * composer whole.
 */
export function zoneInView(place: Placement, visible: VisibleRanges): boolean {
  return visible[place.editor].some((range) => place.afterLine >= range.startLine && place.afterLine < range.endLine);
}

export const findingKind = (severity: Severity): DecorationKind => (severity === 'blocker' || severity === 'major' ? 'finding-danger' : severity === 'minor' ? 'finding-warning' : 'finding-info');

export interface SideDecorations {
  readonly original: readonly DecorationSpec[];
  readonly modified: readonly DecorationSpec[];
}

export interface MarkInput {
  readonly geometries: readonly HunkGeometry[];
  readonly seen: ReadonlySet<string>;
  readonly findings: readonly StoredFinding[];
  readonly threads: readonly ThreadRecord[];
  readonly sideBySide: boolean;
  /** The old side is another changeset's text, so nothing is drawn on it. */
  readonly sincePrevious?: boolean;
  /** The hunk of the line-by-line walk that has the focus outline. */
  readonly focusHash?: string | undefined;
}

/** Gutter bars for the hunks, glyphs for the findings, shades for the threads, and the outline of the walk's current hunk. */
export function markDecorations(input: MarkInput): SideDecorations {
  const original: DecorationSpec[] = [];
  const modified: DecorationSpec[] = [];
  const oldUsable = input.sideBySide && input.sincePrevious !== true;
  for (const geometry of input.geometries) {
    const seen = input.seen.has(geometry.hunk.hunkHash);
    const spec = (range: LineRange): DecorationSpec => ({ id: `hunk-${String(geometry.hunk.idx)}`, kind: seen ? 'hunk-seen' : 'hunk-unseen', label: seen ? 'Hunk seen' : 'Hunk not seen', ...range });
    if (geometry.newRange !== undefined) modified.push(spec(geometry.newRange));
    else if (geometry.oldRange !== undefined && oldUsable) original.push(spec(geometry.oldRange));
    if (geometry.hunk.hunkHash === input.focusHash && geometry.newRange !== undefined) modified.push({ id: 'walk-focus', kind: 'walk-focus', label: 'Current hunk of the walk', ...geometry.newRange });
  }
  for (const finding of input.findings) {
    const placed = placeLine(finding.side, finding.line, input.geometries, input.sideBySide);
    if (placed === undefined || (finding.side === 'old' && !oldUsable)) continue;
    (placed.editor === 'original' ? original : modified).push({ id: `finding-${String(finding.idx)}`, kind: findingKind(finding.severity), label: `${finding.severity}: ${plainText(finding.title)}`, startLine: finding.line, endLine: finding.line });
  }
  for (const thread of input.threads) {
    const { anchor } = thread;
    if (anchor.level !== 'line' || thread.anchorState === 'outdated') continue;
    if (anchor.side === 'old' && !oldUsable) continue;
    (anchor.side === 'old' ? original : modified).push({ id: `thread-${thread.id}`, kind: 'thread', label: 'Comment thread', startLine: anchor.startLine, endLine: anchor.endLine });
  }
  return { original, modified };
}

/** The index of the hunk that holds a line of the new side or the old side, or -1. */
export function hunkAtLine(geometries: readonly HunkGeometry[], side: 'new' | 'old', line: number): number {
  const found = geometries.findIndex((geometry) => {
    const range = side === 'new' ? geometry.newRange : geometry.oldRange;
    return range !== undefined && line >= range.startLine && line <= range.endLine;
  });
  return found;
}

/** The index of the first hunk that begins at or after a line of the new side, or the last hunk when none does; -1 without hunks. */
export function hunkNearLine(geometries: readonly HunkGeometry[], line: number): number {
  if (geometries.length === 0) return -1;
  const after = geometries.findIndex((geometry) => (geometry.newRange?.startLine ?? geometry.headerAfter + 1) >= line);
  return after === -1 ? geometries.length - 1 : after;
}

export type RangeCheck = { readonly ok: true; readonly side: 'new' | 'old'; readonly startLine: number; readonly endLine: number } | { readonly ok: false; readonly reason: string };

/** Whether a selection can carry a line thread (0047 sections 5.7 and 5.8): not in the diff since the previous changeset, not in a large file, at most the range limit, and on the old side only context and removed lines of one hunk. */
export function lineTarget(input: { readonly side: 'new' | 'old'; readonly startLine: number; readonly endLine: number; readonly geometries: readonly HunkGeometry[]; readonly file: Pick<ChangesetFile, 'kind'>; readonly sincePrevious: boolean }): RangeCheck {
  const { side, startLine, endLine } = input;
  if (input.sincePrevious) return { ok: false, reason: 'A line cannot be commented while the diff shows the changes since the previous changeset.' };
  if (input.file.kind === 'large') return { ok: false, reason: 'A large file takes comments on the file only.' };
  if (endLine - startLine + 1 > EDITOR_LIMITS.rangeMaxLines) return { ok: false, reason: `A comment covers at most ${String(EDITOR_LIMITS.rangeMaxLines)} lines.` };
  if (side === 'old') {
    const inOneHunk = input.geometries.some((geometry) => {
      for (let line = startLine; line <= endLine; line += 1) if (!geometry.oldLines.has(line)) return false;
      return true;
    });
    if (!inOneHunk) return { ok: false, reason: 'A comment on the old side needs lines of one hunk that were removed or kept.' };
  }
  return { ok: true, side, startLine, endLine };
}

export const lineLabel = (side: 'new' | 'old', startLine: number, endLine: number): string => `${side === 'old' ? 'old ' : ''}${startLine === endLine ? `line ${String(startLine)}` : `lines ${String(startLine)} to ${String(endLine)}`}`;

export interface PlacedThreads {
  readonly placed: readonly { readonly thread: ThreadRecord; readonly placement: Placement }[];
  /** Threads that show above the first line: file threads, outdated threads, and old-side threads when the old side is another changeset's text or has no place inline. */
  readonly fileLevel: readonly ThreadRecord[];
}

/** Sorts the threads of a file into those that sit under the last line of their range and those that sit above the first line. */
export function placeThreads(threads: readonly ThreadRecord[], geometries: readonly HunkGeometry[], sideBySide: boolean, sincePrevious: boolean): PlacedThreads {
  const placed: { thread: ThreadRecord; placement: Placement }[] = [];
  const fileLevel: ThreadRecord[] = [];
  for (const thread of threads) {
    const { anchor } = thread;
    const placement = anchor.level !== 'line' || thread.anchorState === 'outdated' || (sincePrevious && anchor.side === 'old') ? undefined : placeLine(anchor.side, anchor.endLine, geometries, sideBySide);
    if (placement === undefined || anchor.level !== 'line') fileLevel.push(thread);
    else placed.push({ thread, placement });
  }
  return { placed, fileLevel };
}
