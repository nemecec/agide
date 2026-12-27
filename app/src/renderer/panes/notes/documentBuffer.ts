import { changedLines, mergeRemote } from './lineMerge';
import type { AgentMark } from './types';

/**
 * The buffer of an open text, a note or a mounted file: what the editor shows, the stored text it started from, and what happens
 * when another writer changes the stored text under unsaved edits (0044 section 4.6): a change that touches no line the user
 * changed merges into the buffer, any other change shows the conflict banner.
 */

export type DocumentVersion = string | number;
export type Writer = 'user' | 'agent' | 'disk';

export interface DocumentConflict {
  readonly theirs: string;
  readonly version: DocumentVersion;
  readonly by: Writer;
}

export interface DocumentState {
  readonly status: 'loading' | 'ready' | 'failed';
  readonly message?: string;
  readonly saveError?: boolean;
  /** The stored text the buffer started from; the buffer differs from it when there are unsaved edits. */
  readonly base: string;
  readonly buffer: string;
  readonly version: DocumentVersion;
  readonly saving: boolean;
  /** The user gave up the edits while a save was under way: the buffer takes the text that the save leaves stored. */
  readonly discarded?: boolean;
  readonly sent?: string;
  readonly conflict?: DocumentConflict;
  /** Lines an agent changed that the user has not looked at yet. */
  readonly marks: readonly AgentMark[];
}

export const initialDocument: DocumentState = { status: 'loading', base: '', buffer: '', version: 0, saving: false, marks: [] };

export type DocumentAction =
  | { readonly type: 'loaded'; readonly text: string; readonly version: DocumentVersion }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'edit'; readonly text: string }
  | { readonly type: 'saving'; readonly text?: string }
  | { readonly type: 'saved'; readonly text: string; readonly version: DocumentVersion }
  | { readonly type: 'save_failed'; readonly message: string }
  /** A save that found the stored text changed ended without storing anything; the stored text follows as a `remote` action. */
  | { readonly type: 'save_ended' }
  | { readonly type: 'remote'; readonly text: string; readonly version: DocumentVersion; readonly by: Writer }
  | { readonly type: 'conflict'; readonly theirs: string; readonly version: DocumentVersion; readonly by: Writer }
  | { readonly type: 'keep_mine' }
  | { readonly type: 'discard' }
  | { readonly type: 'seen' };

export const dirtyOf = (state: DocumentState): boolean => state.status === 'ready' && state.buffer !== state.base;

function afterRemote(previous: DocumentState, text: string, version: DocumentVersion, by: Writer): DocumentState {
  const { message: _message, ...rest } = previous;
  const state = dirtyOf(previous) && previous.saveError && previous.message !== undefined ? { ...rest, message: previous.message } : rest;
  if (text === state.base) {
    const { conflict: _conflict, ...rest } = state;
    return { ...rest, version };
  }
  // The stored text is what the buffer holds: the echo of the user's own save that arrives before the answer to it, or "Keep mine" in
  // another pane with the same text, which ends the conflict here too.
  if (text === state.buffer) {
    const { conflict: _conflict, ...rest } = state;
    return { ...rest, base: text, version };
  }
  if (state.buffer === state.base) {
    const range = by === 'agent' ? changedLines(state.buffer, text) : undefined;
    return { ...state, base: text, buffer: text, version, marks: range === undefined ? state.marks : [...state.marks, range] };
  }
  const merged = mergeRemote(state.base, state.buffer, text);
  if (!merged.ok) return { ...state, conflict: { theirs: text, version, by } };
  const range = by === 'agent' ? changedLines(state.buffer, merged.text) : undefined;
  return { ...state, base: text, buffer: merged.text, version, marks: range === undefined ? state.marks : [...state.marks, range] };
}

const kept = ({ discarded: _discarded, ...state }: DocumentState): DocumentState => state;

export function reduceDocument(state: DocumentState, action: DocumentAction): DocumentState {
  switch (action.type) {
    case 'loaded':
      return { status: 'ready', base: action.text, buffer: action.text, version: action.version, saving: state.saving, ...(state.saving ? { discarded: true } : {}), marks: [] };
    case 'failed':
      return { ...state, status: state.status === 'ready' ? 'ready' : 'failed', message: action.message, saveError: false };
    case 'edit': {
      const { message: _message, conflict, ...rest } = kept(state);
      // The other text of the conflict arrives through the shared editor when the user reloads it in another pane.
      if (conflict?.theirs === action.text) return { ...rest, base: action.text, version: conflict.version, buffer: action.text, marks: [] };
      return { ...rest, ...(conflict === undefined ? {} : { conflict }), buffer: action.text, marks: [] };
    }
    case 'saving':
      return { ...state, saving: true, ...(action.text === undefined ? {} : { sent: action.text }) };
    case 'saved': {
      const { message: _message, ...rest } = kept(state);
      return { ...rest, saving: false, base: action.text, version: action.version, buffer: state.discarded ? action.text : state.buffer };
    }
    case 'save_failed':
      return { ...kept(state), saving: false, saveError: true, message: action.message };
    case 'save_ended':
      return { ...kept(state), saving: false };
    case 'remote':
      return state.status === 'ready' ? afterRemote(state, action.text, action.version, action.by) : state;
    case 'conflict':
      if (state.discarded) return { ...kept(state), saving: false, base: action.theirs, buffer: action.theirs, version: action.version };
      return { ...state, saving: false, conflict: { theirs: action.theirs, version: action.version, by: action.by } };
    case 'keep_mine': {
      if (state.conflict === undefined) return state;
      const { conflict, ...rest } = state;
      return { ...rest, base: conflict.theirs, version: conflict.version };
    }
    case 'discard':
      return { ...state, buffer: state.base, marks: [], ...(state.saving ? { discarded: true } : {}) };
    case 'seen':
      return state.marks.length === 0 ? state : { ...state, marks: [] };
  }
}

/** The unsaved edits of a pane, with the stored text and the version that they started from. */
export interface UnsavedEdits {
  readonly base: string;
  readonly text: string;
  readonly version: DocumentVersion;
  /** The conflict banner asks about them. */
  readonly conflict: boolean;
}
export const unsavedEditsOf = (state: DocumentState): UnsavedEdits | undefined =>
  dirtyOf(state) ? { base: state.base, text: state.buffer, version: state.version, conflict: state.conflict !== undefined } : undefined;

/**
 * Whether `text`, which the shared editor brings into a pane, is the text of another pane under a conflict that this pane does not show.
 * As plain typing here it would go over the text of the other writer without a question. A pane with unsaved text and no conflict has the
 * answer of the user.
 */
export const bringsConflict = (state: DocumentState, text: string, edits: UnsavedEdits | undefined): edits is UnsavedEdits =>
  edits?.conflict === true && edits.text === text && state.conflict === undefined && !dirtyOf(state);

/** A pane takes unsaved edits: they are the buffer over the text they started from, and the stored text meets them as another writer's change. */
export const takeEdits = (edits: UnsavedEdits, stored: { readonly text: string; readonly version: DocumentVersion }, by: Writer): readonly DocumentAction[] => [
  { type: 'loaded', text: edits.base, version: edits.version },
  { type: 'edit', text: edits.text },
  { type: 'remote', ...stored, by },
];
