import { describe, expect, it } from 'vitest';
import { changedLines, hunksOf, mergeRemote } from './lineMerge';

const lines = (...rows: string[]): string => rows.join('\n');

describe('mergeRemote', () => {
  it('takes the remote text when the user changed nothing, and keeps the user text when the remote changed nothing', () => {
    expect(mergeRemote('a', 'a', 'b'), 'a clean buffer follows the remote text').toEqual({ ok: true, text: 'b' });
    expect(mergeRemote('a', 'c', 'a'), 'an unchanged remote text leaves the buffer alone').toEqual({ ok: true, text: 'c' });
  });

  it('puts an appended text after the end of the buffer, also when the user changed an early line', () => {
    const base = lines('# Title', 'one', 'two');
    const mine = lines('# Title', 'one edited', 'two');
    const theirs = `${base}\nagent line`;
    expect(mergeRemote(base, mine, theirs), 'the append lands after the user edit').toEqual({ ok: true, text: lines('# Title', 'one edited', 'two', 'agent line') });
  });

  it('puts an append after text that the user also appended', () => {
    expect(mergeRemote('a', 'a typed', 'a\nagent'), 'both appended').toEqual({ ok: true, text: 'a typed\nagent' });
  });

  it('takes lines once that both sides appended', () => {
    expect(mergeRemote('a', 'a\nmine', 'a\nmine\nagent'), 'the other text goes on').toEqual({ ok: true, text: 'a\nmine\nagent' });
    expect(mergeRemote('a\n', 'a\nmine\nmore', 'a\nmine\n'), 'the user goes on').toEqual({ ok: true, text: 'a\nmine\nmore' });
    expect(mergeRemote('', 'mine', 'mine\nagent'), 'an empty start').toEqual({ ok: true, text: 'mine\nagent' });
    expect(mergeRemote('a', 'a\nmine', 'a\nminefield'), 'another line with the same start').toEqual({ ok: true, text: 'a\nmine\nminefield' });
    expect(mergeRemote('a', 'a\n', 'a\nagent'), 'only a line break typed').toEqual({ ok: true, text: 'a\nagent' });
  });

  it('separates an append to an empty note from the typed text with a line break', () => {
    expect(mergeRemote('', 'typed', 'agent'), 'an empty base').toEqual({ ok: true, text: 'typed\nagent' });
  });

  it('keeps the user line and an agent append on separate lines when the text ended with a newline', () => {
    expect(mergeRemote('a\n', 'a\nX', 'a\nB'), 'the user typed on the last line, the agent appended after the newline').toEqual({ ok: true, text: 'a\nX\nB' });
    expect(mergeRemote('a\n', 'a\nX\n', 'a\nB\n'), 'a typed line that ends with a newline gets no second one').toEqual({ ok: true, text: 'a\nX\nB\n' });
  });

  it('refuses an extension of the last line when the user changed that line too', () => {
    expect(mergeRemote('# T\nTODO', '# T\nTODO done', '# T\nTODO later'), 'both continued the last line').toEqual({ ok: false });
    expect(mergeRemote('# T\nTODO', '# T\nDONE', '# T\nTODO later'), 'the user replaced the line the other side extended').toEqual({ ok: false });
  });

  it('merges an extension of the last line when the user changed an earlier line only', () => {
    expect(mergeRemote('# T\nTODO', '# Title\nTODO', '# T\nTODO later'), 'different lines').toEqual({ ok: true, text: '# Title\nTODO later' });
  });

  it('adds an append that follows a blank line after the buffer with one separator', () => {
    expect(mergeRemote('a', 'a typed', 'a\n\nagent'), 'the blank line of the append stays').toEqual({ ok: true, text: 'a typed\n\nagent' });
  });

  it('merges changes of different lines of both sides', () => {
    const base = lines('a', 'b', 'c', 'd', 'e');
    const mine = lines('a', 'B', 'c', 'd', 'e');
    const theirs = lines('a', 'b', 'c', 'd', 'E');
    expect(mergeRemote(base, mine, theirs), 'each side keeps its own line').toEqual({ ok: true, text: lines('a', 'B', 'c', 'd', 'E') });
  });

  it('merges an insertion of the remote side between lines the user left alone', () => {
    const base = lines('a', 'b', 'c');
    expect(mergeRemote(base, lines('A', 'b', 'c'), lines('a', 'b', 'new', 'c')), 'an insertion and an edit').toEqual({ ok: true, text: lines('A', 'b', 'new', 'c') });
  });

  it('refuses a change of a line that both sides changed', () => {
    const base = lines('a', 'b', 'c');
    expect(mergeRemote(base, lines('a', 'mine', 'c'), lines('a', 'theirs', 'c')), 'the same line').toEqual({ ok: false });
  });

  it('refuses two insertions at the same place and an insertion between lines the user replaced',() => {
    const base = lines('a', 'b', 'c');
    expect(mergeRemote(base, lines('a', 'x', 'b', 'c'), lines('a', 'y', 'b', 'c')), 'two insertions at one place').toEqual({ ok: false });
    expect(mergeRemote(base, lines('a', 'B1', 'B2', 'c'), lines('a', 'b', 'c', 'd2')), 'an append is not a conflict').toEqual({ ok: true, text: lines('a', 'B1', 'B2', 'c', 'd2') });
    expect(mergeRemote(lines('a', 'b', 'c', 'd'), lines('a', 'X', 'Y', 'd'), lines('a', 'b', 'mid', 'c', 'd')), 'an insertion between two lines the user replaced').toEqual({ ok: false });
  });

  it('takes a remote change once that the text of the user has already', () => {
    const base = lines('a', 'b', 'c');
    expect(mergeRemote(base, lines('a', 'b', 'C', 'd'), lines('a', 'b', 'c', 'd')), 'an addition').toEqual({ ok: true, text: lines('a', 'b', 'C', 'd') });
    expect(mergeRemote(base, lines('a', 'b', 'C', 'c'), lines('a', 'b', 'c', 'c')), 'a second line like the last one is no addition of the user').toEqual({ ok: true, text: lines('a', 'b', 'C', 'c', 'c') });
    expect(mergeRemote(base, lines('A', 'b', 'C'), lines('A', 'b', 'c')), 'a changed line').toEqual({ ok: true, text: lines('A', 'b', 'C') });
    expect(mergeRemote(base, lines('A', 'b', 'c'), lines('A', 'b', 'C')), 'a changed line beside another remote change').toEqual({ ok: true, text: lines('A', 'b', 'C') });
    expect(mergeRemote(base, lines('b', 'c'), lines('', 'b', 'c')), 'a removed line is no emptied line').toEqual({ ok: false });
  });

  it('accepts regions that only touch', () => {
    const base = lines('a', 'b', 'c', 'd');
    expect(mergeRemote(base, lines('A', 'b', 'c', 'd'), lines('a', 'B', 'c', 'd')), 'neighbouring lines').toEqual({ ok: true, text: lines('A', 'B', 'c', 'd') });
  });

  it('gives the merged text the line ends of the remote text', () => {
    expect(mergeRemote('a\r\nb', 'a!\r\nb', 'a\r\nb\r\nc'), 'an append to a CRLF text').toEqual({ ok: true, text: 'a!\r\nb\r\nc' });
    expect(mergeRemote('a\r\nb', 'a\r\nb!', 'a\r\nb\r\nc'), 'both changed the end').toEqual({ ok: true, text: 'a\r\nb!\r\nc' });
    expect(mergeRemote('a\r\nb\r\n', 'a!\r\nb\r\n', 'a\nb\n'), 'another program changed the line ends only').toEqual({ ok: true, text: 'a!\nb\n' });
    expect(mergeRemote('a\r\n', 'a\r\nb', 'a\n'), 'and the user typed at the end').toEqual({ ok: true, text: 'a\nb' });
    expect(mergeRemote('a\nb\n', 'a!\nb\n', 'a\r\nb\r\nc\r\n'), 'line ends and a line').toEqual({ ok: true, text: 'a!\r\nb\r\nc\r\n' });
    expect(mergeRemote('a\r\nb', 'a\r\nB', 'a'), 'a remote text of one line').toEqual({ ok: false });
    expect(mergeRemote('a', 'x\r\na', 'a!'), 'a remote text without a line end leaves those of the user').toEqual({ ok: false });
  });

  it('does not merge into a text with mixed line ends, which the editor would rewrite', () => {
    expect(mergeRemote('a\nb\n', 'a!\nb\n', 'a\nb\nc\r\n'), 'the user has edits').toEqual({ ok: false });
    expect(mergeRemote('a\nb\n', 'a\nb\n', 'a\nb\nc\r\n'), 'without edits the remote text shows as it is').toEqual({ ok: true, text: 'a\nb\nc\r\n' });
    expect(mergeRemote('a\r\nb\n', 'a!\nb\n', 'a\r\nb\n'), 'an unchanged remote text leaves the edits alone').toEqual({ ok: true, text: 'a!\nb\n' });
  });

  it('treats a very large pair of texts as one region instead of building a table of them', () => {
    const big = Array.from({ length: 3000 }, (_, index) => `line ${String(index)}`);
    const mine = big.map((row, index) => (index === 10 ? 'mine' : row)).join('\n');
    const theirs = big.map((row, index) => (index === 2000 ? 'theirs' : row)).join('\n');
    const result = mergeRemote(big.join('\n'), mine, theirs);
    expect(result.ok, 'two edits far apart still merge').toBe(true);
  });
});

describe('hunksOf', () => {
  it('lists the regions of a text that differ from the base, with the base lines they replace', () => {
    expect(hunksOf(['a', 'b', 'c'], ['a', 'x', 'c', 'd']), 'a replacement and an addition').toEqual([
      { start: 1, end: 2, lines: ['x'] },
      { start: 3, end: 3, lines: ['d'] },
    ]);
    expect(hunksOf(['a'], ['a']), 'equal texts have no region').toEqual([]);
    expect(hunksOf(['a', 'b'], ['a']), 'a removal').toEqual([{ start: 1, end: 2, lines: [] }]);
  });
});

describe('changedLines', () => {
  it('names the lines of the new text that are added or changed', () => {
    expect(changedLines(lines('a', 'b'), lines('a', 'b', 'c', 'd')), 'two appended lines').toEqual({ startLine: 3, endLine: 4 });
    expect(changedLines(lines('a', 'b', 'c'), lines('a', 'X', 'c')), 'one replaced line').toEqual({ startLine: 2, endLine: 2 });
    expect(changedLines('a', 'a'), 'nothing changed').toBeUndefined();
    expect(changedLines(lines('a', 'b', 'c'), lines('a', 'c')), 'a removal adds no line').toBeUndefined();
  });
});
