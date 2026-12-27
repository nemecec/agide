import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteNoteService } from '../notes/SqliteNoteService';
import { InMemoryNoteFiles } from '../notes/InMemoryNoteFiles';
import { extractMdastFacts } from '../notes/mdastFacts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { InMemoryNoteService } from '../notes/InMemoryNoteService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { FakeSessionService } from '../session/FakeSessionService';
import { migrate, openStore } from '../store';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { SURFACE_CLAUDE_SESSION, SURFACE_NOTE } from '../surfaces/types';
import { AssistantRegistry } from './registry';
import { AssistantPreferencesRows } from './auditStore';
import { TrustedPreferences, PREFERENCES_STARTER } from './preferences';
import { MemoryAssistantStateStore, FileAssistantStateStore } from './stateStore';
import { AssistantLifecycle, ASSISTANT_OFF_TEXT, PRESENT_LEAF_TEXT } from './lifecycle';
import type { AssistantBlocked } from './types';
const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach((fn) => fn()); vi.restoreAllMocks(); });
function rig() {
  const db = openStore(':memory:');
  const tree = new InMemoryTreeService();
  const registry = new AssistantRegistry({ db, tree });
  const rows = new AssistantPreferencesRows(db);
  const notes = new InMemoryNoteService({ tree, settings: () => DEFAULT_NOTES_SETTINGS });
  const preferences = new TrustedPreferences({ rows, notes, now: () => new Date(), moved: vi.fn() });
  const sessions = new FakeSessionService();
  const store = new MemoryAssistantStateStore();
  const ports = { overBudget: () => false, offered: true, tree, registry, notes, preferences, sessions, store, directory: '/test/assistant', signedIn: vi.fn(async () => true), prepareDirectory: vi.fn((): AssistantBlocked | undefined => undefined), focus: vi.fn(async (_id: string) => {}), changed: vi.fn(), log: vi.fn() };
  const lifecycle = new AssistantLifecycle(ports);
  sessions.subscribe((event) => { if (event.type === 'session.exited') lifecycle.sessionEnded(event.session.id); });
  cleanups.push(() => db.close());
  return { ...ports, ports, lifecycle, rows, db };
}
function moveFixture(r: ReturnType<typeof rig>, folderId: string, nodeId: string, parentId: string): void {
  r.tree.seal(folderId, 'assistant').unseal();
  r.tree.move(nodeId, { parentId, index: 0 });
  r.tree.seal(folderId, 'assistant');
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }

