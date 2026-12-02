import type { DecorationKind, DecorationSpec, EditorSelection } from './types';

/**
 * The marks the app draws on lines (0047 section 5.3): the class each kind gets in `editor.css`, which colours it from the
 * tokens of 0035. `toModelDecorations` turns `DecorationSpec`s into Monaco decorations with these class names.
 */
export const DECORATION_CLASSES: Readonly<Record<DecorationKind, string>> = {
  'hunk-seen': 'agide-deco-hunk-seen',
  'hunk-unseen': 'agide-deco-hunk-unseen',
  thread: 'agide-deco-thread',
  'finding-danger': 'agide-deco-finding-danger',
  'finding-warning': 'agide-deco-finding-warning',
  'finding-info': 'agide-deco-finding-info',
  'agent-changed': 'agide-deco-agent-changed',
  'walk-focus': 'agide-deco-walk-focus',
};

/** The class that shades the lines of a thread's range; the bar in the gutter is `DECORATION_CLASSES.thread`. */
export const THREAD_RANGE_CLASS = 'agide-deco-thread-range';

export interface DecorationOptions {
  isWholeLine?: boolean;
  className?: string;
  linesDecorationsClassName?: string;
  linesDecorationsTooltip?: string;
}

/**
 * The Monaco options of one kind. Marks sit in the gutter, a thread shades its lines too and the walk's focus outlines them. The label is
 * the gutter tooltip, a plain string: a hover message would be rendered as Markdown, and the label may be agent text.
 */
export function decorationOptions(spec: DecorationSpec): DecorationOptions {
  const gutter = DECORATION_CLASSES[spec.kind];
  const options: DecorationOptions =
    spec.kind === 'thread'
      ? { isWholeLine: true, className: THREAD_RANGE_CLASS, linesDecorationsClassName: gutter }
      : spec.kind === 'walk-focus'
        ? { isWholeLine: true, className: gutter }
        : { linesDecorationsClassName: gutter };
  if (spec.label !== undefined) options.linesDecorationsTooltip = spec.label;
  return options;
}

export interface ModelDecoration {
  readonly range: { readonly startLineNumber: number; readonly startColumn: number; readonly endLineNumber: number; readonly endColumn: number };
  readonly options: DecorationOptions;
}

/** Monaco decorations for the specs, in order; a spec whose range is empty, reversed or before line one is left out. */
export function toModelDecorations(specs: readonly DecorationSpec[]): ModelDecoration[] {
  return specs
    .filter((spec) => spec.startLine >= 1 && spec.endLine >= spec.startLine)
    .map((spec) => ({ range: { startLineNumber: spec.startLine, startColumn: 1, endLineNumber: spec.endLine, endColumn: 1 }, options: decorationOptions(spec) }));
}

interface SelectionLike {
  readonly startLineNumber: number;
  readonly startColumn: number;
  readonly endLineNumber: number;
  readonly endColumn: number;
}

/** A selection as a range of lines: a selection that ends at column one of a later line does not take that line. */
export function selectionOf(selection: SelectionLike | null | undefined): EditorSelection | undefined {
  if (selection === null || selection === undefined) return undefined;
  const backwards = selection.endLineNumber < selection.startLineNumber || (selection.endLineNumber === selection.startLineNumber && selection.endColumn < selection.startColumn);
  const [startLine, startColumn, endLine, endColumn] = backwards
    ? [selection.endLineNumber, selection.endColumn, selection.startLineNumber, selection.startColumn]
    : [selection.startLineNumber, selection.startColumn, selection.endLineNumber, selection.endColumn];
  const empty = startLine === endLine && startColumn === endColumn;
  return { startLine, endLine: !empty && endColumn === 1 && endLine > startLine ? endLine - 1 : endLine, empty };
}
