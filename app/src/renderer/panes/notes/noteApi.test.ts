// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { getNote, listProposals, listRecovery, listRevisions, previewProposals, readNote, revisionText, saveNote } from './noteApi';
import { installRealNoteApi } from './realNoteApi.setup';

describe('noteApi against the answers of the real note handlers', () => {
  it('reads the text and the revision from the flat answer of note_read, which carries a note field besides', async () => {
    const real = installRealNoteApi({ text: '# Plan\nfirst' });
    const body = await readNote(real.note.id);
    expect(body, 'the text and the revision of the note').toEqual({ ok: true, value: { text: '# Plan\nfirst', revision: real.note.revision } });
  });

  it('reads the text from an answer that holds it inside a wrapper, when the top level has no text', async () => {
    const real = installRealNoteApi();
    real.fake.respond('note_read', { note: { text: 'wrapped', revision: 4 } });
    expect(await readNote(real.note.id), 'the wrapper is the fallback').toEqual({ ok: true, value: { text: 'wrapped', revision: 4 } });
  });

  it('prefers the text of the top level over a note field', async () => {
    const real = installRealNoteApi();
    real.fake.respond('note_read', { text: 'flat', revision: 2, note: { text: 'inner', revision: 9 } });
    expect(await readNote(real.note.id), 'the flat text wins').toEqual({ ok: true, value: { text: 'flat', revision: 2 } });
  });

  it('answers a failure and not an exception for an answer without a text', async () => {
    const real = installRealNoteApi();
    real.fake.respond('note_read', { note: { id: 'n1' } });
    const body = await readNote(real.note.id);
    expect(body.ok, 'an answer without text is a failed outcome').toBe(false);
  });

  it('reads the note, a save, the proposals, the preview, the revisions and their text from the real answers', async () => {
    const real = installRealNoteApi({ text: 'base' });
    const noteId = real.note.id;
    const note = await getNote(noteId);
    expect(note.ok && note.value.id, 'note_get answers the note').toBe(noteId);

    const saved = await saveNote(noteId, 'base two', real.note.revision);
    expect(saved.ok && saved.value.status, 'note_save answers the save result').toBe('saved');

    expect(await listProposals(noteId), 'no proposals yet').toEqual({ ok: true, value: [] });

    const revisions = await listRevisions(noteId);
    const newest = revisions.ok ? revisions.value[0] : undefined;
    expect(newest?.revision, 'the newest revision is listed').toBeTypeOf('number');
    const text = await revisionText(noteId, newest?.revision ?? 0);
    expect(text.ok && typeof text.value, 'the text of a revision is a string').toBe('string');
    expect(await listRecovery('none'), 'no recovery copies').toEqual({ ok: true, value: [] });
  });

  it('reads the list and the preview of a proposal from the real answers', async () => {
    const real = installRealNoteApi({ text: 'base' });
    const proposalId = await real.agentPropose({ kind: 'append', text: 'more' });
    const proposals = await listProposals(real.note.id);
    expect(proposals.ok && proposals.value.map((proposal) => proposal.id), 'the pending proposal').toEqual([proposalId]);
    const preview = await previewProposals([proposalId]);
    expect(preview.ok && preview.value.after, 'the text with the proposal applied').toBe('base\nmore');
  });
});