describe('assistant lifecycle', () => {
  it('creates an app named sealed folder first and registers before creating its session', async () => {
    const r = rig(); r.tree.createFolder({ title: 'Other', titleSource: 'user' });
    const create = r.sessions.create.bind(r.sessions);
    vi.spyOn(r.sessions, 'create').mockImplementation(async (input) => { expect(r.registry.current, 'row exists before create').toBe(input.id); return create(input); });
    const view = await r.lifecycle.enable();
    expect(view.status, 'start completed').toBe('ready');
    expect(r.tree.children(null)[0], 'assistant is first and sealed').toMatchObject({ id: view.state.folderId, titleSource: 'app', sealedBy: 'assistant' });
    expect(r.tree.children(view.state.folderId!).map((node) => node.titleSource), 'both titles are app text').toEqual(['app', 'app']);
    expect(r.notes.get(view.state.preferencesNoteId!)?.agentWrites, 'assistant proposes preferences for review').toBe('review');
    expect(r.sessions.get(view.state.sessionId!), 'launch uses the allocated id and mode').toMatchObject({ permissionMode: 'default', launchPath: 'pty', cwd: '/test/assistant' });
    expect(r.changed.mock.calls.map(([event]) => event.status), 'state transitions').toEqual(['starting', 'ready']);
    await r.lifecycle.enable();
    expect(r.lifecycle.view().state.sessionId, 'repeated enable keeps the same process').toBe(view.state.sessionId);
  });
  it('restarts through the seal, retires the previous leaf and resumes exited sessions fresh', async () => {
    const r = rig(); const first = await r.lifecycle.enable();
    const next = await r.lifecycle.restart();
    expect(next.leafId, 'fresh leaf').not.toBe(first.state.leafId);
    expect(r.tree.get(first.state.leafId!), 'previous leaf removed').toBeUndefined();
    expect(r.registry.sessions()[0]?.retiredAt, 'row retired').toBeDefined();
    const id = r.lifecycle.view().state.sessionId!; r.sessions.exit(id);
    expect(r.lifecycle.view().status, 'exit leaves ready').toBe('ready');
    const resumed = await r.lifecycle.resume(id);
    expect(resumed.sessionId, 'resume creates fresh id').not.toBe(id);
    expect(r.tree.children(first.state.folderId!).filter((n) => n.kind === 'leaf' && n.surfaceType === SURFACE_CLAUDE_SESSION), 'one session leaf').toHaveLength(1);
  });
  it('does nothing at startup when off or unreadable and ignores a forged folder', async () => {
    const r = rig(); const folder = r.tree.createFolder({ title: 'User', titleSource: 'user' });
    vi.spyOn(r.store, 'get').mockReturnValue({ state: { ...r.store.get().state, folderId: folder.id }, unreadable: true });
    const set = vi.spyOn(r.store, 'set'); const life = new AssistantLifecycle(r.ports);
    life.sealAll(); await life.startIfEnabled();
    expect(r.tree.get(folder.id)?.sealedBy, 'state file alone cannot seal').toBeUndefined();
    expect(set, 'off startup writes nothing').not.toHaveBeenCalled();
    expect(r.signedIn, 'off startup checks no login').not.toHaveBeenCalled();
    r.registry.begin('former', folder.id); life.sealAll();
    expect(r.tree.get(folder.id)?.sealedBy, 'durable row seals despite unreadable file').toBe('assistant');
  });
  it('finds the sealed folder and note after a signed out first enable and app restart', async () => {
    const r = rig(); r.signedIn.mockResolvedValue(false);
    const first = await r.lifecycle.enable();
    expect(first.status, 'missing login').toBe('signed_out');
    const life = new AssistantLifecycle(r.ports); life.sealAll(); r.signedIn.mockResolvedValue(true); await life.startIfEnabled();
    expect(life.view().state.folderId, 'same sealed folder').toBe(first.state.folderId);
    expect(life.view().state.preferencesNoteId, 'same note').toBe(first.state.preferencesNoteId);
    expect(r.tree.children(null), 'no extra folder').toHaveLength(1);
  });
  it('leaves a running session intact when the directory or login refuses restart', async () => {
    const r = rig(); const first = await r.lifecycle.enable();
    r.prepareDirectory.mockReturnValue({ reason: 'directory_files' });
    await expect(r.lifecycle.restart(), 'directory refuses').rejects.toMatchObject({ code: 'refused' });
    expect(r.registry.current, 'present session kept').toBe(first.state.sessionId);
    expect(r.lifecycle.view().status, 'present session stays ready').toBe('ready');
    r.signedIn.mockResolvedValue(false);
    await expect(r.lifecycle.restart(), 'login refuses').rejects.toMatchObject({ code: 'refused' });
    expect(r.sessions.get(first.state.sessionId!)?.status, 'present process runs').toBe('idle');
    expect(r.lifecycle.view().status, 'login refusal leaves running state ready').toBe('ready');
  });
  it.each(['hook_transport', 'directory_files', 'directory_writable', 'parent_claude_md', 'no_grant', 'launch_failed'] as const)('reports %s without a leaf or current session', async (reason) => {
    const r = rig();
    if (['directory_files', 'directory_writable', 'parent_claude_md'].includes(reason)) r.prepareDirectory.mockReturnValue({ reason });
    else vi.spyOn(r.sessions, 'create').mockImplementation(async () => { r.lifecycle.launchRefused({ reason }); throw new Error('private service error'); });
    const view = await r.lifecycle.enable();
    expect(view, 'blocked reason').toMatchObject({ status: 'blocked', blocked: { reason } });
    expect(view.state.leafId, 'no leaf').toBeUndefined();
    expect(r.registry.current, 'current cleared').toBeUndefined();
  });
  it('focuses the present leaf before refusing a former resume and refuses while off', async () => {
    const r = rig(); await expect(r.lifecycle.resume('old'), 'off resume').rejects.toThrow(ASSISTANT_OFF_TEXT);
    await expect(r.lifecycle.restart(), 'off restart').rejects.toMatchObject({ code: 'refused' });
    const first = await r.lifecycle.enable();
    expect(await r.lifecycle.resume(first.state.sessionId!), 'present resume').toMatchObject({ sessionId: first.state.sessionId });
    await expect(r.lifecycle.resume('old'), 'former resume').rejects.toThrow(PRESENT_LEAF_TEXT);
    expect(r.focus, 'present leaf focused').toHaveBeenCalledWith(first.state.leafId);
    expect(r.sessions.list(), 'no second session').toHaveLength(1);
  });
  it.each(['disable', 'dispose'] as const)('cancels a pending login on %s', async (action) => {
    const r = rig(); const login = deferred<boolean>(); r.signedIn.mockReturnValue(login.promise);
    const enabling = r.lifecycle.enable(); await Promise.resolve();
    const ending = action === 'disable' ? r.lifecycle.disable(false) : r.lifecycle.dispose();
    login.resolve(true); await enabling; await ending;
    expect(r.sessions.list(), 'no process after cancellation').toEqual([]);
  });
  it('closes a session created during disable and serializes simultaneous enables', async () => {
    const r = rig(); const created = deferred<void>(); const reached = deferred<void>(); const create = r.sessions.create.bind(r.sessions);
    vi.spyOn(r.sessions, 'create').mockImplementation(async (input) => { const result = await create(input); reached.resolve(); await created.promise; return result; });
    const enabling = r.lifecycle.enable(); await reached.promise; const disabling = r.lifecycle.disable(false); created.resolve(); await enabling; await disabling;
    expect(r.sessions.list(), 'created process closed').toEqual([]);
    const enabled = await Promise.all([r.lifecycle.enable(), r.lifecycle.enable()]);
    expect(enabled[0]!.state.sessionId, 'concurrent enables return the same session').toBe(enabled[1]!.state.sessionId);
    expect(r.sessions.list(), 'one process for concurrent enables').toHaveLength(1);
  });
  it('removes the folder and preferences row, keeps session rows and enables in a new folder', async () => {
    const r = rig(); const first = await r.lifecycle.enable(); await r.lifecycle.disable(true);
    expect(r.tree.get(first.state.folderId!), 'folder removed').toBeUndefined();
    expect(r.rows.get(first.state.preferencesNoteId!), 'trusted row removed').toBeUndefined();
    expect(r.registry.sessions(), 'session history retained').toHaveLength(1);
    const next = await r.lifecycle.enable(); expect(next.state.folderId, 'new folder').not.toBe(first.state.folderId);
  });
  it('a failed write starts nothing and does not poison the queue', async () => {
    const r = rig(); vi.spyOn(r.store, 'set').mockImplementationOnce(() => { throw new Error('disk'); });
    await expect(r.lifecycle.enable(), 'fixed write failure').rejects.toThrow("The app could not write the assistant's state");
    expect(r.tree.list(), 'nothing created').toEqual([]);
    expect((await r.lifecycle.enable()).status, 'queue recovers').toBe('ready');
    expect(r.log, 'failure logged').toHaveBeenCalled();
  });
  it('leaves foreign and uncloseable leaves for the unretired view', async () => {
    const r = rig(); const first = await r.lifecycle.enable(); const folder = first.state.folderId!;
    const sealed = r.tree.seal(folder, 'assistant');
    const foreign = sealed.createLeaf({ parentId: folder, title: 'Other', titleSource: 'app', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'foreign' });
    r.store.set({ ...r.lifecycle.view().state, leafId: foreign.id });
    const life = new AssistantLifecycle(r.ports);
    vi.spyOn(r.sessions, 'close').mockRejectedValue(new Error('cannot close'));
    await life.restart();
    expect(r.tree.get(foreign.id), 'foreign session retained').toBeDefined();
    expect(life.view().unretired, 'failed close remains listed').toContain(first.state.leafId);
  });
  it('blocks a missing preferences identity and creates a starter only through recovery', async () => {
    const r = rig(); const first = await r.lifecycle.enable(); await r.lifecycle.disable(false);
    const noteLeaf = r.notes.get(first.state.preferencesNoteId!)!.nodeId;
    r.tree.seal(first.state.folderId!, 'assistant').remove(noteLeaf);
    expect((await r.lifecycle.enable()).blocked?.reason, 'missing identity blocks startup').toBe('preferences_missing');
    expect(r.rows.get(first.state.preferencesNoteId!), 'old trust remains available for restoration').toBeDefined();
    const recovered = await r.lifecycle.makePreferences();
    expect(recovered.status, 'recovery resumes enabled assistant').toBe('ready');
    expect(recovered.state.preferencesNoteId, 'recovery records a new identity').not.toBe(first.state.preferencesNoteId);
    expect(r.rows.get(first.state.preferencesNoteId!), 'recovery removes old trusted row').toBeUndefined();
  });
  it('cancels an enable that has not entered the queue yet', async () => {
    const r = rig(); const enabling = r.lifecycle.enable(); const disabling = r.lifecycle.disable(false);
    await enabling; await disabling;
    expect(r.sessions.list(), 'queued enable starts no process').toEqual([]);
    expect(r.signedIn, 'queued enable checks no login').not.toHaveBeenCalled();
  });
  it('closes the created session when the leaf fails and keeps ids when removal fails', async () => {
    const r = rig(); const seal = r.tree.seal.bind(r.tree);
    vi.spyOn(r.tree, 'seal').mockImplementation((id, owner) => ({ ...seal(id, owner), createLeaf: (input) => { if (input.surfaceType === SURFACE_CLAUDE_SESSION) throw new Error('leaf'); return seal(id, owner).createLeaf(input); } }));
    const blocked = await r.lifecycle.enable();
    expect(blocked, 'leaf failure reported').toMatchObject({ status: 'blocked', blocked: { reason: 'launch_failed' } });
    expect(r.sessions.list(), 'session closed after leaf failure').toEqual([]);
    expect(r.registry.current, 'leaf failure clears current').toBeUndefined();
    vi.mocked(r.tree.seal).mockImplementation(seal);
    const ready = await r.lifecycle.enable();
    vi.mocked(r.tree.seal).mockImplementation((id, owner) => ({ ...seal(id, owner), remove: () => { throw new Error('remove'); } }));
    await expect(r.lifecycle.disable(true), 'failed remove has fixed error').rejects.toMatchObject({ code: 'failed' });
    expect(r.lifecycle.view().state.folderId, 'ids stay after failed removal').toBe(ready.state.folderId);
    expect(r.tree.get(ready.state.folderId!)?.sealedBy, 'folder stays sealed').toBe('assistant');
    expect(r.rows.get(ready.state.preferencesNoteId!), 'preferences retained').toBeDefined();
  });
  it('keeps settings writes fixed and retries only a signed out assistant', async () => {
    const r = rig(); await r.lifecycle.retryAfterSignIn();
    expect(r.signedIn, 'off does not retry').not.toHaveBeenCalled();
    r.signedIn.mockResolvedValue(false); await r.lifecycle.enable(); r.signedIn.mockResolvedValue(true); await r.lifecycle.retryAfterSignIn();
    expect(r.lifecycle.view().status, 'sign in retries').toBe('ready');
    const runningId = r.registry.current; await r.lifecycle.retryAfterSignIn();
    expect(r.registry.current, 'ready login event keeps session id').toBe(runningId);
    const settings = { ...r.lifecycle.settings(), model: 'opus' as const };
    expect(r.lifecycle.setSettings(settings), 'settings persisted').toEqual(settings);
    vi.spyOn(r.store, 'set').mockImplementation(() => { throw new Error('settings'); });
    expect(() => r.lifecycle.setSettings(settings), 'fixed settings write error').toThrow("The app could not write the assistant's state");
    await expect(r.lifecycle.disable(false), 'fixed disable write error').rejects.toThrow("The app could not write the assistant's state");
  });

  it('finds the newest row folder when older rows revisit a folder', async () => {
    const r = rig();
    const a = r.tree.createFolder({ title: 'A', titleSource: 'app' });
    const b = r.tree.createFolder({ title: 'B', titleSource: 'app' });
    r.registry.begin('a1', a.id); r.registry.begin('b1', b.id); r.registry.begin('a2', a.id); r.registry.clear('a2');
    expect((await r.lifecycle.enable()).state.folderId, 'newest row wins over distinct-folder order').toBe(a.id);
  });

  it('handles login errors, focus errors and an unclassified launch refusal with fixed answers', async () => {
    const r = rig(); r.signedIn.mockRejectedValueOnce(new Error('login internals'));
    expect(await r.lifecycle.enable(), 'login check has no answer').toMatchObject({ status: 'blocked', blocked: { reason: 'login_check' } });
    const ready = await r.lifecycle.enable(); r.focus.mockRejectedValueOnce(new Error('focus internals'));
    await expect(r.lifecycle.resume('former'), 'focus failure cannot expose internals').rejects.toThrow(PRESENT_LEAF_TEXT);
    expect(r.sessions.get(ready.state.sessionId!)?.status, 'focus failure keeps process').toBe('idle');
    vi.spyOn(r.sessions, 'create').mockRejectedValueOnce(new Error('launch internals'));
    await expect(r.lifecycle.restart(), 'unclassified failure uses fixed reason').rejects.toThrow('The app could not start the assistant');
    expect(r.lifecycle.view().blocked, 'fallback reason').toEqual({ reason: 'launch_failed' });
    expect(r.registry.current, 'unclassified failure clears current').toBeUndefined();
  });
  it('keeps the session and in-memory ids when the final state write fails', async () => {
    const r = rig(); const set = r.store.set.bind(r.store);
    vi.spyOn(r.store, 'set').mockImplementation((state) => { if (state.leafId) throw new Error('final write'); set(state); });
    const ready = await r.lifecycle.enable();
    expect(ready.status, 'session stays ready').toBe('ready');
    expect(r.sessions.get(ready.state.sessionId!), 'running session retained').toBeDefined();
    expect(r.tree.get(ready.state.leafId!), 'leaf retained').toBeDefined();
    expect(r.log, 'failed state write logged').toHaveBeenCalled();
  });
  it('seals other valid row folders after one seal fails and ignores nested or missing folders', () => {
    const r = rig(); const a = r.tree.createFolder({ title: 'A', titleSource: 'app' });
    const b = r.tree.createFolder({ title: 'B', titleSource: 'app' });
    const nested = r.tree.createFolder({ parentId: b.id, title: 'Nested', titleSource: 'app' });
    for (const [id, folder] of [['one', a.id], ['two', b.id], ['three', nested.id], ['four', 'missing']] as const) r.registry.begin(id, folder);
    const seal = r.tree.seal.bind(r.tree);
    vi.spyOn(r.tree, 'seal').mockImplementation((id, owner) => { if (id === a.id) throw new Error('seal failure'); return seal(id, owner); });
    r.lifecycle.sealAll();
    expect(r.tree.get(b.id)?.sealedBy, 'other folder sealed').toBe('assistant');
    expect(r.tree.get(nested.id)?.sealedBy, 'nested folder not sealed').toBeUndefined();
    expect(r.log, 'seal failure logged').toHaveBeenCalled();
  });
  it('does not retire a non-session leaf or a leaf outside the current folder', async () => {
    const r = rig(); const first = await r.lifecycle.enable();
    const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'app' });
    const outsideLeaf = r.tree.createLeaf({ parentId: outside.id, title: 'Other', titleSource: 'app', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'other' });
    const noteLeaf = r.tree.children(first.state.folderId!).find(n => n.kind === 'leaf' && n.surfaceType === SURFACE_NOTE)!;
    r.registry.begin('outside-row', first.state.folderId!); r.registry.setLeaf('outside-row', outsideLeaf.id);
    r.registry.begin('note-row', first.state.folderId!); r.registry.setLeaf('note-row', noteLeaf.id); r.registry.clear('note-row');
    await r.lifecycle.restart();
    expect(r.lifecycle.view().unretired, 'both invalid leaves retained and listed').toEqual(expect.arrayContaining([outsideLeaf.id, noteLeaf.id]));
    expect(r.tree.get(outsideLeaf.id), 'outside leaf remains').toBeDefined();
    expect(r.tree.get(noteLeaf.id), 'note remains').toBeDefined();
  });
  it('waits for retirement to close before removing and preserves the leaf when removal fails', async () => {
    const r = rig(); const first = await r.lifecycle.enable(); const seal = r.tree.seal.bind(r.tree);
    vi.spyOn(r.tree, 'seal').mockImplementation((id, owner) => {
      const handle = seal(id, owner);
      return { ...handle, remove: (nodeId) => {
        expect(r.sessions.get(first.state.sessionId!), 'session closed before leaf removal').toBeUndefined();
        if (nodeId === first.state.leafId) throw new Error('retire remove');
        return handle.remove(nodeId);
      } };
    });
    await r.lifecycle.restart();
    expect(r.lifecycle.view().unretired, 'remove failure retained').toContain(first.state.leafId);
    expect(r.registry.sessions()[0]?.retiredAt, 'failed removal is not retired').toBeUndefined();
  });

  it('ignores a forged preferences id outside the assistant folder', async () => {
    const r = rig(); const first = await r.lifecycle.enable();
    const other = r.tree.createFolder({ title: 'User', titleSource: 'user' });
    const note = r.notes.create({ folderId: other.id, title: 'Private', body: 'Outside text', titleSource: 'user' }, { kind: 'ui' });
    r.rows.put({ noteId: note.id, revision: note.revision, body: 'Outside text', trustedAt: new Date().toISOString() });
    expect(r.rows.get(note.id)?.body, 'foreign trusted row exists before disabling').toBe('Outside text');
    r.store.set({ ...first.state, preferencesNoteId: note.id });
    const life = new AssistantLifecycle(r.ports);
    expect(life.view().state.preferencesNoteId, 'foreign note cannot be confirmed through assistant commands').toBeUndefined();
    expect(life.view().preferences, 'foreign preferences are not exposed').toBeUndefined();
    await life.disable(true);
    expect(r.rows.get(note.id), 'recorded row is removed on explicit folder removal').toBeUndefined();
    expect(r.rows.get(first.state.preferencesNoteId!), 'actual preferences row is removed').toBeUndefined();
    expect(r.tree.get(note.nodeId), 'foreign note stays').toBeDefined();
  });

});

