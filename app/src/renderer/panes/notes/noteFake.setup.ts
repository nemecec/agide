import type { Note, NotePreview, NoteProposal } from '../../../core/notes/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';

/**
 * `window.api` for the note panes: one note with its text, revision and proposals, and the answers of the note commands that a pane
 * sends. It keeps the rules of the revision check (a save from a stale revision answers a conflict) and nothing else of the service;
 * the service's own rules are tested in `core/notes`. Test support only.
 */
export interface NoteServer {
  fake: FakeApi;
  note: Note;
  text: string;
  proposals: NoteProposal[];
  /** The answer of `note_proposal_preview`; the default applies appends to the end of the text. */
  preview: ((ids: readonly string[]) => NotePreview) | undefined;
  revisions: { revision: number; author: { kind: 'user' } | { kind: 'agent'; sessionId: string } | { kind: 'disk' }; createdAt: string }[];
  revisionTexts: Record<number, string>;
  /** Another writer changes the text: the revision moves and `note.changed` is emitted. */
  change(text: string, by: 'agent' | 'disk' | 'user'): void;
  /** A save waits for this promise before it looks at the revision, as a save that is in flight while another writer changes the note. */
  saveGate: Promise<void> | undefined;
  /** A preview waits for this promise before it reads the revision, as a read that is still under way when the user clicks. */
  previewGate: Promise<void> | undefined;
  calls(id: string): unknown[];
}

const T = '2026-12-01T10:00:00.000Z';

export function makeNote(patch: Partial<Note> = {}): Note {
  return {
    id: 'n1',
    nodeId: 'leaf-1',
    title: 'Plan',
    format: 'markdown',
    storage: 'inline',
    revision: 1,
    chars: 0,
    observe: 'on-demand',
    agentWrites: 'review',
    suggestFile: 'pending',
    createdBy: { kind: 'user' },
    createdAt: T,
    updatedAt: T,
    pendingProposals: 0,
    ...patch,
  };
}

export function makeProposal(patch: Partial<NoteProposal> & { readonly id: string }): NoteProposal {
  return { noteId: 'n1', change: { kind: 'append', text: 'agent text' }, baseRevision: 1, sessionId: 's1', state: 'pending', createdAt: T, ...patch };
}

export function installNoteServer(initial: { readonly text?: string; readonly note?: Partial<Note>; readonly responders?: Record<string, unknown> } = {}): NoteServer {
  const server: NoteServer = {
    fake: undefined as never,
    note: makeNote(initial.note),
    text: initial.text ?? '',
    proposals: [],
    preview: undefined,
    revisions: [],
    revisionTexts: {},
    saveGate: undefined,
    previewGate: undefined,
    change(text, by) {
      server.text = text;
      server.note = { ...server.note, revision: server.note.revision + 1, chars: text.length };
      server.fake.emit({ type: 'note.changed', noteId: server.note.id, revision: server.note.revision, by });
    },
    calls: (id) => server.fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input),
  };
  const pendingCount = (): number => server.proposals.filter((proposal) => proposal.state === 'pending').length;
  server.fake = installFakeApi({
    note_get: () => ({ ...server.note, chars: server.text.length, pendingProposals: pendingCount() }),
    note_read: () => ({ noteId: server.note.id, title: server.note.title, format: server.note.format, storage: server.note.storage, revision: server.note.revision, offset: 0, totalChars: server.text.length, truncated: false, text: server.text }),
    note_save: async (input: unknown) => {
      const { text, expectedRevision } = input as { text: string; expectedRevision: number };
      if (server.saveGate !== undefined) await server.saveGate;
      if (expectedRevision !== server.note.revision) {
        return { status: 'conflict', current: server.note };
      }
      server.text = text;
      server.note = { ...server.note, revision: server.note.revision + 1, chars: text.length };
      server.fake.emit({ type: 'note.changed', noteId: server.note.id, revision: server.note.revision, by: 'user' });
      return { status: 'saved', note: server.note };
    },
    note_proposals: () => server.proposals,
    note_proposal_preview: async (input: unknown) => {
      const { proposalIds } = input as { proposalIds: string[] };
      if (server.previewGate !== undefined) await server.previewGate;
      if (server.preview) return server.preview(proposalIds);
      const applied = proposalIds.map((id) => server.proposals.find((proposal) => proposal.id === id)).filter((proposal): proposal is NoteProposal => proposal !== undefined);
      const after = applied.reduce((text, proposal) => (proposal.change.kind === 'append' ? `${text}\n${proposal.change.text}` : text), server.text);
      return { revision: server.note.revision, before: server.text, after, proposals: applied.map((proposal) => ({ proposalId: proposal.id, result: { ok: true, text: after, rebased: false } })) };
    },
    note_decide_proposal: (input: unknown) => {
      const { proposalIds, decision } = input as { proposalIds: string[]; decision: 'accept' | 'reject' };
      server.proposals = server.proposals.map((proposal) => (proposalIds.includes(proposal.id) ? { ...proposal, state: decision === 'accept' ? 'accepted' : 'rejected' } : proposal));
      for (const id of proposalIds) server.fake.emit({ type: 'note.proposal_changed', noteId: server.note.id, proposalId: id, state: decision === 'accept' ? 'accepted' : 'rejected' });
      return server.note;
    },
    note_revisions: () => server.revisions.map((revision) => ({ ...revision })),
    note_revision_text: (input: unknown) => server.revisionTexts[(input as { revision: number }).revision] ?? '',
    ...initial.responders,
  });
  return server;
}
