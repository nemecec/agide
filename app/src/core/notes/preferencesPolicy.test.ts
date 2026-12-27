import { registerNoteAccess } from './noteAccess';
import { afterEach, expect, it, vi } from 'vitest';
import { preferencesRig } from './preferencesTestRig';
let r: ReturnType<typeof preferencesRig>;
afterEach(() => { r?.close(); vi.restoreAllMocks(); });
it('authorizes only the recorded identity of the current live assistant', async () => {
  r = preferencesRig();
  const other = r.notes.create({ folderId: r.folder.id, title: 'Preferences', body: 'other' }, { kind: 'ui' }, r.sealed);
  expect(r.policy.isProtected(other.id), 'sealed note without trusted row is protected').toBe(true);
  expect(() => r.policy.requireProposal(other.id, r.agent), 'same title and folder establish no identity').toThrow('This is not the preferences note');
  const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
  const foreign = r.notes.create({ folderId: outside.id, body: 'other' }, { kind: 'ui' });
  expect(r.policy.isProtected(foreign.id), 'ordinary untrusted note is not protected').toBe(false);
  expect(() => r.policy.requireProposal(foreign.id, r.agent), 'foreign note refused').toThrow();
  expect(() => r.policy.requireProposal(r.note.id, { ...r.agent, folderId: outside.id }), 'caller folder checked').toThrow();
  expect(() => r.policy.requireProposal('guessed', r.agent), 'guessed note refused').toThrow();
  r.registry.begin('replacement', r.folder.id);
  for (const toolSet of ['default', 'assistant'] as const) expect((await r.call('note_append', { noteId: r.note.id, text: 'a' }, { ...r.caller, toolSet })).ok, 'former session cannot fall through as ordinary').toBe(false);
  expect(() => r.policy.requireProposal(r.note.id, r.agent), 'former assistant direct policy refused').toThrow();
});
it('checks the leaf surface, exact folder and live status without adopting content', () => {
  r = preferencesRig(); const get = r.tree.get.bind(r.tree);
  vi.spyOn(r.tree, 'get').mockImplementation(id => { const node = get(id); return id === r.note.nodeId && node?.kind === 'leaf' ? { ...node, surfaceId: 'other' } : node; });
  expect(() => r.policy.requireProposal(r.note.id, r.agent), 'mismatched leaf refused').toThrow();
  vi.restoreAllMocks(); r.live.clear();
  expect(() => r.policy.requireAcceptance(r.note.id, ['current']), 'exited assistant cannot begin acceptance').toThrow();
});
it('keeps sealed and durable targets restrictive before policy installation and after disposal', async () => {
  r = preferencesRig();
  r.disposePolicy();
  expect(r.notes.preferencesPolicy.isAssistantSession('current'), 'former identity retained by facade').toBe(true);
  expect(r.notes.preferencesPolicy.isProtected(r.note.id), 'protected identity retained by facade').toBe(true);
  await expect(r.notes.change(r.note.id, { kind: 'append', text: 'x' }, r.agent, 'apply'), 'disposed policy refuses direct changes').rejects.toMatchObject({ code: 'refused' });
  r.notes.setPreferencesPolicy(r.policy);
  const old = r.notes.preferencesPolicy;
  expect(old, 'setter preserves shared facade identity').toBe(r.notes.preferencesPolicy);
  expect(r.notes.preview([(await r.notes.change(r.note.id, { kind: 'append', text: 'x' }, r.agent, 'apply')).proposalId]).preferences, 'installed policy allows only reviewed preview').toBe(true);
});

it('keeps preferences proposals mandatory under an existing session grant', async () => {
  r = preferencesRig(); r.access.dispose();
  const off = r.broker.register({ action: 'note.change', offered: () => ['once', 'session'], detail: async () => ({ targetTitle: '' }), perform: async () => ({ status: 'applied' }) });
  const request = await r.broker.request<{ requestId: string }>(r.caller, 'note.change', { kind: 'note', id: r.note.id, nodeId: r.note.nodeId }, {}, new AbortController().signal);
  await r.broker.decide((request as { requestId: string }).requestId, { allow: 'session' });
  expect(r.broker.check('current', 'note.change', { kind: 'note', id: r.note.id, nodeId: r.note.nodeId }), 'fixture holds existing write grant').toBe('allow');
  off(); const access = registerNoteAccess({ broker: r.broker, notes: r.notes, tree: r.tree, inbox: r.inbox, log: () => undefined });
  try {
    const result = await r.call('note_append', { noteId: r.note.id, text: 'proposed' }, r.caller);
    expect(result.ok, 'current assistant may propose under existing grant').toBe(true);
    expect(r.notes.proposals(r.note.id)[0]?.state, 'standing grant cannot bypass proposal').toBe('pending');
    expect(r.notes.get(r.note.id)?.revision, 'standing grant performs no direct write').toBe(1);
    expect(() => r.notes.read(r.note.id, {}, r.agent), 'proposal grants no read observation').toThrow();
  } finally { access.dispose(); }
});

it('protects a sealed note in a service with no installed policy', async () => {
  r = preferencesRig(false, false, false);
  expect(r.notes.preferencesPolicy.isProtected(r.note.id), 'seal protects without any installed policy').toBe(true);
  await expect(r.notes.change(r.note.id, { kind: 'append', text: 'blocked' }, { ...r.agent, sessionId: 'ordinary' }, 'apply'), 'missing policy refuses ordinary direct application').rejects.toMatchObject({ code: 'refused' });
});
it.each([false, true])('protects a trusted note moved to an ordinary apply folder, disposed=%s', async disposed => {
  r = preferencesRig();
  const outside = r.tree.createFolder({ title: 'Ordinary', titleSource: 'user' });
  r.tree.createLeaf({ parentId: outside.id, title: 'Agent', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 'ordinary' });
  r.sealed.unseal(); r.tree.move(r.note.nodeId, { parentId: outside.id, index: 0 }); r.tree.seal(r.folder.id, 'assistant');
  r.notes.setAgentWrites(r.note.id, 'apply');
  if (disposed) r.disposePolicy();
  expect(r.policy.isProtected(r.note.id), 'trusted row protects outside the sealed folder').toBe(true);
  expect(r.notes.preferencesPolicy.isProtected(r.note.id), 'facade retains protection outside sealed folder').toBe(true);
  await expect(r.notes.change(r.note.id, { kind: 'append', text: 'blocked' }, { kind: 'agent', sessionId: 'ordinary', folderId: outside.id }, 'apply'), 'ordinary agent cannot apply to moved trusted note').rejects.toMatchObject({ code: 'refused' });
});