it.each(['restart', 'disable'] as const)('retains a failed stop across %s and retries before a new launch', async (action) => {
  const r = rig(); const first = await r.lifecycle.enable();
  const stop = vi.spyOn(r.sessions, 'stop').mockRejectedValueOnce(new Error('stop'));
  await expect(action === 'restart' ? r.lifecycle.restart() : r.lifecycle.disable(false), 'failed stop refuses').rejects.toMatchObject({ code: 'refused' });
  expect(r.lifecycle.view(), 'live session is blocked').toMatchObject({ status: 'blocked', blocked: { reason: 'stop_failed' } });
  expect(r.registry.current, 'authority revoked').toBeUndefined();
  expect(r.changed, 'event carries failed stop').toHaveBeenLastCalledWith(expect.objectContaining({ status: 'blocked', blocked: { reason: 'stop_failed' } }));
  expect(r.sessions.get(first.state.sessionId!)?.status, 'old process survives rejection').toBe('idle');
  await r.lifecycle.enable();
  expect(stop, 'retry ends the remembered session').toHaveBeenLastCalledWith(first.state.sessionId);
  expect(r.sessions.list().filter(s => s.status !== 'exited'), 'only the replacement runs').toHaveLength(1);
});
it('removes a leaf when recording its pointer fails', async () => {
  const r = rig(); vi.spyOn(r.registry, 'setLeaf').mockImplementationOnce(() => { throw new Error('insert'); });
  expect((await r.lifecycle.enable()).status, 'failed pointer ends startup').toBe('blocked');
  expect(r.tree.list().filter(n => n.kind === 'leaf' && n.surfaceType === SURFACE_CLAUDE_SESSION), 'no orphan leaf').toEqual([]);
  expect(r.sessions.list(), 'created session closed').toEqual([]);
});
it('discovers and retires a leaf absent from its session row after restart', async () => {
  const r = rig(); const first = await r.lifecycle.enable(); await r.lifecycle.disable(false);
  r.registry.begin('orphan', first.state.folderId!); r.registry.clear('orphan');
  const leaf = r.tree.seal(first.state.folderId!, 'assistant').createLeaf({ parentId: first.state.folderId!, title: 'Assistant', titleSource: 'app', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'orphan' });
  const life = new AssistantLifecycle(r.ports);
  expect(life.view().unretired, 'orphan discovered by surface id').toContain(leaf.id);
  await life.enable();
  expect(r.tree.get(leaf.id), 'orphan retired').toBeUndefined();
});
it.each(['begin', 'prepare', 'note', 'preferences'] as const)('finalizes startup when %s throws', async (step) => {
  const r = rig(); const fail = () => { throw new Error('failure'); };
  if (step === 'begin') vi.spyOn(r.registry, 'begin').mockImplementationOnce(fail);
  if (step === 'prepare') r.prepareDirectory.mockImplementationOnce(fail);
  if (step === 'note') vi.spyOn(r.notes, 'create').mockImplementationOnce(fail);
  if (step === 'preferences') vi.spyOn(r.preferences, 'replaceForRecovery').mockImplementationOnce(fail);
  await r.lifecycle.enable().catch(() => undefined);
  expect(r.lifecycle.view().status, 'failed startup has a final status').toBe('blocked');
  const life = new AssistantLifecycle(r.ports); await life.enable();
  expect(r.tree.children(null), 'restart reuses sealed folder').toHaveLength(1);
  expect(life.view().status, 'retry completes').toBe('ready');
});
it('closes a session that exits during creation without publishing a ready leaf', async () => {
  const r = rig(); const create = r.sessions.create.bind(r.sessions);
  vi.spyOn(r.sessions, 'create').mockImplementation(async input => { const session = await create(input); r.sessions.exit(session.id); return session; });
  expect((await r.lifecycle.enable()).status, 'exit during launch is blocked').toBe('blocked');
  expect(r.sessions.list(), 'exited launch closed').toEqual([]);
});
it('dispose ends the active session and finalizes a pending start', async () => {
  const r = rig(); await r.lifecycle.enable(); await r.lifecycle.dispose();
  expect(r.sessions.list().every(s => s.status === 'exited'), 'dispose stops active process').toBe(true);
  expect(r.lifecycle.view().status, 'dispose final status').toBe('off');
});

