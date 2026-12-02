import { describe, expect, it } from 'vitest';
import { DECORATION_CLASSES, decorationOptions, selectionOf, toModelDecorations } from './decorations';
import type { DecorationSpec } from './types';

const spec = (extra: Partial<DecorationSpec> = {}): DecorationSpec => ({ id: 'd', kind: 'hunk-unseen', startLine: 4, endLine: 6, ...extra });

describe('decorations', () => {
  it('draw a hunk as a bar in the gutter and nothing on the text', () => {
    for (const kind of ['hunk-seen', 'hunk-unseen'] as const) {
      expect(decorationOptions(spec({ kind })), `${kind} is a gutter bar`).toEqual({ linesDecorationsClassName: DECORATION_CLASSES[kind] });
    }
  });

  it('shade the whole lines of a thread and draw its bar', () => {
    expect(decorationOptions(spec({ kind: 'thread' })), 'a thread range').toEqual({ isWholeLine: true, className: 'agide-deco-thread-range', linesDecorationsClassName: DECORATION_CLASSES.thread });
  });

  it('outline the focus of the line-by-line walk on the whole lines', () => {
    expect(decorationOptions(spec({ kind: 'walk-focus' })), 'the walk focus').toEqual({ isWholeLine: true, className: DECORATION_CLASSES['walk-focus'] });
  });

  it('draw findings by severity and the agent-changed mark as gutter bars', () => {
    for (const kind of ['finding-danger', 'finding-warning', 'finding-info', 'agent-changed'] as const) {
      expect(decorationOptions(spec({ kind })), `${kind} is a gutter bar`).toEqual({ linesDecorationsClassName: DECORATION_CLASSES[kind] });
    }
  });

  it('give the label as plain tooltip text, never as markdown that could carry links', () => {
    const options = decorationOptions(spec({ label: '[open](command:evil) **x**' }));
    expect(options.linesDecorationsTooltip, 'the tooltip is the label as it is').toBe('[open](command:evil) **x**');
    expect(options, 'no hover message that Monaco would render as markdown').not.toHaveProperty('hoverMessage');
    expect(options, 'no glyph hover message either').not.toHaveProperty('glyphMarginHoverMessage');
  });

  it('turn specs into model decorations that cover whole lines from column one', () => {
    const [first] = toModelDecorations([spec({ startLine: 4, endLine: 6 })]);
    expect(first?.range, 'the range of the lines').toEqual({ startLineNumber: 4, startColumn: 1, endLineNumber: 6, endColumn: 1 });
    expect(first?.options, 'the options of the kind').toEqual(decorationOptions(spec()));
  });

  it('keep the order of the specs and drop a spec with an empty or reversed range', () => {
    const list = toModelDecorations([spec({ id: 'a', startLine: 1, endLine: 1 }), spec({ id: 'b', startLine: 9, endLine: 3 }), spec({ id: 'c', startLine: 0, endLine: 2 }), spec({ id: 'd', startLine: 2, endLine: 2 })]);
    expect(list.map((entry) => entry.range.startLineNumber), 'a reversed range and a line before the first are dropped').toEqual([1, 2]);
  });

  it('read a selection as whole lines and leave out the line that a full-line selection ends at column one of', () => {
    expect(selectionOf({ startLineNumber: 3, startColumn: 5, endLineNumber: 5, endColumn: 9 }), 'a selection inside lines').toEqual({ startLine: 3, endLine: 5, empty: false });
    expect(selectionOf({ startLineNumber: 3, startColumn: 1, endLineNumber: 6, endColumn: 1 }), 'ends at the start of the next line').toEqual({ startLine: 3, endLine: 5, empty: false });
    expect(selectionOf({ startLineNumber: 3, startColumn: 4, endLineNumber: 3, endColumn: 4 }), 'a cursor').toEqual({ startLine: 3, endLine: 3, empty: true });
    expect(selectionOf({ startLineNumber: 5, startColumn: 9, endLineNumber: 3, endColumn: 2 }), 'a backwards range is read in order').toEqual({ startLine: 3, endLine: 5, empty: false });
    expect(selectionOf(undefined), 'no selection').toBeUndefined();
  });
});
