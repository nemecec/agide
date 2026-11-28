import type { Note } from '../../../core/notes/types';

/** The banner of a file note whose file is missing or refused, with "Locate…" and "Make inline from last text". Renders nothing until w-editor builds it. */
export function FileStateBanner(_props: { readonly note: Note }) {
  return null;
}
