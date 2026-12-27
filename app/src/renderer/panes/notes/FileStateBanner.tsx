import { useState } from 'react';
import { describeFileRefusal } from '../../../core/notes/fileRefusal';
import type { FileRefusal, Note } from '../../../core/notes/types';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { NOTE_ICONS } from '../../ui/icons';
import { plainText } from '../review/plainText';
import { callCommand } from './commandCall';

/**
 * The banner of a file note whose file is missing or refused (0044 section 4.7), with "Locate…" (the user points at the file in a
 * dialog) and "Make inline from last text". A refused file names the reason the app stored with it. It shows nothing for a file in
 * good state.
 */
export function FileStateBanner({ note, textShown }: { readonly note: Note; readonly textShown: boolean }) {
  const [failure, setFailure] = useState<string>();
  const state = note.file?.state;
  if (note.storage !== 'file' || (state !== 'missing' && state !== 'refused')) return null;
  const run = async (id: 'note_locate' | 'note_make_inline'): Promise<void> => {
    const result = await callCommand(id, { noteId: note.id });
    setFailure(result.ok ? undefined : result.message);
  };
  const path = note.file === undefined ? '' : plainText(note.file.path);
  const where = location(state, path);
  return (
    <Banner
      tone={state === 'refused' ? 'danger' : 'warning'}
      data-testid="note-file-state"
      data-state={state}
      message={
        <>
          {headline(state, note.file?.refusal)}
          {where}.{textShown ? ' The note shows its last text.' : ''}{failure === undefined ? '' : ` ${failure}`}
        </>
      }
      actions={
        <>
          <Button size="sm" icon={NOTE_ICONS.locate.icon} onClick={() => void run('note_locate')} data-testid="note-locate">
            Locate…
          </Button>
          <Button size="sm" variant="quiet" onClick={() => void run('note_make_inline')} data-testid="note-make-inline-last">
            Make inline from last text
          </Button>
        </>
      }
    />
  );
}

function headline(state: 'missing' | 'refused', refusal: FileRefusal | undefined): string {
  if (state === 'missing') return 'The file of this note is missing';
  return refusal === undefined ? 'The file of this note is in a place a note may not use' : `The file of this note cannot be used because ${describeFileRefusal(refusal)}`;
}

function location(state: 'missing' | 'refused', path: string): string {
  if (path === '') return '';
  return state === 'missing' ? `: ${path}` : ` (${path})`;
}
