import { EDITOR_LIMITS } from '../../editor/limits';
import type { Hunk } from '../schemas';
import { numberOn, hunkLines } from './hunkLines';

export type RangeCheck =
  | { readonly ok: true; readonly hunkHash: string | null }
  | { readonly ok: false; readonly why: string };

/**
 * Whether a range of lines may carry a thread (0047 section 5.8). On the old side every line of the range is a removed or
 * context line of one stored hunk. On the new side the range may lie anywhere in the new text, and `hunkHash` is the hunk
 * that holds its first line, or null for a range outside every hunk. `newLineCount` is the number of lines of the new text
 * when the manager could read it; without it a new-side range outside the hunks cannot be checked and is refused.
 */
export function checkRange(hunks: readonly Hunk[], side: 'new' | 'old', startLine: number, endLine: number, newLineCount?: number): RangeCheck {
  if (endLine < startLine) return { ok: false, why: 'the range ends before it starts' };
  if (endLine - startLine >= EDITOR_LIMITS.rangeMaxLines) return { ok: false, why: `a comment covers at most ${String(EDITOR_LIMITS.rangeMaxLines)} lines` };
  const holding = hunks.find((hunk) => hunkLines(hunk).some((line) => numberOn(line, side) === startLine));
  if (side === 'old') {
    if (holding === undefined) return { ok: false, why: 'an old-side line must be a removed or context line of the diff' };
    const covered = new Set(hunkLines(holding).map((line) => numberOn(line, 'old')));
    for (let line = startLine; line <= endLine; line += 1) if (!covered.has(line)) return { ok: false, why: 'an old-side range must lie in one hunk' };
    return { ok: true, hunkHash: holding.hunkHash };
  }
  if (newLineCount === undefined) {
    const inDiff = new Set(hunks.flatMap((hunk) => hunkLines(hunk).map((line) => line.newNo)));
    for (let line = startLine; line <= endLine; line += 1) if (!inDiff.has(line)) return { ok: false, why: 'the line is not part of the diff, and the text of the file is not available to place it' };
  }
  if (newLineCount !== undefined && endLine > newLineCount) return { ok: false, why: 'the range ends after the last line of the file' };
  return { ok: true, hunkHash: holding?.hunkHash ?? null };
}
