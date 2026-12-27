import { join } from 'node:path';
import { openStore } from '../store';
import { SqliteAccessBroker } from './SqliteAccessBroker';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preferencesRig } from '../notes/preferencesTestRig';
import { registerNoteAccess } from '../notes/noteAccess';
import type { AccessDetail } from './types';
for (const sqlite of [false, true]) describe(sqlite ? 'SQLite preferences access' : 'memory preferences access', () => {
  let r: ReturnType<typeof preferencesRig>;
  afterEach(() => { r?.close(); vi.restoreAllMocks(); });
  it('offers only once and refuses standing rights even when the stored offer is broad', async () => {
    r = preferencesRig(true, sqlite);
    const request = await r.value<{ requestId: string }>('note_append', { noteId: r.note.id, text: 'a' }, r.caller);
    expect(r.broker.get(request.requestId)?.offered, 'preferences offers once').toEqual(['once']);
    const detail = await r.broker.detail(request.requestId);
    expect(detail.preferences, 'detail names fixed assistant identity').toEqual({ sessionId: 'current' });
    for (const allow of ['session', 'always'] as const) await expect(r.broker.decide(request.requestId, { allow }), 'no standing decision').rejects.toMatchObject({ code: 'invalid' });
    expect(r.broker.grants(), 'no standing grants').toEqual([]);
    expect(r.notes.get(r.note.id)?.agentWrites, 'no always setting').toBe('review');
  });
  it('rechecks dynamic offers after a detail wait before performing or granting', async () => {
    r = preferencesRig(true, sqlite);
    r.access.dispose();
    let broad = true; let release!: () => void;
    const performed = vi.fn(async () => 'done'); const always = vi.fn();
    r.broker.register({ action: 'note.change', offered: () => broad ? ['once', 'session', 'always'] : ['once'], detail: () => new Promise<AccessDetail>(resolve => { release = () => resolve({ targetTitle: '', digest: 'selection' }); }), perform: performed, applyAlways: always });
    const opened = await r.broker.request<{ requestId: string }>(r.caller, 'note.change', { kind: 'note', id: r.note.id, nodeId: r.note.nodeId }, {}, new AbortController().signal);
    const requestId = (opened as { requestId: string }).requestId;
    const decision = r.broker.decide(requestId, { allow: 'always' }, { digest: 'selection' });
    broad = false; release();
    await expect(decision, 'removed offer refuses after wait').rejects.toMatchObject({ code: 'refused' });
    expect(performed, 'no effect for removed offer').not.toHaveBeenCalled();
    expect(always, 'no standing setting for removed offer').not.toHaveBeenCalled();
    await expect(r.broker.decide(requestId, { allow: 'session' }), 'stored broad offer cannot authorize new decision').rejects.toMatchObject({ code: 'invalid' });
  });
  it('settles all rejected proposals once without performing the action', async () => {
    r = preferencesRig(true, sqlite);
    const request = await r.value<{ requestId: string }>('note_append', { noteId: r.note.id, text: 'a' }, r.caller);
    const id = r.notes.proposals(r.note.id)[0]!.id;
    const rejectRequest = vi.spyOn(r.notes, 'rejectRequest');
    expect((await r.call('note_decide_proposal', { proposalIds: [id], decision: 'reject', expectedRevision: 1 })).ok, 'merge rejection succeeds').toBe(true);
    expect(r.broker.get(request.requestId), 'all rejected settles denied').toMatchObject({ state: 'denied', reason: 'user' });
    expect(r.notes.get(r.note.id)?.revision, 'settlement changes no text').toBe(1);
    expect(r.moved, 'settlement changes no trust').not.toHaveBeenCalled();
    expect(rejectRequest.mock.calls, 'the notes hear once that the request ended').toEqual([[r.note.id, request.requestId]]);
    await expect(r.broker.settle(request.requestId), 'repeated settlement refused').rejects.toMatchObject({ code: 'invalid_state' });
  });
  it('rejects the unreadable rest of a request when the merge view rejects what it shows', async () => {
    r = preferencesRig(true, sqlite);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const folder = r.tree.createFolder({ title: 'Ordinary', titleSource: 'user' });
    r.tree.createLeaf({ parentId: folder.id, title: 'Agent', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 'ordinary' });
    r.live.add('ordinary');
    const note = r.notes.create({ folderId: folder.id, body: 'Original' }, { kind: 'ui' });
    r.notes.setAgentWrites(note.id, 'review');
    const caller = { ...r.caller, sessionId: 'ordinary', folderId: folder.id, toolSet: 'default' } as const;
    const first = await r.value<{ requestId: string }>('note_append', { noteId: note.id, text: 'a' }, caller);
    const second = await r.value<{ requestId: string }>('note_append', { noteId: note.id, text: 'b' }, caller);
    expect(second.requestId, 'both proposals share a request').toBe(first.requestId);
    const [damaged, shown] = r.notes.proposals(note.id).map((proposal) => proposal.id) as [string, string];
    r.db.exec('PRAGMA ignore_check_constraints = ON');
    r.db.prepare('UPDATE note_proposals SET base_revision = 0 WHERE id = ?').run(damaged);
    r.db.exec('PRAGMA ignore_check_constraints = OFF');
    expect(r.notes.proposals(note.id).map((proposal) => proposal.id), 'the unreadable proposal is in no list').toEqual([shown]);
    expect((await r.call('note_decide_proposal', { proposalIds: [shown], decision: 'reject', expectedRevision: 1 })).ok, 'the rejection succeeds').toBe(true);
    expect(r.broker.get(first.requestId), 'the request is denied by the user').toMatchObject({ state: 'denied', reason: 'user' });
    await expect.poll(() => r.db.prepare('SELECT state FROM note_proposals WHERE id = ?').get(damaged), { message: 'the unreadable proposal waits for nobody' }).toEqual({ state: 'rejected' });
    expect(r.notes.get(note.id)?.revision, 'the text stays').toBe(1);
  });
  it.each(['exit', 'replacement', 'move'] as const)('ends an unstarted decision as stale after assistant %s during detail loading', async change => {
    r = preferencesRig(true, sqlite); r.access.dispose();
    let hold = false; let reached!: () => void; let release!: () => void;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const register = r.broker.register.bind(r.broker);
    vi.spyOn(r.broker, 'register').mockImplementation(handler => register(handler.action !== 'note.change' ? handler : { ...handler, detail: async request => {
      const detail = await handler.detail(request);
      if (hold) { reached(); await gate; }
      return detail;
    } }));
    const access = registerNoteAccess({ broker: r.broker, notes: r.notes, tree: r.tree, inbox: r.inbox, log: () => undefined });
    try {
      const { requestId } = await r.value<{ requestId: string }>('note_append', { noteId: r.note.id, text: 'proposed' }, r.caller);
      const request = { requestId };
      const shown = await r.value<{ detail: AccessDetail }>('access_request_get', request);
      const before = r.text(); hold = true;
      const decision = r.call('access_decide', { ...request, decision: 'once', expectedRevision: shown.detail.diff!.revision, expectedDigest: shown.detail.digest });
      await waiting;
      if (change === 'exit') r.live.clear();
      else if (change === 'replacement') r.registry.begin('replacement', r.folder.id);
      else {
        const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
        r.sealed.unseal(); r.tree.move(r.leaf.id, { parentId: outside.id }); r.tree.seal(r.folder.id, 'assistant');
      }
      release(); await decision;
      expect(r.broker.get(request.requestId), 'identity failure is terminal stale after detail wait').toMatchObject({ state: 'denied', reason: 'stale' });
      expect(r.text(), 'invalid current identity writes no text').toBe(before);
      expect(r.notes.get(r.note.id)?.revision, 'invalid current identity writes no revision').toBe(1);
      expect(r.rows.get(r.note.id)?.body, 'invalid current identity moves no trust').toBe(before);
      expect(r.broker.grants(), 'invalid current identity creates no grant').toEqual([]);
      expect(r.notes.get(r.note.id)?.agentWrites, 'invalid current identity changes no setting').toBe('review');
    } finally { release(); access.dispose(); }
  });
});

