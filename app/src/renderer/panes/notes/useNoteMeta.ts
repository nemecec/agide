import { useEffect, useState } from 'react';
import type { Note } from '../../../core/notes/types';
import { api } from '../../api';
import { getNote } from './noteApi';

/** A note's state without its text, kept current from the note events; for the marks of the tree and the lists. Only the newest read counts. */
export function useNoteMeta(noteId: string): Note | undefined {
  const [note, setNote] = useState<Note>();
  useEffect(() => {
    let live = true;
    let ticket = 0;
    const load = (): void => {
      const mine = ++ticket;
      void getNote(noteId).then((result) => {
        if (live && mine === ticket && result.ok) setNote(result.value);
      });
    };
    load();
    const off = api().subscribe((event) => {
      if ('noteId' in event && event.noteId === noteId && (event.type === 'note.meta_changed' || event.type === 'note.proposal_changed' || event.type === 'note.changed' || event.type === 'note.file_state')) load();
    });
    return () => {
      live = false;
      off();
    };
  }, [noteId]);
  return note;
}
