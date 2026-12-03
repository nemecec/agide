import { useEffect, useState } from 'react';
import type { NoteLinkKind } from '../../../core/notes/types';
import { api } from '../../api';
import { plainText } from '../review/plainText';
import { callCommand, unwrapList } from './commandCall';
import { openNoteLink } from './noteLinks';
import './notes.css';

interface Backlink {
  readonly noteId: string;
  readonly title: string;
}

/**
 * The notes that mention a task, a node or an inbox item, through `note_backlinks` (0044 section 4.10). A click opens the note.
 * It renders nothing while no note mentions the target, so a row or a dialog that holds it stays as it was.
 */
export function NoteBacklinks({ targetKind, target }: { readonly targetKind: NoteLinkKind; readonly target: string }) {
  const [notes, setNotes] = useState<readonly Backlink[]>([]);
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    let live = true;
    const load = (): void =>
      void callCommand('note_backlinks', { targetKind, target }).then((result) => {
        if (live && result.ok) setNotes(unwrapList<Backlink>(result.value, 'notes'));
      });
    load();
    const off = api().subscribe((event) => {
      if (event.type === 'note.changed' || event.type === 'note.meta_changed') load();
    });
    return () => {
      live = false;
      off();
    };
  }, [targetKind, target]);
  if (notes.length === 0) return null;
  return (
    <div className="note-backlinks" data-testid="note-backlinks">
      <span className="note-muted">Notes</span>
      {notes.map((note) => (
        <button key={note.noteId} type="button" className="note-backlink" data-testid="note-backlink" onClick={() => void openNoteLink({ targetKind: 'note', target: note.noteId }, '').then(setFailure)}>
          {plainText(note.title)}
        </button>
      ))}
      {failure === undefined ? null : (
        <span className="note-muted" role="alert">
          {failure}
        </span>
      )}
    </div>
  );
}
