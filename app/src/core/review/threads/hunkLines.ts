import type { Hunk } from '../schemas';

/** One line of a stored hunk with its number on each side; `null` where the side has no such line. */
export interface HunkLine {
  readonly mark: '+' | '-' | ' ';
  /** Without the mark; a `\r` at the end of the line stays. */
  readonly text: string;
  readonly oldNo: number | null;
  readonly newNo: number | null;
}

/** The lines of a hunk body, numbered from the `@@` starts as `anchorLines` numbers them; `\ No newline at end of file` counts on no side. */
export function hunkLines(hunk: Pick<Hunk, 'oldStart' | 'newStart' | 'body'>): HunkLine[] {
  const lines: HunkLine[] = [];
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  for (const line of hunk.body.split('\n')) {
    const mark = line[0];
    if (mark === '+') lines.push({ mark, text: line.slice(1), oldNo: null, newNo: newLine++ });
    else if (mark === '-') lines.push({ mark, text: line.slice(1), oldNo: oldLine++, newNo: null });
    else if (mark === ' ') lines.push({ mark, text: line.slice(1), oldNo: oldLine++, newNo: newLine++ });
  }
  return lines;
}

export const numberOn = (line: HunkLine, side: 'new' | 'old'): number | null => (side === 'new' ? line.newNo : line.oldNo);

/** Every line a side has inside the hunks of one file, by its number on that side. */
export function sideLines(hunks: readonly Pick<Hunk, 'oldStart' | 'newStart' | 'body'>[], side: 'new' | 'old'): Map<number, HunkLine> {
  const found = new Map<number, HunkLine>();
  for (const hunk of hunks) for (const line of hunkLines(hunk)) {
    const number = numberOn(line, side);
    if (number !== null) found.set(number, line);
  }
  return found;
}

/** `@@ -a,b +c,d @@ <section>`; the section is agent text. */
export function hunkHeaderOf(hunk: Pick<Hunk, 'oldStart' | 'oldLines' | 'newStart' | 'newLines' | 'section'>): string {
  const section = hunk.section === null || hunk.section.trim() === '' ? '' : ` ${hunk.section.trim()}`;
  return `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@${section}`;
}
