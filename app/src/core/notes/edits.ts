import { lineEndingOf, withLineEnding } from '../editor/lineEndings';
import type { NoteChange, RebaseResult, TextChange } from './types';

/**
 * The text of a note with an agent's change applied (0044 section 4.6). Pure: the services call it for the check
 * when an edit arrives, for the diff of a card and for the decision.
 */

/** Gives the text of a change the line ending of `note`, when all lines of `note` have one. Agents write LF, also into a CRLF text. */
function fitterOf(note: string): (text: string) => string {
  const ending = lineEndingOf(note);
  return ending === undefined || ending === 'mixed' ? (text) => text : (text) => withLineEnding(text, ending);
}

/** `current` with `text` after it, one newline between unless `current` is empty or ends with one; the lines of `text` end as those of `current` do. */
export function appendText(current: string, text: string): string {
  return current + fitterOf(current)(current === '' || current.endsWith('\n') ? text : `\n${text}`);
}

interface Range {
  readonly change: number;
  readonly start: number;
  readonly end: number;
}

/**
 * Applies the replacements to `text`. Each `oldText` must occur exactly once (overlapping occurrences count), and the
 * matched ranges must not overlap; ranges that touch are allowed. A failure names the change by its index in `changes`:
 * the first change in list order that is missing or ambiguous, else, for an overlap, the later of the two in list order.
 * An empty `oldText` occurs at every position, so it is ambiguous. The lines of a change take the line ending of the text.
 */
export function applyChanges(text: string, changes: readonly TextChange[], rebased = false): RebaseResult {
  const fitted = fitterOf(text);
  const ranges: Range[] = [];
  for (const [change, { oldText: given }] of changes.entries()) {
    const oldText = fitted(given);
    const start = text.indexOf(oldText);
    if (start < 0) return { ok: false, reason: 'not_found', change };
    if (text.indexOf(oldText, start + 1) >= 0) return { ok: false, reason: 'ambiguous', change };
    ranges.push({ change, start, end: start + oldText.length });
  }
  const ordered = [...ranges].sort((a, b) => a.start - b.start);
  for (let n = 1; n < ordered.length; n += 1) {
    const earlier = ordered[n - 1] as Range;
    const later = ordered[n] as Range;
    if (earlier.end > later.start) return { ok: false, reason: 'overlap', change: Math.max(earlier.change, later.change) };
  }
  let result = '';
  let at = 0;
  for (const range of ordered) {
    result += text.slice(at, range.start) + fitted((changes[range.change] as TextChange).newText);
    at = range.end;
  }
  return { ok: true, text: result + text.slice(at), rebased };
}

/**
 * The rebase rule: an append always applies to the current text. An edit applies to the text of its base revision when
 * the note is still at that revision; when it moved on, each `oldText` must still occur exactly once in the current
 * text and the matched ranges must not overlap, and the result says `rebased`.
 */
export function applyNoteChange(current: string, change: NoteChange, currentRevision: number): RebaseResult {
  if (change.kind === 'append') return { ok: true, text: appendText(current, change.text), rebased: false };
  return applyChanges(current, change.changes, change.baseRevision !== currentRevision);
}

/** The sentence of an `invalid_input` answer for an edit that does not fit its base; the index names the change. */
export function describeEditFailure(failure: Extract<RebaseResult, { ok: false }>): string {
  const what = { not_found: 'does not occur in the text', ambiguous: 'occurs more than once in the text', overlap: 'overlaps another change' }[failure.reason];
  return `changes[${failure.change}]: oldText ${what}; each oldText must occur exactly once and no two changes may overlap`;
}