it.each(['folder', 'seal', 'note-leaf', 'note', 'rights', 'trust', 'state'] as const)('recovers from a crash after %s with the same database', async step => {
  const r = rig();
  const build = () => {
    const tree = new SqliteTreeService(r.db);
    migrate(r.db, INBOX_MODULE, inboxMigrations);
    const notes = new SqliteNoteService({ db: r.db, tree, settings: () => DEFAULT_NOTES_SETTINGS, files: new InMemoryNoteFiles([]), extract: extractMdastFacts });
    const registry = new AssistantRegistry({ db: r.db, tree });
    const preferences = new TrustedPreferences({ rows: r.rows, notes, now: () => new Date(), moved: vi.fn() });
    return { ...r.ports, tree, notes, registry, preferences };
  };
  const ports = build();
  const crash = () => { throw new Error('simulated crash'); };
  if (step === 'folder') { const original = ports.tree.createFolder.bind(ports.tree); vi.spyOn(ports.tree, 'createFolder').mockImplementationOnce(input => { original(input); return crash(); }); }
  if (step === 'seal') { const original = ports.tree.seal.bind(ports.tree); vi.spyOn(ports.tree, 'seal').mockImplementationOnce((id, owner) => { original(id, owner); return crash(); }); }
  if (step === 'note-leaf') { const original = ports.tree.seal.bind(ports.tree); vi.spyOn(ports.tree, 'seal').mockImplementation((id, owner) => { const handle = original(id, owner); return { ...handle, createLeaf: input => { handle.createLeaf(input); return crash(); } }; }); }
  if (step === 'note') { const original = ports.notes.create.bind(ports.notes); vi.spyOn(ports.notes, 'create').mockImplementationOnce((input, caller, handle) => { original(input, caller, handle); return crash(); }); }
  if (step === 'rights') { const original = ports.notes.setAgentWrites.bind(ports.notes); vi.spyOn(ports.notes, 'setAgentWrites').mockImplementationOnce((id, mode) => { original(id, mode); return crash(); }); }
  if (step === 'trust') vi.spyOn(ports.preferences, 'replaceForRecovery').mockImplementationOnce(crash);
  if (step === 'state') { const original = ports.store.set.bind(ports.store); vi.spyOn(ports.store, 'set').mockImplementation(state => { if (state.folderId) return crash(); original(state); }); }
  const life = new AssistantLifecycle(ports); await life.enable().catch(() => undefined);
  expect(life.view().status, 'crashed startup finalized').not.toBe('starting');
  expect(ports.tree.children(null).every(node => node.sealedBy === 'assistant'), 'every committed folder sealed').toBe(true);
  vi.restoreAllMocks();
  const restartedPorts = build(); const restarted = new AssistantLifecycle(restartedPorts);
  await restarted.enable();
  expect(restarted.view().status, 'restart succeeds').toBe('ready');
  expect(restartedPorts.tree.children(null), 'same database has one folder').toHaveLength(1);
  expect(restartedPorts.tree.children(restarted.view().state.folderId!).filter(n => n.kind === 'leaf' && n.surfaceType === SURFACE_NOTE), 'orphan initial leaf is preserved').toHaveLength(step === 'note-leaf' ? 2 : 1);
});
it('retries Turn off after a stop rejection', async () => {
  const r = rig(); const first = await r.lifecycle.enable();
  vi.spyOn(r.sessions, 'stop').mockRejectedValueOnce(new Error('stop'));
  await r.lifecycle.disable(false).catch(() => undefined);
  expect((await r.lifecycle.disable(false)).status, 'second turn off completes').toBe('off');
  expect(r.sessions.get(first.state.sessionId!)?.status, 'remembered process ended').toBe('exited');
});
it('keeps a failed cancellation close for the next stop attempt', async () => {
  const r = rig(); const wait = deferred<void>(); const reached = deferred<void>(); const create = r.sessions.create.bind(r.sessions);
  vi.spyOn(r.sessions, 'create').mockImplementation(async input => { const result = await create(input); reached.resolve(); await wait.promise; return result; });
  vi.spyOn(r.sessions, 'close').mockRejectedValueOnce(new Error('close'));
  const enabling = r.lifecycle.enable(); await reached.promise;
  const disabling = r.lifecycle.disable(false); wait.resolve(); await enabling; await disabling;
  expect(r.sessions.list().every(s => s.status === 'exited'), 'disable retries cancellation cleanup').toBe(true);
  expect(r.lifecycle.view().status, 'cancelled start finalized').toBe('off');
});

