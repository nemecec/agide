import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../commands/types';
import { registerNoteAccess } from './noteAccess';
import { preferencesRig } from './preferencesTestRig';

export function settlementContract(sqlite: boolean, sqliteBroker: boolean) {
  describe(`settlement notes=${sqlite} broker=${sqliteBroker}`, () => {
    let r: ReturnType<typeof preferencesRig>;
    afterEach(() => { r?.close(); vi.restoreAllMocks(); });
    for (const strict of [false, true]) {
      it.each(['refused', 'closed', 'disposed'] as const)(`retains settlement for strict=${strict} after %s decision`, async outcome => {
        r = preferencesRig(sqlite, sqliteBroker);
        let note = r.note;
        let caller: Caller & { kind: 'mcp' } = r.caller;
        if (!strict) {
          const folder = r.tree.createFolder({ title: 'Ordinary', titleSource: 'user' });
          r.tree.createLeaf({ parentId: folder.id, title: 'Agent', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 'ordinary' });
          note = r.notes.create({ folderId: folder.id, body: 'Original' }, { kind: 'ui' });
          r.notes.setAgentWrites(note.id, 'review');
          r.live.add('ordinary');
          caller = { ...r.caller, sessionId: 'ordinary', folderId: folder.id, toolSet: 'default' };
        }
        r.access.dispose();
        let hold = false;
        let release!: () => void;
        let reached!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const entered = new Promise<void>(resolve => { reached = resolve; });
        const register = r.broker.register.bind(r.broker);
        const settled = vi.fn();
        vi.spyOn(r.broker, 'register').mockImplementation(handler => register(handler.action !== 'note.change' ? handler : {
          ...handler,
          detail: async request => {
            if (hold && outcome !== 'closed') { reached(); await gate; }
            return handler.detail(request);
          },
          perform: async (...args) => {
            const result = await handler.perform(...args);
            if (hold && outcome === 'closed') { reached(); await gate; }
            return result;
          },
          settled: request => { settled(); return handler.settled?.(request); },
        }));
        const access = registerNoteAccess({ broker: r.broker, notes: r.notes, tree: r.tree, inbox: r.inbox, log: () => undefined });
        const controller = new AbortController();
        try {
          const { requestId } = await r.value<{ requestId: string }>('note_append', { noteId: note.id, text: 'Accepted text' }, caller);
          const ids = r.notes.proposals(note.id).map(p => p.id);
          const shown = r.notes.preview(ids);
          const detail = await r.broker.detail(requestId);
          const answers = vi.fn();
          r.settings.waitSeconds = 60;
          const waiting = r.broker.request(caller, 'note.change', { kind: 'note', id: note.id, nodeId: note.nodeId }, { noteId: note.id, proposalId: ids[0] }, controller.signal).then(value => { answers(value); return value; });
          hold = true;
          const decision = r.broker.decide(requestId, { allow: 'once' }, { revision: detail.diff!.revision!, digest: detail.digest! }).then(() => 'closed', () => 'refused');
          await entered;
          await expect(r.broker.decide(requestId, { allow: 'once' }), 'a second user decision is refused').rejects.toMatchObject({ code: 'invalid_state' });
          if (outcome === 'closed') await access.settleRequests([requestId]);
          else expect((await r.call('note_decide_proposal', { proposalIds: ids, decision: 'accept', expectedRevision: shown.revision, expectedDigest: shown.digest })).ok, 'merge answers while the competing decision waits').toBe(true);
          await access.settleRequests([requestId]);
          expect(r.broker.get(requestId)?.state, 'claim keeps request pending until release').toBe('pending');
          expect(r.inbox.get(requestId)?.resolution, 'claim keeps inbox unresolved').toBeUndefined();
          if (outcome === 'disposed') r.broker.dispose();
          release();
          expect(await decision, 'competing decision has its own outcome').toBe(outcome === 'closed' ? 'closed' : 'refused');
          if (outcome === 'disposed') controller.abort();
          expect(r.notes.get(note.id)?.revision, 'accepted content is written once').toBe(2);
          expect(r.notes.proposals(note.id)[0]?.state, 'proposal records acceptance').toBe('accepted');
          expect(r.broker.get(requestId)?.state, 'settlement closes only an active broker').toBe(outcome === 'disposed' ? 'pending' : 'allowed');
          expect(r.inbox.get(requestId)?.resolution, 'inbox follows request settlement').toBe(outcome === 'disposed' ? undefined : 'approved');
          expect(settled, 'settlement runs once only for a remaining pending request').toHaveBeenCalledTimes(outcome === 'refused' ? 1 : 0);
          const answer = await waiting;
          expect(answers, 'waiting agent receives one answer').toHaveBeenCalledTimes(1);
          if (outcome !== 'disposed') expect(answer, 'agent receives the recorded accepted result').toMatchObject({ status: 'applied', revision: 2, proposalIds: ids });
        } finally { release(); controller.abort(); access.dispose(); }
      });
    }
  });
}
