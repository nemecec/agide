import type { AnchorSnapshot, ChangesetFile, Hunk, ThreadAnchor, ThreadRecord } from '../schemas';
import type { SymbolFinder } from '../types';
import { captureContext, cutLine, selectedHash, type ContextCommit } from './context';
import { hunkLines, numberOn } from './hunkLines';

/** The changeset a thread is anchored in now. */
export interface ReanchorFrom {
  readonly files: readonly ChangesetFile[];
  readonly hunks: readonly Hunk[];
}

/** The changeset that supersedes it. */
export interface ReanchorTo {
  readonly changeset: ContextCommit;
  readonly files: readonly ChangesetFile[];
  readonly hunks: readonly Hunk[];
  /** The whole text of a side of a file of this changeset, when the manager could read it. */
  readonly textOf?: (fileIdx: number, side: 'new' | 'old') => string | undefined;
  readonly symbolOf?: SymbolFinder;
}

export type ReanchorResult =
  | {
      readonly kind: 'current' | 'moved';
      readonly anchor: ThreadAnchor;
      /** The snapshot taken again for the new checkpoint; absent for a changeset thread, which has none. */
      readonly snapshot?: AnchorSnapshot;
      /** The snapshot before a move, for the view's "was here". */
      readonly previousSnapshot?: AnchorSnapshot;
    }
  | { readonly kind: 'outdated' };

type LineAnchor = Extract<ThreadAnchor, { level: 'line' }>;

/** The file of the new changeset that carries the path on: the same path, or the new path of a rename that started at it. */
function followPath(files: readonly ChangesetFile[], path: string): ChangesetFile | undefined {
  return files.find((file) => file.newPath === path) ?? files.find((file) => file.status === 'R' && file.oldPath === path && file.newPath !== null);
}

const pathOf = (file: ChangesetFile): string => file.newPath ?? (file.oldPath as string);

/** Positions at which a block of lines that hashes like the thread's selection starts in a list of lines. */
function matchesIn(side: 'new' | 'old', lines: readonly string[], count: number, first: string, hash: string): number[] {
  const found: number[] = [];
  for (let at = 0; at + count <= lines.length; at += 1) {
    if (cutLine(lines[at] as string) !== first) continue;
    if (selectedHash(side, lines.slice(at, at + count)) === hash) found.push(at);
  }
  return found;
}

function lineOutcome(thread: { readonly anchor: LineAnchor; readonly snapshot: ThreadRecord['snapshot'] }, from: ReanchorFrom, to: ReanchorTo): ReanchorResult {
  const { anchor } = thread;
  const file = followPath(to.files, anchor.filePath);
  if (file === undefined || file.kind === 'large') return { kind: 'outdated' };
  const filePath = pathOf(file);
  const hunks = to.hunks.filter((hunk) => hunk.fileIdx === file.idx);
  const text = to.textOf?.(file.idx, 'new');
  const previous = 'lines' in thread.snapshot ? thread.snapshot : undefined;
  const count = anchor.endLine - anchor.startLine + 1;
  const take = (startLine: number, hunkHash: string | null, kind: 'current' | 'moved'): ReanchorResult => {
    const next: LineAnchor = { ...anchor, filePath, fileIdx: file.idx, startLine, endLine: startLine + count - 1, hunkHash };
    const snapshot = captureContext({ changeset: to.changeset, path: filePath, side: anchor.side, startLine: next.startLine, endLine: next.endLine, hunks, ...(text === undefined ? {} : { text }), ...(to.symbolOf === undefined ? {} : { symbolOf: to.symbolOf }) });
    return { kind, anchor: next, snapshot, ...(kind === 'moved' && previous !== undefined ? { previousSnapshot: previous } : {}) };
  };

  // The same hunk in the new changeset: the same offsets inside it.
  const oldHunk = anchor.hunkHash === null ? undefined : from.hunks.find((hunk) => hunk.fileIdx === anchor.fileIdx && hunk.hunkHash === anchor.hunkHash);
  const sameHunk = anchor.hunkHash === null ? undefined : hunks.find((hunk) => hunk.hunkHash === anchor.hunkHash);
  if (oldHunk !== undefined && sameHunk !== undefined) {
    const startOf = (hunk: Hunk): number => (anchor.side === 'new' ? hunk.newStart : hunk.oldStart);
    const startLine = startOf(sameHunk) + (anchor.startLine - startOf(oldHunk));
    const covered = new Set(hunkLines(sameHunk).map((line) => numberOn(line, anchor.side)));
    const fits = Array.from({ length: count }, (_, index) => startLine + index).every((number) => covered.has(number));
    if (fits) return take(startLine, sameHunk.hunkHash, startLine === anchor.startLine && file.idx === anchor.fileIdx && filePath === anchor.filePath ? 'current' : 'moved');
  }

  // Otherwise the selected lines must occur exactly once where a thread may lie.
  if (previous === undefined) return { kind: 'outdated' };
  const first = previous.lines.find((line) => line.selected && line.number === anchor.startLine);
  if (first === undefined) return { kind: 'outdated' };
  if (anchor.side === 'new') {
    if (text === undefined) return { kind: 'outdated' };
    const found = matchesIn('new', text.split('\n'), count, first.text, previous.selectedSha256);
    if (found.length !== 1) return { kind: 'outdated' };
    const startLine = (found[0] as number) + 1;
    const holding = hunks.find((hunk) => hunkLines(hunk).some((line) => line.newNo === startLine));
    return take(startLine, holding?.hunkHash ?? null, 'moved');
  }
  const candidates = hunks.flatMap((hunk) => {
    const lines = hunkLines(hunk).filter((line) => line.oldNo !== null);
    return matchesIn('old', lines.map((line) => line.text), count, first.text, previous.selectedSha256).map((at) => ({ hunk, startLine: lines[at]?.oldNo as number }));
  });
  if (candidates.length !== 1) return { kind: 'outdated' };
  const [only] = candidates as [(typeof candidates)[number]];
  return take(only.startLine, only.hunk.hunkHash, 'moved');
}

/**
 * Where a thread points in the changeset that supersedes the one it was anchored in (0047 section 5.8), run for every
 * thread that is not resolved. A file thread follows the path through a rename and is outdated when the file is gone from
 * the changeset; a changeset thread carries over. A line thread follows the same hunk by its offsets, then the one
 * unique place where its selected lines occur, and is outdated otherwise.
 */
export function reanchor(thread: { readonly anchor: ThreadAnchor; readonly snapshot: ThreadRecord['snapshot'] }, from: ReanchorFrom, to: ReanchorTo): ReanchorResult {
  const { anchor } = thread;
  if (anchor.level === 'changeset') return { kind: 'current', anchor };
  if (anchor.level === 'file') {
    const file = followPath(to.files, anchor.filePath);
    return file === undefined ? { kind: 'outdated' } : { kind: file.idx === anchor.fileIdx && pathOf(file) === anchor.filePath ? 'current' : 'moved', anchor: { level: 'file', filePath: pathOf(file), fileIdx: file.idx } };
  }
  return lineOutcome({ anchor, snapshot: thread.snapshot }, from, to);
}
