import { describe, expect, it } from 'vitest';
import { appendText, applyChanges, applyNoteChange, describeEditFailure } from './edits';
import type { TextChange } from './types';

const change = (oldText: string, newText: string): TextChange => ({ oldText, newText });

describe('appendText', () => {
  it('puts one newline between the current text and the appended text', () => {
    expect(appendText('a', 'b'), 'a text without a final newline').toBe('a\nb');
    expect(appendText('a\n', 'b'), 'a text that ends with a newline').toBe('a\nb');
    expect(appendText('', 'b'), 'an empty note').toBe('b');
    expect(appendText('a\n\n', 'b'), 'a blank line before the end stays').toBe('a\n\nb');
  });
});

describe('applyChanges', () => {
  const cases: { name: string; text: string; changes: TextChange[]; result: string | { reason: string; change: number } }[] = [
    { name: 'one unique replacement', text: 'one two three', changes: [change('two', '2')], result: 'one 2 three' },
    { name: 'two unique replacements applied by position, not list order', text: 'a b c', changes: [change('c', 'C'), change('a', 'A')], result: 'A b C' },
    { name: 'a deletion with an empty newText', text: 'keep drop keep2', changes: [change(' drop', '')], result: 'keep keep2' },
    { name: 'adjacent ranges that touch', text: 'abcd', changes: [change('ab', 'X'), change('cd', 'Y')], result: 'XY' },
    { name: 'text that is missing', text: 'abc', changes: [change('x', 'y')], result: { reason: 'not_found', change: 0 } },
    { name: 'text that occurs twice', text: 'a a', changes: [change('a', 'b')], result: { reason: 'ambiguous', change: 0 } },
    { name: 'text whose occurrences overlap itself', text: 'aaa', changes: [change('aa', 'b')], result: { reason: 'ambiguous', change: 0 } },
    { name: 'an empty oldText', text: 'abc', changes: [change('', 'y')], result: { reason: 'ambiguous', change: 0 } },
    { name: 'the first failing change is named, also after a good one', text: 'a b', changes: [change('a', 'A'), change('zz', 'x')], result: { reason: 'not_found', change: 1 } },
    { name: 'overlapping ranges name the later change of the two in list order', text: 'abcdef', changes: [change('cde', 'X'), change('bcd', 'Y')], result: { reason: 'overlap', change: 1 } },
    { name: 'the same text twice overlaps itself', text: 'ab cd', changes: [change('cd', '1'), change('cd', '2')], result: { reason: 'overlap', change: 1 } },
    { name: 'a range inside another', text: 'abcdef', changes: [change('bcd', 'X'), change('c', 'Y')], result: { reason: 'overlap', change: 1 } },
    { name: 'Unicode in text and replacement', text: 'Tere, maailm ✓ 日本語', changes: [change('maailm ✓', 'world 🙂'), change('日本語', '日本')], result: 'Tere, world 🙂 日本' },
    { name: 'a newline inside oldText', text: 'x\ny\nz', changes: [change('x\ny', 'xy')], result: 'xy\nz' },
  ];
  for (const { name, text, changes, result } of cases) {
    it(`handles ${name}`, () => {
      const applied = applyChanges(text, changes);
      if (typeof result === 'string') expect(applied, name).toEqual({ ok: true, text: result, rebased: false });
      else expect(applied, name).toEqual({ ok: false, ...result });
    });
  }

  it('reports the rebased flag it is given', () => {
    expect(applyChanges('a', [change('a', 'b')], true), 'rebased true').toEqual({ ok: true, text: 'b', rebased: true });
  });
});

describe('a change of an agent takes the line ending of the text', () => {
  it('in an append', () => {
    expect(appendText('a\r\nb', 'c\nd\n'), 'LF lines after a CRLF text').toBe('a\r\nb\r\nc\r\nd\r\n');
    expect(appendText('a\r\n', 'c\nd'), 'after a CRLF text that ends with a line end').toBe('a\r\nc\r\nd');
    expect(appendText('a\n', 'c\r\nd'), 'CRLF lines after an LF text').toBe('a\nc\nd');
    expect(appendText('a', 'c\r\nd'), 'a text of one line has no line ending to take').toBe('a\nc\r\nd');
    expect(appendText('a\r\nb\n', 'c\nd\r\ne'), 'a text with mixed line ends gets the text as it is').toBe('a\r\nb\nc\nd\r\ne');
  });

  it('in an edit', () => {
    expect(applyChanges('a\r\nb\r\nc\r\n', [change('a\nb', 'A\nB\nB2')]), 'an LF edit of a CRLF text').toEqual({ ok: true, text: 'A\r\nB\r\nB2\r\nc\r\n', rebased: false });
    expect(applyChanges('a\r\nb\r\nc', [change('\nb', '')]), 'the line end goes as a whole').toEqual({ ok: true, text: 'a\r\nc', rebased: false });
    expect(applyChanges('a\nb\nc', [change('a\r\nb', 'x\r\ny')]), 'a CRLF edit of an LF text').toEqual({ ok: true, text: 'x\ny\nc', rebased: false });
    expect(applyChanges('a\r\nb\nc', [change('b\nc', 'x\ny')]), 'an edit of a text with mixed line ends').toEqual({ ok: true, text: 'a\r\nx\ny', rebased: false });
  });
});

describe('applyNoteChange (the rebase rule)', () => {
  it('applies an append to any current text, rebased or not', () => {
    expect(applyNoteChange('a', { kind: 'append', text: 'b' }, 9), 'an append has no base').toEqual({ ok: true, text: 'a\nb', rebased: false });
  });

  it('applies an edit at its base revision without the rebased mark', () => {
    expect(applyNoteChange('x y', { kind: 'edit', baseRevision: 3, changes: [change('y', 'z')] }, 3), 'same revision').toEqual({ ok: true, text: 'x z', rebased: false });
  });

  it('applies an edit to a newer text when each oldText is still unique, with the rebased mark', () => {
    expect(applyNoteChange('intro\nx y', { kind: 'edit', baseRevision: 3, changes: [change('y', 'z')] }, 4), 'a newer revision').toEqual({ ok: true, text: 'intro\nx z', rebased: true });
  });

  it('refuses an edit whose oldText the newer text lost or doubled', () => {
    expect(applyNoteChange('x', { kind: 'edit', baseRevision: 3, changes: [change('y', 'z')] }, 4), 'the text is gone').toEqual({ ok: false, reason: 'not_found', change: 0 });
    expect(applyNoteChange('y y', { kind: 'edit', baseRevision: 3, changes: [change('y', 'z')] }, 4), 'the text occurs twice now').toEqual({ ok: false, reason: 'ambiguous', change: 0 });
  });
});

describe('describeEditFailure', () => {
  it('names the change by its index and says what to do', () => {
    expect(describeEditFailure({ ok: false, reason: 'ambiguous', change: 2 }), 'an ambiguous change').toContain('changes[2]');
    expect(describeEditFailure({ ok: false, reason: 'not_found', change: 0 }), 'a missing text').toContain('does not occur');
    expect(describeEditFailure({ ok: false, reason: 'overlap', change: 1 }), 'an overlap').toContain('overlaps');
  });
});