it('requires an exited status after stop resolves', async () => {
  const r = rig(); await r.lifecycle.enable();
  vi.spyOn(r.sessions, 'stop').mockResolvedValueOnce(undefined);
  await expect(r.lifecycle.restart(), 'unconfirmed stop refuses').rejects.toMatchObject({ code: 'refused' });
  expect(r.lifecycle.view().blocked?.reason, 'live session blocks').toBe('stop_failed');
  expect(r.sessions.list(), 'no second launch').toHaveLength(1);
});
it('finalizes disposal during a pending login', async () => {
  const r = rig(); const login = deferred<boolean>(); r.signedIn.mockReturnValue(login.promise);
  const start = r.lifecycle.enable(); await Promise.resolve(); await Promise.resolve();
  const disposed = r.lifecycle.dispose(); login.resolve(true); await start; await disposed;
  expect(r.lifecycle.view().status, 'cancelled login is off').toBe('off');
});

it.each(['state', 'note'] as const)('keeps the running state after an early %s restart failure', async step => {
  const r = rig(); const first = await r.lifecycle.enable();
  if (step === 'state') vi.spyOn(r.store, 'set').mockImplementationOnce(() => { throw new Error('write'); });
  else vi.spyOn(r.notes, 'setAgentWrites').mockImplementationOnce(() => { throw new Error('note'); });
  await expect(r.lifecycle.restart(), 'restart reports failure').rejects.toThrow();
  expect(r.lifecycle.view().status, 'running session stays ready').toBe('ready');
  expect((await r.lifecycle.enable()).state.sessionId, 'enable keeps the running session').toBe(first.state.sessionId);
});
it.each(['login', 'directory'])('checks the live session again after a pending %s refusal', async reason => {
  const r = rig(); const first = await r.lifecycle.enable(); const login = deferred<boolean>();
  r.signedIn.mockReturnValueOnce(login.promise); const restarting = r.lifecycle.restart();
  await Promise.resolve(); await Promise.resolve(); r.sessions.exit(first.state.sessionId!);
  if (reason === 'directory') r.prepareDirectory.mockReturnValueOnce({ reason: 'directory_files' });
  login.resolve(reason === 'directory');
  await expect(restarting, 'login refusal').rejects.toThrow();
  expect(r.lifecycle.view().status, 'ended process cannot be ready').toBe(reason === 'login' ? 'signed_out' : 'blocked');
  if (reason === 'login') await r.lifecycle.retryAfterSignIn(); else await r.lifecycle.enable();
  expect(r.registry.current, 'login retry starts a new session').not.toBe(first.state.sessionId);
});
it('stops before reporting a failed disable write and shows the stored enable flag', async () => {
  const r = rig(); const first = await r.lifecycle.enable();
  vi.spyOn(r.store, 'set').mockImplementationOnce(() => { throw new Error('write'); });
  await expect(r.lifecycle.disable(false), 'write failure reported').rejects.toThrow('write');
  expect(r.sessions.get(first.state.sessionId!)?.status, 'process stopped despite failed write').toBe('exited');
  expect(r.lifecycle.view().state.enabled, 'view agrees with storage').toBe(r.store.get().state.enabled);
  expect(r.lifecycle.view().status, 'ended process is off').toBe('off');
});
it('clears a failed stop when that process exits itself', async () => {
  const r = rig(); const first = await r.lifecycle.enable();
  vi.spyOn(r.sessions, 'stop').mockRejectedValueOnce(new Error('stop'));
  await r.lifecycle.disable(false).catch(() => undefined); r.sessions.exit(first.state.sessionId!);
  expect(r.lifecycle.view(), 'exit clears stop failure').toMatchObject({ status: 'off' });
  expect(r.lifecycle.view().blocked, 'no stale blocked reason').toBeUndefined();
});
it('finds the folder with unreadable state and clears unreadable on a write', async () => {
  const r = rig(); const first = await r.lifecycle.enable();
  vi.spyOn(r.store, 'get').mockReturnValue({ state: { enabled: false, settings: first.state.settings }, unreadable: true });
  const life = new AssistantLifecycle(r.ports);
  expect(life.view().state.folderId, 'removal can find durable folder').toBe(first.state.folderId);
  expect(life.view().unreadable, 'read failure is visible').toBe(true);
  life.setSettings(first.state.settings);
  expect(life.view().unreadable, 'successful write repairs unreadable state').toBe(false);
});
it('checks session membership before scanning row folders for ordinary leaves', async () => {
  const r = rig(); const folder = r.tree.createFolder({ title: 'User', titleSource: 'user' });
  r.tree.createLeaf({ parentId: folder.id, title: 'Session', titleSource: 'app', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'ordinary' });
  const ids = vi.spyOn(r.registry, 'folderIds'); r.lifecycle.view();
  expect(ids, 'ordinary leaves require no folder table read').not.toHaveBeenCalled();
});
it('keeps the replacement at the previous index and removes all historical sessions', async () => {
  const r = rig(); const first = await r.lifecycle.enable(); const folder = first.state.folderId!;
  const sealed = r.tree.seal(folder, 'assistant');
  sealed.createLeaf({ parentId: folder, title: 'Before', titleSource: 'app', surfaceType: SURFACE_NOTE, surfaceId: 'extra', index: 0 });
  const before = r.tree.children(folder).findIndex(n => n.id === first.state.leafId);
  await r.lifecycle.restart();
  expect(r.tree.children(folder).findIndex(n => n.id === r.lifecycle.view().state.leafId), 'replacement retains index').toBe(before);
  const old = await r.sessions.create({ id: 'historical', folderId: folder, cwd: '/test' });
  r.registry.begin(old.id, folder); r.registry.clear(old.id);
  const leaf = sealed.createLeaf({ parentId: folder, title: 'Old', titleSource: 'app', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: old.id });
  r.registry.setLeaf(old.id, leaf.id);
  await r.lifecycle.disable(true);
  expect(r.sessions.list(), 'removal closes every assistant session').toEqual([]);
  expect(r.registry.sessions().every(row => row.retiredAt), 'removal retires every assistant row').toBe(true);
});
it('refuses every start after disposal begins', async () => {
  const r = rig(); const disposed = r.lifecycle.dispose();
  await r.lifecycle.enable(); await r.lifecycle.startIfEnabled(); await disposed;
  expect(r.sessions.list(), 'dispose prevents launches').toEqual([]);
});

