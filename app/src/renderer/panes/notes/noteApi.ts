import { NOTE_BODY_MAX, type Note, type NotePreview, type NoteProposal, type RecoveryCopy, type RestoredNote, type RevisionInfo, type SaveResult } from '../../../core/notes/types';
import { callCommand, unwrap, unwrapList, type Outcome } from './commandCall';

/**
 * The note commands as the views use them. Every answer is read through `unwrap`, which accepts the value of the service call or the
 * same value inside an object that names it, and a malformed answer is a failed outcome and never an exception in a view.
 */

const malformed = (what: string): Outcome<never> => ({ ok: false, code: 'failed', message: `The app answered with something unexpected for ${what}.` });

export async function getNote(noteId: string): Promise<Outcome<Note>> {
  const result = await callCommand('note_get', { noteId });
  if (!result.ok) return result;
  const note = unwrap<Note>(result.value, 'note');
  return note?.id === undefined ? malformed('the note') : { ok: true, value: note };
}

export interface NoteBody {
  readonly text: string;
  readonly revision: number;
}

/** The whole text of a note and the revision it belongs to; the user's read is never cut. */
export async function readNote(noteId: string): Promise<Outcome<NoteBody>> {
  const result = await callCommand('note_read', { noteId, maxChars: NOTE_BODY_MAX });
  if (!result.ok) return result;
  type Answer = { text?: unknown; revision?: unknown; truncated?: unknown };
  // The handler answers the read result itself, with a `note` field beside it; a wrapper is the fallback for an answer without a text.
  const flat = result.value as Answer | undefined;
  const body = typeof flat?.text === 'string' ? flat : unwrap<Answer>(result.value, 'note');
  if (typeof body?.text !== 'string' || typeof body.revision !== 'number') return malformed('the text of the note');
  if (body.truncated === true) return { ok: false, code: 'failed', message: 'The note is longer than the editor opens.' };
  return { ok: true, value: { text: body.text, revision: body.revision } };
}

export async function saveNote(noteId: string, text: string, expectedRevision: number): Promise<Outcome<SaveResult>> {
  const result = await callCommand('note_save', { noteId, text, expectedRevision });
  if (!result.ok) return result;
  const saved = result.value as Partial<SaveResult> | undefined;
  if (saved?.status === 'saved' || saved?.status === 'conflict') return { ok: true, value: saved as SaveResult };
  return malformed('the save');
}

export async function listProposals(noteId: string): Promise<Outcome<NoteProposal[]>> {
  const result = await callCommand('note_proposals', { noteId });
  return result.ok ? { ok: true, value: unwrapList<NoteProposal>(result.value, 'proposals') } : result;
}

export async function previewProposals(proposalIds: readonly string[]): Promise<Outcome<NotePreview>> {
  const result = await callCommand('note_proposal_preview', { proposalIds });
  if (!result.ok) return result;
  const preview = unwrap<NotePreview>(result.value, 'preview');
  return typeof preview?.before === 'string' && typeof preview.after === 'string' ? { ok: true, value: preview } : malformed('the preview');
}

export async function decideProposals(proposalIds: readonly string[], decision: 'accept' | 'reject', expectedRevision: number, expectedDigest?: string): Promise<Outcome<unknown>> {
  return callCommand('note_decide_proposal', { proposalIds, decision, expectedRevision, ...(expectedDigest === undefined ? {} : { expectedDigest }) });
}

export async function listRevisions(noteId: string): Promise<Outcome<RevisionInfo[]>> {
  const result = await callCommand('note_revisions', { noteId });
  return result.ok ? { ok: true, value: unwrapList<RevisionInfo>(result.value, 'revisions') } : result;
}

export async function revisionText(noteId: string, revision: number): Promise<Outcome<string>> {
  const result = await callCommand('note_revision_text', { noteId, revision });
  if (!result.ok) return result;
  const value = result.value as { text?: unknown } | string | undefined;
  const text = typeof value === 'string' ? value : value?.text;
  return typeof text === 'string' ? { ok: true, value: text } : malformed('the revision');
}

export async function listRecovery(requestId: string): Promise<Outcome<RecoveryCopy[]>> {
  const result = await callCommand('note_recovery_list', { requestId });
  return result.ok ? { ok: true, value: unwrapList<RecoveryCopy>(result.value, 'copies') } : result;
}

const PLACEMENTS: readonly RestoredNote['placement'][] = ['stored', 'ancestor', 'top'];

/**
 * `note_restore`: where the new note went. The note exists once the command answers, so an answer without a known placement is a
 * success with no placement and not a failure the user would retry.
 */
export async function restoreNote(recoveryId: string): Promise<Outcome<{ readonly placement: RestoredNote['placement'] | undefined }>> {
  const result = await callCommand('note_restore', { recoveryId });
  if (!result.ok) return result;
  const placement = (result.value as { placement?: unknown } | undefined)?.placement;
  return { ok: true, value: { placement: PLACEMENTS.find((known) => known === placement) } };
}
