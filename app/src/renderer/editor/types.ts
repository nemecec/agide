import type { ReactNode } from 'react';
import type { EditorLanguage } from '../../core/editor/languages';

/**
 * The props and handles of the editor components (0047 section 5.2). This file and `modelUris.ts` are contract files:
 * w-monaco builds the components against these types, and w-files, w-review-ui and w-editor of 0044 build their panes against
 * them in parallel or after it, so no builder edits them. Nothing here imports Monaco; the rest of the renderer imports the
 * components of this folder and these types only.
 */

/** A range of lines, one-based and inclusive. */
export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

/** A mark drawn on lines. `kind` picks the style of `editor.css`; the colours are tokens of 0035. */
export type DecorationKind =
  | 'hunk-seen'
  | 'hunk-unseen'
  | 'thread'
  | 'finding-danger'
  | 'finding-warning'
  | 'finding-info'
  | 'agent-changed'
  | 'walk-focus';

export interface DecorationSpec extends LineRange {
  /** Stable between renders; the host replaces decorations by id. */
  readonly id: string;
  readonly kind: DecorationKind;
  /** Text for the screen reader and the hover; plain text. */
  readonly label?: string;
}

/**
 * A DOM zone drawn between two lines that holds React children (a thread, a hunk header, a finding). The host renders the
 * children in a portal into the zone's node, keeps the height in step with their size, and stops the key events of text
 * fields inside the zone from reaching the editor (0047 section 5.8).
 */
export interface ZoneSpec {
  readonly id: string;
  /** The zone sits below this line; 0 puts it above the first line. */
  readonly afterLine: number;
  /** Which editor of a diff view draws it; a single editor ignores it. */
  readonly side?: 'original' | 'modified';
  /** Height in pixels until the children have been measured. */
  readonly heightHint?: number;
  readonly children: ReactNode;
}

export interface EditorSelection extends LineRange {
  readonly empty: boolean;
}

/** What a mounted editor lets its owner do. Every call is safe after the editor was disposed and does nothing then. */
export interface CodeEditorHandle {
  focus(): void;
  getValue(): string;
  revealLine(line: number, where?: 'top' | 'centre'): void;
  selection(): EditorSelection | undefined;
  /** Applies an external change to the model with `pushEditOperations`, so the cursor and the undo stack stay (0047 section 5.6). */
  applyEdit(edits: readonly { readonly range: LineRange & { readonly startColumn: number; readonly endColumn: number }; readonly text: string }[]): void;
}

export interface CodeEditorProps {
  /** The model URI of `modelUris.ts`; two editors with one URI share one model. */
  readonly uri: string;
  /** The text with its byte order mark and its line ends; `onChange` gives them back. A text with mixed line ends shows as it is only while `readOnly`: an edit gives all lines one line ending. */
  readonly value: string;
  readonly language: EditorLanguage;
  /** `code` shows line numbers and sticky scroll; `note` wraps lines and shows neither. */
  readonly purpose: 'code' | 'note';
  readonly readOnly: boolean;
  readonly wordWrap?: 'on' | 'off';
  /** Called for every edit with the whole text, inside `flushSync`: the owner has rendered the state the call sets before the editor handles the next key or Cmd+S. */
  onChange?(text: string): void;
  /** Cmd+S. */
  onSave?(): void;
  readonly decorations?: readonly DecorationSpec[];
  readonly zones?: readonly ZoneSpec[];
  onReady?(handle: CodeEditorHandle): void;
}

/** One side of a diff: the model URI, its text and its language. */
export interface DiffSide {
  readonly uri: string;
  readonly text: string;
  readonly language: EditorLanguage;
}

export interface VisibleRanges {
  readonly original: readonly LineRange[];
  readonly modified: readonly LineRange[];
}

export interface DiffViewHandle {
  focus(): void;
  revealLine(side: 'original' | 'modified', line: number, where?: 'top' | 'centre'): void;
  /** The ranges each editor of the diff shows now; `visibleDwell` reads them. */
  visibleRanges(): VisibleRanges;
  selection(side: 'original' | 'modified'): EditorSelection | undefined;
  /** Monaco's accessible diff viewer (F7). */
  openAccessibleDiff(): void;
}

export interface DiffViewProps {
  readonly original: DiffSide;
  readonly modified: DiffSide;
  readonly renderSideBySide: boolean;
  readonly collapseUnchanged: boolean;
  /** Whitespace changes are changes in a review; the review never passes true. */
  readonly ignoreTrimWhitespace?: boolean;
  /** `reviewing` is the read-only diff of a changeset; `proposal` and `compare` serve the notes (0047 section 5.14). */
  readonly purpose: 'reviewing' | 'proposal' | 'compare';
  readonly originalDecorations?: readonly DecorationSpec[];
  readonly modifiedDecorations?: readonly DecorationSpec[];
  readonly zones?: readonly ZoneSpec[];
  /** The visible lines changed (scroll, resize, layout); the owner measures the dwell from it. */
  onVisibleRangesChange?(ranges: VisibleRanges): void;
  onReady?(handle: DiffViewHandle): void;
}
