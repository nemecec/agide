import { describe, expect, it } from 'vitest';
import { anchorLines } from '../../../core/review/anchors';
import { parseHunkLines } from './hunkModel';

describe('parseHunkLines', () => {
  const hunk = { oldStart: 10, newStart: 20, body: ' keep\n-old\n+new\n+more\n keep two\n\\ No newline at end of file' };

  it('numbers both sides from the hunk header and keeps the kind of every line', () => {
    const lines = parseHunkLines(hunk);
    expect(lines.map((line) => [line.kind, line.oldNo, line.newNo, line.text]), 'kind, numbers and text per line').toEqual([
      ['ctx', 10, 20, 'keep'],
      ['del', 11, undefined, 'old'],
      ['add', undefined, 21, 'new'],
      ['add', undefined, 22, 'more'],
      ['ctx', 12, 23, 'keep two'],
      ['note', undefined, undefined, 'No newline at end of file'],
    ]);
  });

  it('flags a line that ends with a carriage return and drops the carriage return from its text', () => {
    const [line] = parseHunkLines({ oldStart: 1, newStart: 1, body: '+windows\r' });
    expect(line, 'a CRLF line').toMatchObject({ kind: 'add', text: 'windows', crlf: true });
  });

  it('agrees with the anchors the review commands accept', () => {
    const anchors = anchorLines(hunk);
    for (const line of parseHunkLines(hunk)) {
      if (line.kind === 'del') expect(anchors.oldSide.has(line.oldNo ?? -1), `old line ${String(line.oldNo)} is an anchor the manager accepts`).toBe(true);
      if (line.kind === 'add' || line.kind === 'ctx') expect(anchors.newSide.has(line.newNo ?? -1), `new line ${String(line.newNo)} is an anchor the manager accepts`).toBe(true);
    }
  });

  it('ignores a trailing line feed and treats an empty line as an unchanged empty line', () => {
    const lines = parseHunkLines({ oldStart: 1, newStart: 1, body: ' a\n\n+b\n' });
    expect(lines.map((line) => [line.kind, line.text]), 'three lines and no phantom line').toEqual([
      ['ctx', 'a'],
      ['ctx', ''],
      ['add', 'b'],
    ]);
  });
});
