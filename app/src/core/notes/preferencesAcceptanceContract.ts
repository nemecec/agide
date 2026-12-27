import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessError, type AccessDetail } from '../access/types';
import { PREFERENCES_STARTER } from '../assistant/preferences';
import { preferencesRig } from './preferencesTestRig';
import { proposalDigest } from './preferencesPreview';
import type { NotePreview } from './types';

export function preferencesAcceptanceContract(sqlite: boolean) {
  describe(sqlite ? 'SQLite preferences acceptance' : 'memory preferences acceptance', () => {
    let r: ReturnType<typeof preferencesRig>;
    afterEach(() => { r?.close(); vi.restoreAllMocks(); });
    const make = () => { r = preferencesRig(sqlite); return r; };
    const append = async (text: string) => { const result = await r.value<{ requestId: string }>('note_append', { noteId: r.note.id, text }, r.caller); return { requestId: result.requestId }; };
    const pending = () => r.notes.proposals(r.note.id).filter(p => p.state === 'pending').map(p => p.id);
    const preview = (ids = pending()) => r.value<NotePreview>('note_proposal_preview', { proposalIds: ids });
    const accept = (shown: NotePreview, ids = shown.proposals.map(p => p.proposalId)) => r.call('note_decide_proposal', { proposalIds: ids, decision: 'accept', expectedRevision: shown.revision, expectedDigest: shown.digest });
    const snapshot = () => ({ text: r.text(), note: r.notes.get(r.note.id), proposals: r.notes.proposals(r.note.id), revisions: r.notes.revisions(r.note.id), trusted: r.rows.get(r.note.id) });

    it('previews and accepts with an omitted current-session callback', async () => {
      r = preferencesRig(sqlite, false, false);
      const { isCurrentSession: _omitted, ...policy } = r.policy;
      r.notes.setPreferencesPolicy(policy);
      const request = await append('A');
      expect(r.notes.preferencesPolicy.isCurrentSession?.('current'), 'facade preserves unknown session state').toBeUndefined();
      const detail = await r.broker.detail(request.requestId);
      expect(detail.diff?.after, 'unknown session tries the preview').toContain('A');
      expect(detail.preferences?.refusal, 'unknown session has no ended refusal').toBeUndefined();
      expect((await accept(await preview())).ok, 'acceptance validates the policy').toBe(true);
    });
    it.each(['conflict', 'exited', 'replaced'] as const)('explains a preferences preview refusal: %s', async why => {
      make(); let request: { requestId: string };
      if (why === 'conflict') {
        request = await r.value('note_edit', { noteId: r.note.id, baseRevision: 1, changes: [{ oldText: 'How to talk to me', newText: 'First' }] }, r.caller);
        await r.value('note_edit', { noteId: r.note.id, baseRevision: 1, changes: [{ oldText: 'How to talk to me', newText: 'Second' }] }, r.caller);
      } else {
        request = await append('A');
        if (why === 'exited') r.live.clear(); else { r.registry.begin('replacement', r.folder.id); r.live.add('replacement'); }
      }
      const detail = await r.broker.detail(request.requestId);
      expect(detail.preferences?.refusal, 'card explains the unavailable preview').toBe(why === 'conflict' ? 'conflict' : 'session_ended');
      expect(detail.diff, 'refused preview carries no accept text').toBeUndefined();
      expect((await r.call('access_decide', { requestId: request.requestId, decision: 'deny' })).ok, 'deny remains available').toBe(true);
    });
    it.each(['conflict', 'ended'] as const)('keeps ordinary previews available: %s', async state => {
      make(); const folder = r.tree.createFolder({ title: 'Ordinary', titleSource: 'user' });
      r.tree.createLeaf({ parentId: folder.id, title: 'Agent', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 'ordinary' });
      const note = r.notes.create({ folderId: folder.id, body: 'Original' }, { kind: 'ui' });
      r.notes.setAgentWrites(note.id, 'review'); r.live.add('ordinary');
      const caller = { kind: 'mcp', sessionId: 'ordinary', folderId: folder.id, toolSet: 'default' } as const;
      const request = await r.value<{ requestId: string }>('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'Original', newText: 'First' }] }, caller);
      if (state === 'conflict') await r.value('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'Original', newText: 'Second' }] }, caller);
      else r.live.delete('ordinary');
      const detail = await r.broker.detail(request.requestId);
      expect(detail.preferences, 'ordinary card has no preferences classification').toBeUndefined();
      expect(detail.diff?.after, 'ordinary preview keeps its applicable edit').toBe('First');
    });
    it('leaves unexpected preview failures without a refusal code', async () => {
      make(); const request = await append('A');
      vi.spyOn(r.notes, 'preview').mockImplementationOnce(() => { throw new Error('unreadable'); });
      const detail = await r.broker.detail(request.requestId);
      expect(detail.preferences, 'unreadable preview keeps classification without refusal code').toEqual({ sessionId: 'current' });
      expect(detail.diff, 'unreadable preview has no diff').toBeUndefined();
    });
    it.each([false, true])('binds acceptance to the revision after a user save, queued=%s', async queued => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      const write = r.files.write.bind(r.files); let release!: () => void;
      const reached = new Promise<void>(resolve => { if (queued) vi.spyOn(r.files, 'write').mockImplementationOnce(async (...args) => { resolve(); await new Promise<void>(done => { release = done; }); return write(...args); }); });
      const saving = r.value('note_save', { noteId: r.note.id, text: PREFERENCES_STARTER + '\nUser save', expectedRevision: 1 });
      if (queued) await reached; else await saving;
      const decide = r.notes.decide.bind(r.notes);
      const entered = new Promise<void>(resolve => { vi.spyOn(r.notes, 'decide').mockImplementationOnce((...args) => { resolve(); return decide(...args); }); });
      const deciding = accept(shown);
      if (queued) { await entered; release(); await saving; }
      expect((await deciding).ok, 'preview preceding user save is refused inside queue').toBe(false);
      expect(r.text(), 'user text is preserved').toBe(PREFERENCES_STARTER + '\nUser save');
      expect(r.notes.get(r.note.id)?.revision, 'only user save advances revision').toBe(2);
      expect(r.rows.get(r.note.id)?.body, 'only user text is trusted').toBe(r.text());
      expect(r.notes.proposals(r.note.id)[0]?.state, 'stale preview leaves proposal pending').toBe('pending');
    });
    it.each(['sibling', 'rename', 'move'] as const)('checks location during file write: %s', async change => {
      make();
      await r.value('note_edit', { noteId: r.note.id, baseRevision: 1, changes: [{ oldText: 'How I like the tree', newText: 'Changed heading' }] }, r.caller);
      await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
      const write = r.files.write.bind(r.files);
      vi.spyOn(r.files, 'write').mockImplementationOnce(async (...args) => {
        if (change === 'sibling') r.sealed.remove(r.leaf.id);
        else if (change === 'rename') r.tree.rename(r.note.nodeId, 'Renamed', 'user');
        else { r.sealed.unseal(); r.tree.move(r.note.nodeId, { parentId: outside.id, index: 0 }); r.tree.seal(r.folder.id, 'assistant'); }
        return write(...args);
      });
      expect((await accept(shown)).ok, 'only a changed location refuses commit').toBe(change !== 'move');
      expect(r.notes.proposals(r.note.id)[0]?.state, 'proposal state matches committed outcome').toBe(change === 'move' ? 'pending' : 'accepted');
      if (change === 'rename') {
        expect(r.text().split('\n')[0], 'accepted text changes the first heading').toBe('## Changed heading');
        expect(r.notes.get(r.note.id)?.title, 'concurrent user title survives acceptance').toBe('Renamed');
        expect(r.tree.get(r.note.nodeId)?.title, 'tree keeps the concurrent user title').toBe('Renamed');
      }
    });
    it.each(['refused', 'invalid_state'] as const)('reports stored acceptance when settlement answers %s', async code => {
      make(); await append('A'); const shown = await preview();
      vi.spyOn(r.broker, 'settle').mockRejectedValueOnce(new AccessError(code, 'settlement busy'));
      expect((await accept(shown)).ok, 'stored merge returns success despite settlement race').toBe(true);
      expect(r.text(), 'accepted text equals shown text').toBe(shown.after);
      expect(r.rows.get(r.note.id)?.revision, 'stored text is trusted once').toBe(2);
    });

    it.each(['review', 'apply'] as const)('creates a proposal in %s mode with observation off and no read grant', async mode => {
      make(); r.notes.setAgentWrites(r.note.id, mode);
      await r.value('note_edit', { noteId: r.note.id, baseRevision: 1, changes: [{ oldText: 'How to talk to me', newText: 'How to answer' }] }, r.caller);
      expect(r.text(), 'proposal leaves trusted text unchanged').toBe(PREFERENCES_STARTER);
      expect(r.notes.proposals(r.note.id)[0], 'service classifies assistant proposal').toMatchObject({ state: 'pending', preferences: true });
      expect(r.broker.grants(), 'proposal creates no read or write grant').toEqual([]);
      expect(r.notes.get(r.note.id)?.observe, 'proposal keeps observation off').toBe('off');
    });
    it('forces direct service calls to propose and refuses none and trust gaps', async () => {
      make(); r.notes.setAgentWrites(r.note.id, 'apply');
      expect(await r.notes.change(r.note.id, { kind: 'append', text: 'a' }, r.agent, 'apply'), 'service forces proposal').toMatchObject({ status: 'proposed' });
      r.notes.setAgentWrites(r.note.id, 'none');
      await expect(r.notes.change(r.note.id, { kind: 'append', text: 'b' }, r.agent, 'apply'), 'explicit none refuses').rejects.toMatchObject({ code: 'refused' });
      r.notes.setAgentWrites(r.note.id, 'review');
      await r.notes.saveToFile(r.note.id, '/prefs.md', false); r.files.external('/prefs.md', 'outside'); await r.notes.reloadFromDisk(r.note.id);
      expect((await r.call('note_edit', { noteId: r.note.id, baseRevision: 2, changes: [{ oldText: 'outside', newText: 'probe' }] }, r.caller)).ok, 'untrusted text is not an edit oracle').toBe(false);
    });
    it('binds the real merge command to its loaded selection and commits one accepted revision', async () => {
      make(); const request = await append('A'); const ids = pending(); const shown = await preview(ids); await append('B');
      const before = snapshot();
      expect((await accept(shown, pending())).ok, 'selection token cannot authorize joined proposal').toBe(false);
      expect(snapshot(), 'wrong selection changes no rows or trust').toEqual(before);
      expect((await r.call('note_decide_proposal', { proposalIds: ids, decision: 'accept', expectedRevision: shown.revision })).ok, 'missing digest refused').toBe(false);
      expect((await accept(shown)).ok, 'displayed subset accepted through real command').toBe(true);
      expect(r.notes.proposal(ids[0]!)?.appliedRevision, 'accepted proposal links to new revision').toBe(2);
      expect(r.broker.get(request.requestId)?.state, 'remaining proposal keeps card pending').toBe('pending');
      const next = await preview(); expect((await accept(next)).ok, 'remaining selection accepted').toBe(true);
      expect(r.broker.get(request.requestId), 'merge settlement records completed outcome').toMatchObject({ state: 'allowed', scope: 'once' });
      expect(r.notes.get(r.note.id)?.revision, 'settlement creates no extra revision').toBe(3);
      expect(r.rows.get(r.note.id)?.body, 'consecutive accepted text becomes trusted').toBe(r.text());
      expect(r.events.filter(e => e.type === 'note.changed'), 'acceptance events preserve agent authorship').toEqual([expect.objectContaining({ by: 'agent', acceptedBy: 'user', revision: 2 }), expect.objectContaining({ by: 'agent', acceptedBy: 'user', revision: 3 })]);
    });
    it('refreshes a card when a proposal joins and applies its complete fresh preview once', async () => {
      make(); const request = await append('A');
      const shown = await r.value<{ detail: AccessDetail }>('access_request_get', request);
      await append('B'); const before = snapshot();
      expect((await r.call('access_decide', { ...request, decision: 'once', expectedRevision: shown.detail.diff!.revision, expectedDigest: shown.detail.digest })).ok, 'old card refused').toBe(false);
      expect(snapshot(), 'old card leaves text, proposal rows and trust intact').toEqual(before);
      expect(r.broker.get(request.requestId)?.state, 'old card stays pending').toBe('pending');
      const fresh = await r.value<{ detail: AccessDetail }>('access_request_get', request);
      expect((await r.call('access_decide', { ...request, decision: 'once', expectedRevision: fresh.detail.diff!.revision, expectedDigest: fresh.detail.digest })).ok, 'fresh complete card accepted').toBe(true);
      expect(r.text(), 'stored raw text equals complete display').toBe(fresh.detail.diff!.after);
      expect(r.notes.proposals(r.note.id).map(p => p.appliedRevision), 'whole batch shares one revision').toEqual([2, 2]);
      expect(r.notes.revisions(r.note.id).map(v => v.revision).sort(), 'batch has one accepted revision').toEqual([1, 2]);
      expect(r.rows.get(r.note.id)?.revision, 'trusted row advances once').toBe(2);
      expect(r.moved, 'one preferences notice').toHaveBeenCalledTimes(1);
    });
    it('refuses partial batches at the actual UI command boundary', async () => {
      make();
      for (const newText of ['first', 'second']) await r.value('note_edit', { noteId: r.note.id, baseRevision: 1, changes: [{ oldText: 'How to talk to me', newText }] }, r.caller);
      const ids = pending(); const before = snapshot();
      expect((await r.call('note_proposal_preview', { proposalIds: ids })).ok, 'invalid combined preview refused').toBe(false);
      expect((await r.call('note_decide_proposal', { proposalIds: ids, decision: 'accept', expectedRevision: 1, expectedDigest: proposalDigest(ids) })).ok, 'individually valid edits cannot partially accept').toBe(false);
      expect(snapshot(), 'failed later edit leaves every stored row unchanged').toEqual(before);
    });
    it.each(['exited', 'replaced'] as const)('refuses an unstarted acceptance after assistant %s', async why => {
      make(); const request = await append('A'); const shown = await preview();
      if (why === 'exited') r.live.clear(); else { r.registry.begin('replacement', r.folder.id); r.live.add('replacement'); }
      expect((await accept(shown)).ok, 'merge refuses retired proposal').toBe(false);
      await r.call('access_decide', { ...request, decision: 'once', expectedRevision: shown.revision, expectedDigest: shown.digest });
      expect(r.broker.get(request.requestId), 'card records terminal stale identity').toMatchObject({ state: 'denied', reason: 'stale' });
      expect(r.text(), 'retired proposal does not write').toBe(PREFERENCES_STARTER);
      expect(r.broker.grants(), 'retired proposal grants nothing').toEqual([]);
    });
    it('keeps acceptance above a disk gap untrusted until Confirm', async () => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false);
      r.files.external('/prefs.md', PREFERENCES_STARTER + 'outside'); await r.notes.reloadFromDisk(r.note.id);
      const shown = await preview(); expect((await accept(shown)).ok, 'user may accept displayed change above gap').toBe(true);
      expect(r.rows.get(r.note.id)?.revision, 'acceptance cannot skip disk revision').toBe(1);
      expect(r.preferences.answer(r.note.id).changedOutside, 'Confirm remains required').toBe(true);
      expect(r.moved, 'untrusted acceptance sends no trusted notice').not.toHaveBeenCalled();
      expect(r.preferences.confirm(r.note.id, r.notes.get(r.note.id)!.revision), 'explicit Confirm closes gap').toBe(true);
    });
    it.each(['conflict', 'missing', 'refused'] as const)('a %s file write leaves proposals and trust unaccepted', async reason => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      vi.spyOn(r.files, 'write').mockResolvedValueOnce({ ok: false, reason });
      expect((await accept(shown)).ok, 'failed file write refuses acceptance').toBe(false);
      expect(r.notes.proposals(r.note.id)[0]?.state, 'proposal remains pending after file refusal').toBe('pending');
      expect(r.notes.get(r.note.id)?.file?.state, 'failed write records file state').toBe(reason === 'conflict' ? 'changed' : reason);
      expect(r.rows.get(r.note.id)?.revision, 'failed write leaves trust intact').toBe(1);
      expect(r.events.some(e => e.type === 'note.changed' && e.acceptedBy === 'user'), 'failed write emits no acceptance').toBe(false);
    });
    it('rechecks request membership after awaited file work', async () => {
      make(); const request = await append('A');
      const other = await r.notes.change(r.note.id, { kind: 'append', text: 'B' }, r.agent, 'propose');
      await r.notes.saveToFile(r.note.id, '/prefs.md', false);
      const shown = await r.value<{ detail: AccessDetail }>('access_request_get', request);
      const write = r.files.write.bind(r.files); let release!: () => void;
      const reached = new Promise<void>(resolve => { vi.spyOn(r.files, 'write').mockImplementationOnce(async (...args) => { resolve(); await new Promise<void>(done => { release = done; }); return write(...args); }); });
      const decision = r.call('access_decide', { ...request, decision: 'once', expectedRevision: shown.detail.diff!.revision, expectedDigest: shown.detail.digest });
      await reached; r.notes.attachRequest([other.proposalId], request.requestId); release();
      expect((await decision).ok, 'late joined membership refuses metadata commit').toBe(false);
      expect(r.notes.proposals(r.note.id).map(p => p.state), 'no proposal accepted by stale card').toEqual(['pending', 'pending']);
      expect(r.notes.get(r.note.id)?.revision, 'no accepted revision after late join').toBe(1);
      expect(r.rows.get(r.note.id)?.body, 'late join does not move trust').toBe(PREFERENCES_STARTER);
    });
    it('settles mixed decisions without another write and refuses unfinished or repeated settlement', async () => {
      make(); const request = await append('A'); await append('B');
      await expect(r.broker.settle(request.requestId), 'unfinished request cannot settle').rejects.toMatchObject({ code: 'refused' });
      const [a, b] = pending(); expect((await accept(await preview([a!]))).ok, 'first proposal accepted').toBe(true);
      expect((await r.call('note_decide_proposal', { proposalIds: [b], decision: 'reject', expectedRevision: 2 })).ok, 'last proposal rejected').toBe(true);
      expect(r.broker.get(request.requestId)?.state, 'an accepted outcome settles allowed').toBe('allowed');
      await expect(r.broker.settle(request.requestId), 'repeated settlement refused').rejects.toMatchObject({ code: 'invalid_state' });
      expect(r.notes.get(r.note.id)?.revision, 'settlement writes no second revision').toBe(2);
      expect(r.moved, 'settlement emits no extra notice').toHaveBeenCalledTimes(1);
    });

    it('does not mark ordinary direct application as user acceptance', async () => {
      make(); const folder = r.tree.createFolder({ title: 'Ordinary', titleSource: 'user' });
      r.tree.createLeaf({ parentId: folder.id, title: 'Caller', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 'ordinary' });
      const note = r.notes.create({ folderId: folder.id, body: 'ordinary' }, { kind: 'ui' });
      const agent = { kind: 'agent', sessionId: 'ordinary', folderId: folder.id } as const;
      await r.notes.change(note.id, { kind: 'append', text: 'direct' }, agent, 'apply');
      expect(r.events.filter(e => e.type === 'note.changed' && e.noteId === note.id), 'direct application has no acceptedBy marker').toEqual([{ type: 'note.changed', noteId: note.id, revision: 2, by: 'agent' }]);
      const proposed = await r.notes.change(note.id, { kind: 'append', text: 'reviewed' }, agent, 'propose');
      await r.notes.decide([proposed.proposalId], 'accept', 2);
      expect(r.events.filter(e => e.type === 'note.changed' && e.noteId === note.id).at(-1), 'ordinary explicit acceptance carries marker without digest').toEqual({ type: 'note.changed', noteId: note.id, revision: 3, by: 'agent', acceptedBy: 'user' });
    });
    it('returns the actual accepted result after exit during an already-started file write', async () => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      const write = r.files.write.bind(r.files);
      vi.spyOn(r.files, 'write').mockImplementationOnce(async (...args) => { r.live.clear(); return write(...args); });
      expect((await accept(shown)).ok, 'valid started effect reports acceptance after exit').toBe(true);
      expect(r.notes.proposals(r.note.id)[0], 'started write records actual accepted revision').toMatchObject({ state: 'accepted', appliedRevision: 2 });
      expect(r.broker.grants(), 'started effect creates no standing grant').toEqual([]);
    });
    it('refuses outside file text before watcher delivery using the expected stamp', async () => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      r.files.external('/prefs.md', 'outside before watcher');
      expect((await accept(shown)).ok, 'unobserved external edit fails checked write').toBe(false);
      expect(r.files.text('/prefs.md'), 'outside file is not overwritten').toBe('outside before watcher');
      expect(r.notes.proposals(r.note.id)[0]?.state, 'proposal remains pending after stamp refusal').toBe('pending');
      expect(r.rows.get(r.note.id)?.revision, 'no accepted trust from failed write').toBe(1);
    });
    it('checks complete membership after waiting for the note queue', async () => {
      make(); const request = await append('A');
      const detached = await r.notes.change(r.note.id, { kind: 'append', text: 'B' }, r.agent, 'propose');
      await r.notes.saveToFile(r.note.id, '/prefs.md', false);
      const detail = await r.value<{ detail: AccessDetail }>('access_request_get', request);
      let release!: () => void;
      const reached = new Promise<void>(resolve => { vi.spyOn(r.files, 'write').mockImplementationOnce(async () => { resolve(); await new Promise<void>(done => { release = done; }); return { ok: false, reason: 'conflict' }; }); });
      const blocker = r.notes.decide([detached.proposalId], 'accept', 1, { digest: proposalDigest([detached.proposalId]) }).catch(() => undefined);
      await reached;
      const decide = r.notes.decide.bind(r.notes);
      const entered = new Promise<void>(resolve => { vi.spyOn(r.notes, 'decide').mockImplementationOnce((...args) => { resolve(); return decide(...args); }); });
      const deciding = r.call('access_decide', { ...request, decision: 'once', expectedRevision: detail.detail.diff!.revision, expectedDigest: detail.detail.digest });
      await entered;
      r.notes.attachRequest([detached.proposalId], request.requestId);
      release(); await blocker;
      expect((await deciding).ok, 'queued card cannot accept changed full membership').toBe(false);
      expect(r.notes.proposals(r.note.id).map(p => p.state), 'queued refusal preserves every pending proposal').toEqual(['pending', 'pending']);
      expect(r.notes.get(r.note.id)?.revision, 'queued refusal adds no revision').toBe(1);
      expect(r.rows.get(r.note.id)?.body, 'queued refusal changes no trust').toBe(PREFERENCES_STARTER);
    });
    if (sqlite) it('rolls back metadata and proposal rows after a successful file write with database failure', async () => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      r.db.exec("CREATE TRIGGER reject_preferences_metadata BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'metadata failed'); END;");
      expect((await accept(shown)).ok, 'metadata failure reports explicit refusal').toBe(false);
      expect(r.files.text('/prefs.md'), 'file write completed before metadata failure').toBe(shown.after);
      expect(r.notes.get(r.note.id)?.revision, 'metadata revision rolled back').toBe(1);
      expect(r.notes.proposals(r.note.id)[0]?.state, 'proposal update rolled back').toBe('pending');
      expect(r.events.some(e => e.type === 'note.changed' && e.acceptedBy === 'user'), 'no accepted trust event escapes transaction').toBe(false);
      await r.notes.reloadFromDisk(r.note.id);
      expect(r.rows.get(r.note.id)?.revision, 'subsequent file text remains a trust gap').toBe(1);
    });

    it('rechecks the recorded target identity after an accepted file write starts', async () => {
      make(); await append('A'); await r.notes.saveToFile(r.note.id, '/prefs.md', false); const shown = await preview();
      const write = r.files.write.bind(r.files);
      vi.spyOn(r.files, 'write').mockImplementationOnce(async (...args) => { r.record(undefined); return write(...args); });
      expect((await accept(shown)).ok, 'changed recorded identity refuses metadata commit').toBe(false);
      expect(r.notes.proposals(r.note.id)[0]?.state, 'identity conflict accepts no proposal').toBe('pending');
      expect(r.rows.get(r.note.id)?.revision, 'identity conflict cannot advance trust').toBe(1);
    });
  });
}
