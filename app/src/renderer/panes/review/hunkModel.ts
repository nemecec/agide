import type { Hunk } from '../../../core/review/schemas';

export type LineKind = 'add' | 'del' | 'ctx' | 'note';

export interface DiffLine {
  readonly index: number;
  readonly kind: LineKind;
  readonly oldNo?: number;
  readonly newNo?: number;
  /** The line without its prefix and without a trailing carriage return. */
  readonly text: string;
  readonly crlf: boolean;
}

/** Splits a hunk body into numbered lines; the numbers follow the `@@` starts, as the anchors of a thread do. */
export function parseHunkLines(hunk: Pick<Hunk, 'oldStart' | 'newStart' | 'body'>): DiffLine[] {
  const rows = hunk.body.split('\n');
  if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  let oldNo = hunk.oldStart;
  let newNo = hunk.newStart;
  return rows.map((row, index): DiffLine => {
    const crlf = row.endsWith('\r');
    const content = crlf ? row.slice(0, -1) : row;
    const mark = content[0];
    const text = content.slice(1);
    if (mark === '+') return { index, kind: 'add', newNo: newNo++, text, crlf };
    if (mark === '-') return { index, kind: 'del', oldNo: oldNo++, text, crlf };
    if (mark === '\\') return { index, kind: 'note', text: text.trim(), crlf: false };
    return { index, kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: mark === ' ' || mark === undefined ? text : content, crlf };
  });
}
