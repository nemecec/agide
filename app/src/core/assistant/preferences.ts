import { cleanAssistantText } from './projection';
import { NOTE_BODY_MAX, type NoteService, type NoteText } from '../notes/types';
import type { AssistantPreferencesRows } from './auditStore';
import { PREFERENCES_MAX_CHARS, type AssistantPreferences, type AssistantStateView } from './types';
export const PREFERENCES_TITLE = 'Preferences';
export const PREFERENCES_STARTER = '## How I like the tree\n\n## Where reviews go\n\n## What to clean up\n\n## How to talk to me\n';
export interface PreferencesDeps {
  readonly rows: AssistantPreferencesRows;
  readonly notes: Pick<NoteService, 'get' | 'read'>;
  readonly now: () => Date;
  readonly moved: () => void;
}
export class TrustedPreferences {
  constructor(private readonly deps: PreferencesDeps) {}
  noteIds(): readonly string[] { return this.deps.rows.noteIds(); }
  pendingRecovery() { return this.deps.rows.pendingRecovery(); }
  finishRecovery(noteId: string): void { this.deps.rows.finishRecovery(noteId); }
  replaceForRecovery(oldNoteId: string | undefined, noteId: string, folderId: string): void {
    const value = this.read(noteId);
    if (!value || value.text !== PREFERENCES_STARTER || value.note.revision !== this.deps.notes.get(noteId)?.revision) throw new Error('The starter changed before preferences recovery');
    this.deps.rows.replaceForRecovery(oldNoteId, { noteId, revision: value.note.revision, body: PREFERENCES_STARTER, trustedAt: this.deps.now().toISOString() }, folderId);
  }
  private read(noteId: string): NoteText | undefined {
    try {
      return this.deps.notes.read(noteId, { maxChars: NOTE_BODY_MAX }, { kind: 'ui' });
    } catch {
      return undefined;
    }
  }
  private store(noteId: string, value: NoteText): void {
    this.deps.rows.put({ noteId, revision: value.note.revision, body: value.text, trustedAt: this.deps.now().toISOString() });
  }
  begin(noteId: string): void {
    if (this.deps.rows.get(noteId) !== undefined) return;
    const value = this.read(noteId);
    if (value?.text === PREFERENCES_STARTER) this.store(noteId, value);
  }
  followSave(noteId: string, event: { readonly revision: number; readonly by: 'user' | 'agent' | 'disk'; readonly acceptedBy?: 'user' }): void {
    if (this.deps.rows.pendingRecovery()?.noteId === noteId) return;
    const row = this.deps.rows.get(noteId);
    const value = this.read(noteId);
    if (!value) return;
    const note = value.note;
    if ((event.by !== 'user' && event.acceptedBy !== 'user') || row === undefined || row.revision !== event.revision - 1 || note.revision !== event.revision) return;
    this.store(noteId, value);
    this.deps.moved();
  }
  confirm(noteId: string, revision: number): boolean {
    const value = this.read(noteId);
    if (!value || value.note.revision !== revision) return false;
    if (this.deps.rows.get(noteId)?.revision === revision) return true;
    this.store(noteId, value);
    this.deps.moved();
    return true;
  }
  answer(noteId: string | undefined): AssistantPreferences {
    const row = noteId === undefined ? undefined : this.deps.rows.get(noteId);
    const text = cleanAssistantText(row?.body ?? '');
    let end = PREFERENCES_MAX_CHARS;
    if (text.length > end && /[\uD800-\uDBFF]/.test(text.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
    return {
      ...(noteId === undefined ? {} : { noteId }),
      revision: row?.revision ?? 0,
      text: text.slice(0, end),
      truncated: text.length > PREFERENCES_MAX_CHARS,
      changedOutside: row === undefined || noteId === undefined || this.read(noteId)?.note.revision !== row.revision,
    };
  }
  view(noteId: string | undefined): AssistantStateView['preferences'] {
    const row = noteId === undefined ? undefined : this.deps.rows.get(noteId);
    if (!row) return undefined;
    return { revision: row.revision, text: row.body, trustedAt: row.trustedAt, changedOutside: this.answer(noteId).changedOutside };
  }
  forget(noteId: string): void {
    this.deps.rows.delete(noteId);
  }
}
