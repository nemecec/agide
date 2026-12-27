import { useCallback, useEffect, useRef, useState } from 'react';
import type { Note, NoteProposal } from '../../../core/notes/types';
import { registerTextFlush } from '../unsavedText';
import { api } from '../../api';
import { createUnsavedTexts, useUnsavedState } from '../unsavedText';
import { callCommand } from './commandCall';
import { bringsConflict, dirtyOf, initialDocument, reduceDocument, takeEdits, unsavedEditsOf, type DocumentAction, type DocumentState, type UnsavedEdits, type Writer } from './documentBuffer';
import { getNote, listProposals, readNote, saveNote } from './noteApi';

/** The delay between the last keystroke and the save (0044 section 4.11). */
export const AUTOSAVE_MS = 1_000;

export interface NoteDocument {
  readonly state: DocumentState;
  readonly note: Note | undefined;
  readonly proposals: readonly NoteProposal[];
  edit(text: string): void;
  /** Saves at once; answers the revision the note is at afterwards, or `undefined` when the text could not be stored. */
  saveNow(): Promise<number | undefined>;
  /** The other text of a conflict replaces the buffer. */
  reload(): void;
  keepMine(): void;
  /** The user looked at the lines an agent changed. */
  seen(): void;
  /** Reads the state and the proposals of the note again; its text follows the note events. */
  refresh(): Promise<void>;
}

/** The unsaved edits by note. */
const unsaved = createUnsavedTexts<UnsavedEdits>();

/** Forgets the kept edits; for tests. */
export const resetUnsavedNotes = (): void => unsaved.clear();

/**
 * One note of the profile in the pane: its text in a buffer that saves one second after the last edit, its state and its proposals,
 * kept current from the note events. A change by another writer goes through the buffer's rebase rule, so unsaved edits are never lost.
 * A pane that closes stores its text on the way out; edits that cannot be stored come back when the note opens again.
 */
