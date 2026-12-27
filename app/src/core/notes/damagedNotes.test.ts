import { describe, expect, it, vi } from 'vitest';
import { openStore, migrate } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { SqliteNoteService } from './SqliteNoteService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { extractMdastFacts } from './mdastFacts';
import { DEFAULT_NOTES_SETTINGS } from './settings';
import type { Note } from './types';

function rig() {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  migrate(db, INBOX_MODULE, inboxMigrations);
  const clock = { at: '2026-12-01T10:00:00.000Z' };
  const start = () => new SqliteNoteService({ db, tree, files: new InMemoryNoteFiles(), extract: extractMdastFacts, settings: () => DEFAULT_NOTES_SETTINGS, now: () => new Date(clock.at) });
  const service = start();
  const folder = tree.createFolder({ title: 'Folder', titleSource: 'user' });
  tree.createLeaf({ parentId: folder.id, title: 'Session', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 's' });
  const caller = { kind: 'agent', sessionId: 's', folderId: folder.id } as const;
  return { db, tree, service, start, folder, caller, clock };
}

describe('damaged note JSON', () => {
  it.each(['{ private content', 'null', '{}', '[1]', '[{"oldText":"old"}]'])('omits unreadable edits and keeps healthy proposals: %s', async (damage) => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const note = r.service.create({ folderId: r.folder.id, body: 'old' }, { kind: 'ui' });
      const bad = await r.service.change(note.id, { kind: 'edit', baseRevision: 1, changes: [{ oldText: 'old', newText: 'new' }] }, r.caller, 'propose');
      const good = await r.service.change(note.id, { kind: 'append', text: 'append' }, r.caller, 'propose');
      if (bad.status !== 'proposed' || good.status !== 'proposed') throw new Error('expected proposals');
      r.db.exec('PRAGMA ignore_check_constraints = ON');
      r.db.prepare('UPDATE note_proposals SET changes = ? WHERE id = ?').run(damage, bad.proposalId);
      const before = r.db.prepare('SELECT * FROM note_proposals WHERE id = ?').get(bad.proposalId);
      expect(r.service.proposals(note.id).map((p) => p.id)).toEqual([good.proposalId]);
      expect(r.service.proposal(bad.proposalId)).toBeUndefined();
      await expect(r.service.decide([bad.proposalId], 'accept', 1)).rejects.toMatchObject({ code: 'not_found' });
      expect(r.service.preview([good.proposalId]).after).toContain('append');
      expect(r.db.prepare('SELECT * FROM note_proposals WHERE id = ?').get(bad.proposalId)).toEqual(before);
      expect(warn.mock.calls).toEqual([['Ignoring invalid note proposal', bad.proposalId]]);
    } finally { warn.mockRestore(); r.service.dispose(); r.db.close(); }
  });
  it('counts no unreadable proposal as waiting, and an ended request rejects it with its change kept', async () => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const note = r.service.create({ folderId: r.folder.id, body: 'old' }, { kind: 'ui' });
      const bad = await r.service.change(note.id, { kind: 'edit', baseRevision: 1, changes: [{ oldText: 'old', newText: 'new' }] }, r.caller, 'propose');
      const good = await r.service.change(note.id, { kind: 'append', text: 'append' }, r.caller, 'propose');
      if (bad.status !== 'proposed' || good.status !== 'proposed') throw new Error('expected proposals');
      r.db.exec('PRAGMA foreign_keys = OFF');
      r.service.attachRequest([bad.proposalId, good.proposalId], 'request');
      r.db.prepare('UPDATE note_proposals SET changes = ? WHERE id = ?').run('["private"]', bad.proposalId);
      r.service.dispose();
      const restarted = r.start();
      expect(restarted.get(note.id)?.pendingProposals).toBe(1);
      await restarted.rejectRequest(note.id, 'request');
      expect(restarted.get(note.id)?.pendingProposals).toBe(0);
      expect(r.db.prepare('SELECT state, changes FROM note_proposals WHERE id = ?').get(bad.proposalId)).toEqual({ state: 'rejected', changes: '["private"]' });
      expect(r.db.prepare('SELECT state FROM note_proposals WHERE id = ?').get(good.proposalId)).toEqual({ state: 'rejected' });
      restarted.dispose();
    } finally { warn.mockRestore(); r.service.dispose(); r.db.close(); }
  });
  it.each(['{ private ancestors', 'null', '{}', '[1]'])('brings a removed note back without its ancestors: %s', (damage) => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const inner = r.tree.createFolder({ parentId: r.folder.id, title: 'Inner', titleSource: 'user' });
      const [here, gone, late] = [r.folder, inner, r.folder].map((folder, index) => r.service.create({ folderId: folder.id, title: `Note ${String(index)}`, body: `body ${String(index)}` }, { kind: 'ui' })) as [Note, Note, Note];
      r.service.removeLeaves([here.nodeId, late.nodeId, inner.id], r.caller);
      r.db.exec('PRAGMA ignore_check_constraints = ON');
      // Only a copy without the folders of its removal reads this column.
      r.db.prepare('UPDATE note_recovery SET ancestor_ids = ?, removal_id = NULL').run(damage);
      const copies = r.service.recoverable();
      const copyOf = (note: Note) => copies.find((copy) => copy.noteId === note.id)!.id;
      expect(copies).toHaveLength(3);
      expect(r.service.restore(copyOf(here)), 'its folder is there').toMatchObject({ folderId: r.folder.id, placement: 'stored', note: { title: 'Note 0' } });
      const top = r.service.restore(copyOf(gone));
      expect(top, 'its folder went with it').toMatchObject({ folderId: null, placement: 'top' });
      expect(r.service.read(top.note.id, {}, { kind: 'ui' }).text).toBe('body 1');
      expect(warn.mock.calls).toEqual([here, gone].map((note) => ['Ignoring invalid ancestors of a note recovery', copyOf(note)]));
      r.clock.at = '2027-12-01T10:00:00.000Z';
      expect(r.service.prune().copies, 'the time of a copy ends for a damaged one too').toBe(1);
      expect(r.db.prepare('SELECT * FROM note_recovery').all()).toEqual([]);
    } finally { warn.mockRestore(); r.service.dispose(); r.db.close(); }
  });
});

it('accepts empty replacement text and legacy empty ancestors, and prunes readable expired copies', async () => {
  const r = rig();
  try {
    const note = r.service.create({ folderId: r.folder.id, body: 'old' }, { kind: 'ui' });
    const proposal = await r.service.change(note.id, { kind: 'edit', baseRevision: 1, changes: [{ oldText: 'old', newText: '' }] }, r.caller, 'propose');
    if (proposal.status !== 'proposed') throw new Error('expected proposal');
    expect(r.service.proposal(proposal.proposalId)?.change).toEqual({ kind: 'edit', baseRevision: 1, changes: [{ oldText: 'old', newText: '' }] });
    await r.service.decide([proposal.proposalId], 'accept', 1);
    r.service.removeLeaves([note.nodeId], r.caller);
    const id = r.service.recoverable()[0]!.id;
    r.db.prepare('UPDATE note_recovery SET ancestor_ids = ? WHERE id = ?').run('[]', id);
    const restored = r.service.restore(id);
    expect(restored.folderId).toBe(r.folder.id);
    r.service.removeLeaves([restored.note.nodeId], r.caller);
    r.clock.at = '2027-12-01T10:00:00.000Z';
    expect(r.service.prune().copies).toBe(1);
    expect(r.db.prepare('SELECT * FROM note_recovery').all()).toEqual([]);
  } finally { r.service.dispose(); r.db.close(); }
});