it.each([false, true])('refuses every start when not offered with stored enabled=%s', async enabled => {
  const r = rig(); r.store.set({ ...r.store.get().state, enabled });
  const write = vi.spyOn(r.store, 'set');
  const life = new AssistantLifecycle({ ...r.ports, offered: false });
  await life.startIfEnabled(); await life.retryAfterSignIn();
  for (const start of [() => life.enable(), () => life.resume('old'), () => life.restart()]) {
    await expect(start(), 'start refused before side effects').rejects.toMatchObject({ code: 'refused', message: 'The personal assistant is not offered yet: checks of Claude in a terminal are open (record 0054, section 11).' });
  }
  expect(life.view(), 'unoffered state stays off').toMatchObject({ offered: false, status: 'off', state: { enabled } });
  expect(write, 'start writes nothing').not.toHaveBeenCalled();
  expect(r.tree.list(), 'start creates no folder').toEqual([]);
  expect(r.sessions.list(), 'start creates no session').toEqual([]);
  expect(r.signedIn, 'start checks no login').not.toHaveBeenCalled();
  expect(r.prepareDirectory, 'start checks no directory').not.toHaveBeenCalled();
});
it('keeps starting during its own stop and recovers a failed stop to ready', async () => {
  const r = rig(); await r.lifecycle.enable(); r.changed.mockClear();
  await r.lifecycle.restart();
  expect(r.changed.mock.calls.map(([event]) => event.status), 'restart has no off event').toEqual(['starting', 'ready']);
  const id = r.lifecycle.view().state.sessionId!;
  vi.spyOn(r.sessions, 'stop').mockRejectedValueOnce(new Error('stop failed'));
  await expect(r.lifecycle.restart(), 'failed stop refuses restart').rejects.toMatchObject({ code: 'refused' });
  r.sessions.exit(id);
  expect(r.lifecycle.view(), 'natural exit clears failed stop while enabled').toMatchObject({ status: 'ready', state: { enabled: true } });
});