export function useNote(noteId: string): NoteDocument {
  const [note, setNote] = useState<Note>();
  const { state, latest, dispatch } = useUnsavedState(unsaved, noteId, reduceDocument, initialDocument, unsavedEditsOf, note?.title ?? 'Untitled note');
  const [proposals, setProposals] = useState<readonly NoteProposal[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closed = useRef(false);

  const metaTicket = useRef(0);
  const loadMeta = useCallback(async (): Promise<void> => {
    const mine = ++metaTicket.current;
    const [meta, pending] = await Promise.all([getNote(noteId), listProposals(noteId)]);
    if (mine !== metaTicket.current) return;
    if (meta.ok) setNote(meta.value);
    if (pending.ok) setProposals(pending.value);
  }, [noteId]);

  const saveNow = useCallback(async (): Promise<number | undefined> => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    const current = latest.current;
    if (unsaved.saving(noteId)) return;
    if (current.status !== 'ready' || current.conflict !== undefined) return undefined;
    if (current.saving) return undefined;
    if (!dirtyOf(current)) return current.version as number;
    const text = current.buffer;
    dispatch({ type: 'saving', text });
    const result = await saveNote(noteId, text, current.version as number);
    if (result.ok && result.value.status === 'saved') {
      setNote(result.value.note);
      dispatch({ type: 'saved', text, version: result.value.note.revision });
      unsaved.stored(noteId, text);
      if (dirtyOf(latest.current)) {
        if (closed.current) return saveNow();
        if (timer.current === undefined) timer.current = setTimeout(() => void saveNow(), AUTOSAVE_MS);
      }
      return result.value.note.revision;
    }
    if (result.ok || result.code === 'refused' || result.code === 'conflict') {
      const settled = await settleConflict(noteId, dispatch);
      const moved = settled !== undefined && (settled.revision !== current.version || settled.fileTaken);
      if (settled !== undefined && !moved) dispatch({ type: 'save_failed', message: result.ok ? 'The note could not be saved.' : result.message });
      // A merged buffer still holds edits on top of the newer stored text; they go out on the next save. The same revision again
      // would only repeat the refusal, so it does not retry.
      if (moved && !closed.current && timer.current === undefined) timer.current = setTimeout(() => void saveNow(), AUTOSAVE_MS);
    } else dispatch({ type: 'save_failed', message: result.message });
    return undefined;
  }, [noteId]);

  useEffect(() => registerTextFlush(saveNow), [saveNow]);

  const autosave = useCallback((): void => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => void saveNow(), AUTOSAVE_MS);
  }, [saveNow]);
  const edit = useCallback(
    (text: string): void => {
      const { base, version } = latest.current;
      const edits = unsaved.of(noteId);
      if (bringsConflict(latest.current, text, edits)) takeEdits(edits, { text: base, version }, 'user').forEach(dispatch);
      else dispatch({ type: 'edit', text });
      autosave();
    },
    [noteId, autosave],
  );

  useEffect(() => {
    let live = true;
    closed.current = false;
    const open = async (): Promise<void> => {
      const revision = unsaved.revision(noteId);
      const [, body] = await Promise.all([loadMeta(), readNote(noteId)]);
      if (!live) return;
      if (revision !== unsaved.revision(noteId)) return open();
      if (!body.ok) return dispatch({ type: 'failed', message: body.message });
      const edits = unsaved.of(noteId);
      if (edits === undefined) return dispatch({ type: 'loaded', text: body.value.text, version: body.value.revision });
      takeEdits(edits, { text: body.value.text, version: body.value.revision }, 'user').forEach(dispatch);
      autosave();
    };
    void open();
    let chain: Promise<void> = Promise.resolve();
    /** Reads the text again, one read after the other. */
    const follow = (by: Writer): void => {
      chain = chain.then(async () => {
        if (closed.current) return;
        if (latest.current.status === 'failed') return open();
        const [body] = await Promise.all([readNote(noteId), loadMeta()]);
        if (!closed.current && body.ok && body.value.revision > (latest.current.version as number)) dispatch({ type: 'remote', text: body.value.text, version: body.value.revision, by });
      });
    };
    const off = api().subscribe((event) => {
      if (!('noteId' in event) || event.noteId !== noteId) return;
      if (event.type === 'note.changed') {
        // The echo of the pane's own save has the revision it already holds.
        if (event.by === 'user' && event.revision <= (latest.current.version as number) && latest.current.status === 'ready') return;
        follow(event.by);
      } else if (event.type === 'note.meta_changed' || event.type === 'note.proposal_changed' || event.type === 'note.file_state') {
        // A text that could not be read, as when the file of the note is missing, can be readable after a change of the note's state.
        if (latest.current.status === 'failed') follow('user');
        else void loadMeta();
      }
    });
    return () => {
      live = false;
      off();
      closed.current = true;
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
      // Text typed in the last second is stored on the way out.
      void saveNow();
    };
  }, [noteId, loadMeta, autosave, saveNow]);

  const reload = useCallback((): void => {
    const conflict = latest.current.conflict;
    if (conflict !== undefined) dispatch({ type: 'loaded', text: conflict.theirs, version: conflict.version });
  }, []);
  const keepMine = useCallback((): void => {
    if (latest.current.conflict === undefined) return;
    dispatch({ type: 'keep_mine' });
    void saveNow();
  }, [saveNow]);
  const seen = useCallback((): void => dispatch({ type: 'seen' }), []);
  return { state, note, proposals, edit, saveNow, reload, keepMine, seen, refresh: loadMeta };
}

/**
 * A save found the stored text changed. The stored text goes through the buffer's rule for a change by another writer: it merges
 * when it touches no line the user changed, it is the text the buffer holds, or it shows the conflict banner. The pane's own
 * save in flight is no reason for a banner: only the stored text and the buffer decide. Answers the stored revision and whether the
 * note took its file again: a file that was written again with the same text makes no revision, and the next save goes through.
 */
async function settleConflict(noteId: string, dispatch: (action: DocumentAction) => void): Promise<{ readonly revision: number; readonly fileTaken: boolean } | undefined> {
  const meta = await getNote(noteId);
  // A file note whose file changed has not taken the file's text yet; the reload does, as a revision by `disk`.
  const fileTaken = meta.ok && meta.value.storage === 'file' && meta.value.file?.state === 'changed' && (await callCommand('note_reload_from_disk', { noteId })).ok;
  const body = await readNote(noteId);
  if (!body.ok) {
    dispatch({ type: 'save_failed', message: body.message });
    return undefined;
  }
  const by: Writer = meta.ok && meta.value.storage === 'file' ? 'disk' : 'user';
  dispatch({ type: 'save_ended' });
  dispatch({ type: 'remote', text: body.value.text, version: body.value.revision, by });
  return { revision: body.value.revision, fileTaken };
}
