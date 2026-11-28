import type { NoteLinkKind } from '../../../core/notes/types';

/**
 * The notes that mention a task, a node or an inbox item, through `note_backlinks`. w-editor builds it; i-notes calls it from
 * `TaskNoteLinks` and the session row. Renders nothing until then.
 */
export function NoteBacklinks(_props: { readonly targetKind: NoteLinkKind; readonly target: string }) {
  return null;
}