it('reopens a durable broad offer and refuses a removed standing scope', async () => {
  const r = preferencesRig(true, true);
  let reopened: ReturnType<typeof openStore> | undefined;
  let broker: SqliteAccessBroker | undefined;
  try {
    r.access.dispose();
    r.broker.register({ action: 'note.change', offered: () => ['once', 'session', 'always'], detail: async () => ({ targetTitle: '' }), perform: async () => 'done' });
    const request = await r.broker.request<{ requestId: string }>(r.caller, 'note.change', { kind: 'note', id: r.note.id, nodeId: r.note.nodeId }, {}, new AbortController().signal);
    const requestId = (request as { requestId: string }).requestId;
    r.broker.dispose();
    reopened = openStore(join(r.directory, 'profile.db'));
    broker = new SqliteAccessBroker({ db: reopened, inbox: r.inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Assistant', isLive: () => true });
    const perform = vi.fn(async () => 'done'); const applyAlways = vi.fn();
    broker.register({ action: 'note.change', offered: () => ['once'], detail: async () => ({ targetTitle: '' }), perform, applyAlways });
    expect(broker.get(requestId)?.offered, 'stored offer remains broad across reopen').toEqual(['once', 'session', 'always']);
    await expect(broker.decide(requestId, { allow: 'always' }), 'current offer overrides durable broad offer').rejects.toMatchObject({ code: 'invalid' });
    expect(perform, 'stale broad offer performs no action').not.toHaveBeenCalled();
    expect(applyAlways, 'stale broad offer sets no standing right').not.toHaveBeenCalled();
  } finally { broker?.dispose(); reopened?.close(); r.close(); }
});

it('keeps strict detail classification when the recorded note cannot be loaded', async () => {
  const r = preferencesRig();
  try {
    const request = await r.value<{ requestId: string }>('note_append', { noteId: r.note.id, text: 'a' }, r.caller);
    const get = r.notes.get.bind(r.notes);
    const mock = vi.spyOn(r.notes, 'get').mockImplementation(id => id === r.note.id ? undefined : get(id));
    const detail = await r.broker.detail(request.requestId);
    expect(detail.preferences, 'unreadable strict target retains assistant classification').toEqual({ sessionId: 'current' });
    expect(detail.diff, 'unreadable target has no acceptance preview').toBeUndefined();
    mock.mockRestore();
  } finally { r.close(); }
});
