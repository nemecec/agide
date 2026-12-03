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
  /** The stored text the buffer started from; the buffer differs from it when there are unsaved edits. */
  readonly base: string;
  readonly buffer: string;
  readonly version: DocumentVersion;
  readonly saving: boolean;
  readonly conflict?: DocumentConflict;
  /** Lines an agent changed that the user has not looked at yet. */
  readonly marks: readonly AgentMark[];
}

export const initialDocument: DocumentState = { status: 'loading', base: '', buffer: '', version: 0, saving: false, marks: [] };

export type DocumentAction =
  | { readonly type: 'loaded'; readonly text: string; readonly version: DocumentVersion }
  | { readonly type: 'failed'; readonly message: string }
  | { readonly type: 'edit'; readonly text: string }
  | { readonly type: 'saving' }
  | { readonly type: 'saved'; readonly text: string; readonly version: DocumentVersion }
  | { readonly type: 'save_failed'; readonly message: string }
  /** A save that found the stored text changed ended without storing anything; the stored text follows as a `remote` action. */
  | { readonly type: 'save_ended' }
  | { readonly type: 'remote'; readonly text: string; readonly version: DocumentVersion; readonly by: Writer }
  | { readonly type: 'conflict'; readonly theirs: string; readonly version: DocumentVersion; readonly by: Writer }
  | { readonly type: 'keep_mine' }
  | { readonly type: 'seen' };

export const dirtyOf = (state: DocumentState): boolean => state.status === 'ready' && state.buffer !== state.base;

function afterRemote(state: DocumentState, text: string, version: DocumentVersion, by: Writer): DocumentState {
  if (text === state.base) return { ...state, version };
  // The echo of the user's own save can arrive before the answer to it: the stored text is then what the buffer holds.
  if (text === state.buffer) return { ...state, base: text, version };
  if (state.buffer === state.base) {
    const range = by === 'agent' ? changedLines(state.buffer, text) : undefined;
    return { ...state, base: text, buffer: text, version, marks: range === undefined ? state.marks : [...state.marks, range] };
  }
  const merged = mergeRemote(state.base, state.buffer, text);
  if (!merged.ok) return { ...state, conflict: { theirs: text, version, by } };
  const range = by === 'agent' ? changedLines(state.buffer, merged.text) : undefined;
  return { ...state, base: text, buffer: merged.text, version, marks: range === undefined ? state.marks : [...state.marks, range] };
}

export function reduceDocument(state: DocumentState, action: DocumentAction): DocumentState {
  switch (action.type) {
    case 'loaded':
      return { status: 'ready', base: action.text, buffer: action.text, version: action.version, saving: false, marks: [] };
    case 'failed':
      return { ...state, status: 'failed', message: action.message };
    case 'edit': {
      const { message: _message, ...rest } = state;
      return { ...rest, buffer: action.text, marks: [] };
    }
    case 'saving':
      return { ...state, saving: true };
    case 'saved': {
      const { message: _message, ...rest } = state;
      return { ...rest, saving: false, base: action.text, version: action.version };
    }
    case 'save_failed':
      return { ...state, saving: false, message: action.message };
    case 'save_ended':
      return { ...state, saving: false };
    case 'remote':
      return state.status === 'ready' ? afterRemote(state, action.text, action.version, action.by) : state;
    case 'conflict':
      return { ...state, saving: false, conflict: { theirs: action.theirs, version: action.version, by: action.by } };
    case 'keep_mine': {
      if (state.conflict === undefined) return state;
      const { conflict, ...rest } = state;
      return { ...rest, base: conflict.theirs, version: conflict.version };
    }
    case 'seen':
      return state.marks.length === 0 ? state : { ...state, marks: [] };
  }
}