it('shows the estimate over ready and refreshes without disturbing lifecycle state', async () => {
  const r = rig(); await r.lifecycle.enable();
  r.ports.overBudget = () => true; r.lifecycle.refresh();
  expect(r.lifecycle.view().status, 'ready exposes daily estimate').toBe('over_budget');
  expect(r.changed.mock.calls.at(-1)?.[0].status, 'event exposes daily estimate').toBe('over_budget');
  r.ports.overBudget = () => false; r.lifecycle.refresh();
  expect(r.lifecycle.view().status, 'raised estimate restores ready').toBe('ready');
  await r.lifecycle.disable(false); r.ports.overBudget = () => true;
  expect(r.lifecycle.view().status, 'off status stays off above estimate').toBe('off');
});

it.each([false, true])('continues only a byte-equal interrupted starter, changed=%s', async changed => {
  const r = rig();
  const folder = r.tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
  const sealed = r.tree.seal(folder.id, 'assistant');
  const text = changed ? PREFERENCES_STARTER + 'outside words' : PREFERENCES_STARTER;
  const note = r.notes.create({ folderId: folder.id, title: 'Unrelated title', titleSource: 'app', body: text }, { kind: 'ui' }, sealed);
  const ready = await r.lifecycle.enable();
  expect(ready.status, 'interrupted first setup can continue').toBe('ready');
  expect(ready.state.preferencesNoteId === note.id, 'only byte-equal initial text reuses identity').toBe(!changed);
  expect(r.notes.read(note.id, {}, { kind: 'ui' }).text, 'old text stays unchanged').toBe(text);
  expect(r.tree.get(note.nodeId)?.parentId, 'old placement stays unchanged').toBe(folder.id);
  expect(r.rows.get(ready.state.preferencesNoteId!)?.body, 'only starter trusted').toBe(PREFERENCES_STARTER);
});
it('preserves an orphan first-setup leaf and blocks ambiguous contents', async () => {
  const r = rig();
  const folder = r.tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
  const sealed = r.tree.seal(folder.id, 'assistant');
  const orphan = sealed.createLeaf({ title: 'Preferences', titleSource: 'app', parentId: folder.id, surfaceType: SURFACE_NOTE, surfaceId: 'missing' });
  expect((await r.lifecycle.enable()).status, 'orphan setup can continue with a new starter').toBe('ready');
  expect(r.tree.get(orphan.id), 'orphan is preserved').toMatchObject({ id: orphan.id, parentId: orphan.parentId, surfaceId: 'missing' });
  await r.lifecycle.disable(false);
  r.store.set({ enabled: true, settings: r.store.get().state.settings, folderId: folder.id });
  const life = new AssistantLifecycle(r.ports);
  expect((await life.enable()).blocked?.reason, 'missing recorded identity with trusted rows blocks selection').toBe('preferences_setup');
  expect((await life.makePreferences()).status, 'ambiguous setup offers explicit recovery').toBe('ready');
  expect(r.tree.get(orphan.id), 'explicit recovery preserves orphan too').toMatchObject({ id: orphan.id, parentId: orphan.parentId, surfaceId: 'missing' });
});
it('blocks moved preferences before the running fast path and preserves old text during recovery', async () => {
  const r = rig(); const first = await r.lifecycle.enable();
  const note = r.notes.get(first.state.preferencesNoteId!)!;
  await r.notes.save(note.id, 'trusted words', note.revision);
  const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
  moveFixture(r, first.state.folderId!, note.nodeId, outside.id);
  expect((await r.lifecycle.enable()).blocked?.reason, 'invalid running identity is blocked').toBe('preferences_moved');
  expect(r.sessions.get(first.state.sessionId!)?.status, 'invalid assistant ended').toBe('exited');
  const recovered = await r.lifecycle.makePreferences();
  expect(recovered.state.preferencesNoteId, 'new identity recorded').not.toBe(note.id);
  expect(r.notes.read(note.id, {}, { kind: 'ui' }).text, 'old text remains ordinary').toBe('trusted words');
  expect(r.tree.get(note.nodeId)?.parentId, 'old placement preserved').toBe(outside.id);
  expect(r.rows.get(note.id), 'old trusted row removed').toBeUndefined();
  await expect(r.lifecycle.makePreferences(), 'stale recovery button cannot replace valid identity').rejects.toMatchObject({ code: 'refused' });
});
it('restores only the exact original identity and refuses a stale recovery button', async () => {
  const r = rig(); const first = await r.lifecycle.enable(); await r.lifecycle.disable(false);
  const note = r.notes.get(first.state.preferencesNoteId!)!;
  const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
  const sealed = r.tree.seal(first.state.folderId!, 'assistant');
  moveFixture(r, first.state.folderId!, note.nodeId, outside.id);
  const copy = r.notes.create({ folderId: first.state.folderId!, title: 'Preferences', body: PREFERENCES_STARTER }, { kind: 'ui' }, sealed);
  expect((await r.lifecycle.enable()).blocked?.reason, 'copy with new id cannot replace original').toBe('preferences_moved');
  moveFixture(r, first.state.folderId!, note.nodeId, first.state.folderId!);
  expect((await r.lifecycle.enable()).state.preferencesNoteId, 'exact identity restored').toBe(note.id);
  expect(r.rows.get(note.id)?.revision, 'restoration preserves trusted history').toBe(1);
  await expect(r.lifecycle.makePreferences(), 'stale recovery refuses restored original').rejects.toMatchObject({ code: 'refused' });
  expect(r.notes.read(copy.id, {}, { kind: 'ui' }).text, 'unrelated copy preserved').toBe(PREFERENCES_STARTER);
});
it.each(['missing', 'surface'] as const)('blocks a %s preferences leaf without fallback', async damage => {
  const r = rig(); const first = await r.lifecycle.enable();
  const note = r.notes.get(first.state.preferencesNoteId!)!; const get = r.tree.get.bind(r.tree);
  vi.spyOn(r.tree, 'get').mockImplementation(id => { const node = get(id); if (id !== note.nodeId) return node; return damage === 'missing' ? undefined : node?.kind === 'leaf' ? { ...node, surfaceId: 'other' } : node; });
  expect(r.lifecycle.preferencesNoteId(), 'invalid leaf exposes no preferences id').toBeUndefined();
  expect((await r.lifecycle.enable()).blocked?.reason, 'invalid leaf names specific reason').toBe('preferences_leaf');
});
it.each(['transaction', 'state', 'finish'] as const)('replays a recovery interrupted at %s without trusting later text', async boundary => {
  const r = rig(); const first = await r.lifecycle.enable(); await r.lifecycle.disable(false);
  const note = r.notes.get(first.state.preferencesNoteId!)!;
  const outside = r.tree.createFolder({ title: 'Outside', titleSource: 'user' });
  moveFixture(r, first.state.folderId!, note.nodeId, outside.id);
  const fail = () => { throw new Error('interrupted handoff'); };
  if (boundary === 'transaction') vi.spyOn(r.rows, 'replaceForRecovery').mockImplementationOnce(fail);
  if (boundary === 'state') vi.spyOn(r.store, 'set').mockImplementationOnce(fail);
  if (boundary === 'finish') vi.spyOn(r.rows, 'finishRecovery').mockImplementationOnce(fail);
  await expect(r.lifecycle.makePreferences(), 'handoff interruption reports blocked recovery').rejects.toMatchObject({ code: 'refused' });
  const pending = r.rows.pendingRecovery();
  if (boundary === 'transaction') {
    expect(r.rows.get(note.id), 'pretransaction crash retains old trust').toBeDefined();
    const orphanIds = r.tree.children(first.state.folderId!).map(n => n.id);
    await r.lifecycle.makePreferences();
    expect(orphanIds.every(id => r.tree.get(id)), 'retry preserves untrusted created starter').toBe(true);
  } else {
    expect(pending, 'committed identity stays retryable').toBeDefined();
    expect(r.rows.get(note.id), 'committed recovery removes old trust').toBeUndefined();
    await r.notes.save(pending!.noteId, 'later words', 1);
    const life = new AssistantLifecycle(r.ports); const count = r.tree.children(first.state.folderId!).length;
    await life.enable();
    expect(life.preferencesNoteId(), 'replay uses exact journal target').toBe(pending!.noteId);
    expect(r.tree.children(first.state.folderId!).filter(n => n.kind === 'leaf' && n.surfaceType === SURFACE_NOTE).length, 'replay makes no second starter').toBe(count - 1);
    expect(r.rows.get(pending!.noteId)?.body, 'replay trusts only committed starter').toBe(PREFERENCES_STARTER);
    expect(r.rows.pendingRecovery(), 'successful replay clears journal').toBeUndefined();
  }
  expect(r.notes.read(note.id, {}, { kind: 'ui' }).text, 'every interrupted recovery preserves old text').toBe(PREFERENCES_STARTER);
});

it('reopens database and state file to finish a committed identity handoff exactly once', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'preferences-replay-'));
  const database = join(directory, 'profile.db'); const statePath = join(directory, 'assistant.json');
  const sessions = new FakeSessionService();
  const build = () => {
    const db = openStore(database); const tree = new SqliteTreeService(db);
    migrate(db, INBOX_MODULE, inboxMigrations);
    const notes = new SqliteNoteService({ db, tree, settings: () => DEFAULT_NOTES_SETTINGS, files: new InMemoryNoteFiles(), extract: extractMdastFacts });
    const registry = new AssistantRegistry({ db, tree }); const rows = new AssistantPreferencesRows(db);
    const store = new FileAssistantStateStore(statePath);
    const preferences = new TrustedPreferences({ rows, notes, now: () => new Date(), moved: () => undefined });
    const life = new AssistantLifecycle({ offered: true, overBudget: () => false, registry, tree, notes, preferences, sessions, store, directory: '/test/assistant', prepareDirectory: () => undefined, signedIn: async () => true, focus: async () => undefined, changed: () => undefined, log: () => undefined });
    cleanups.push(() => { notes.dispose(); if (db.isOpen) db.close(); });
    return { db, tree, notes, registry, rows, store, life };
  };
  const first = build(); const initial = await first.life.enable(); await first.life.disable(false);
  const old = first.notes.get(initial.state.preferencesNoteId!)!;
  first.tree.seal(initial.state.folderId!, 'assistant').remove(old.nodeId);
  const set = vi.spyOn(first.store, 'set').mockImplementationOnce(() => { throw new Error('state file interrupted'); });
  await expect(first.life.makePreferences(), 'state write fails after database commit').rejects.toMatchObject({ code: 'refused' });
  const pending = first.rows.pendingRecovery()!;
  expect(first.rows.get(old.id), 'journal commit removes old row').toBeUndefined();
  set.mockRestore();
  await first.notes.save(pending.noteId, 'later disk-independent text', 1);
  first.notes.dispose(); first.db.close();
  const reopened = build(); cleanups.push(() => rmSync(directory, { recursive: true })); const recovered = await reopened.life.enable();
  expect(recovered.state.preferencesNoteId, 'reopened journal completes same identity').toBe(pending.noteId);
  expect(new FileAssistantStateStore(statePath).get().state.preferencesNoteId, 'state file handoff persisted').toBe(pending.noteId);
  expect(reopened.rows.pendingRecovery(), 'journal cleared after file persistence').toBeUndefined();
  expect(reopened.rows.get(pending.noteId)?.body, 'later stored text is not adopted as trusted').toBe(PREFERENCES_STARTER);
  expect(reopened.tree.children(pending.folderId).filter(n => n.kind === 'leaf' && n.surfaceType === SURFACE_NOTE), 'replay creates no second starter').toHaveLength(1);
});

it('reconciles an interrupted identity handoff at disabled startup without launching', async () => {
  const r = rig(); const first = await r.lifecycle.enable(); await r.lifecycle.disable(false);
  r.tree.seal(first.state.folderId!, 'assistant').remove(r.notes.get(first.state.preferencesNoteId!)!.nodeId);
  vi.spyOn(r.store, 'set').mockImplementationOnce(() => { throw new Error('state handoff'); });
  await expect(r.lifecycle.makePreferences(), 'state handoff remains pending').rejects.toMatchObject({ code: 'refused' });
  const pending = r.rows.pendingRecovery()!;
  const life = new AssistantLifecycle(r.ports);
  const create = vi.spyOn(r.sessions, 'create');
  await life.startIfEnabled();
  expect(r.store.get().state.preferencesNoteId, 'off startup completes identity persistence').toBe(pending.noteId);
  expect(r.rows.pendingRecovery(), 'off startup clears completed journal').toBeUndefined();
  expect(r.store.get().state.enabled, 'off startup preserves disabled setting').toBe(false);
  expect(create, 'off startup launches no session').not.toHaveBeenCalled();
});

it('says that a failed login check had no answer', async () => {
  const r = rig(); await r.lifecycle.enable();
  r.signedIn.mockRejectedValueOnce(new Error('unavailable'));
  await expect(r.lifecycle.restart()).rejects.toThrow('check had no answer');
});
