import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import type { AccessRequestRecord } from '../access/types';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { REFS_PER_SESSION, type Label } from '../import/types';
import { FakeSessionService } from '../session/FakeSessionService';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { createLabelAccessHandler } from './labelAccess';
import { MemorySessionRefsStore } from './MemorySessionRefsStore';

/**
 * The `session.label` action of the access broker: what the card offers and shows, and what the app does when the user
 * decides. The broker, the inbox and the label store are the real in-memory ones; the relation of the module that owns the
 * sessions is left open here so that the handler's own checks are the ones that refuse.
 */

const KEY = 'sample/repo#7';
const NOW = new Date('2026-12-10T08:00:00.000Z');

afterEach(() => vi.useRealTimers());

async function rig(options: { related?: boolean; title?: string } = {}) {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  const tree = new InMemoryTreeService();
  const inbox = new InMemoryInboxService(tree);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Work' });
  const sessions = new FakeSessionService();
  const session = await sessions.create({ folderId: folder.id, cwd: '/work', title: options.title ?? 'Garden shed' });
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Garden shed', parentId: folder.id, surfaceType: 'claude-session', surfaceId: session.id });
  const changed: string[] = [];
  const store = new MemorySessionRefsStore((id) => changed.push(id));
  const broker = new InMemoryAccessBroker({
    inbox,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: 0, requestHours: 24 }),
    sessionTitle: (id) => sessions.get(id)?.title,
    isLive: (id) => sessions.get(id)?.status !== 'exited',
    related: () => options.related ?? true,
  });
  broker.register(createLabelAccessHandler({ store, sessions }));
  const caller = { kind: 'mcp' as const, sessionId: session.id, folderId: folder.id };
  const propose = async (ref = KEY): Promise<string> => {
    const answer = await broker.request(caller, 'session.label', { kind: 'session', id: session.id, nodeId: leaf.id }, { ref, relation: 'review' }, new AbortController().signal);
    return (answer as { requestId: string }).requestId;
  };
  const resultOf = (requestId: string) => broker.result(caller, requestId, 0, new AbortController().signal);
  return { broker, store, sessions, session, leaf, changed, propose, resultOf, caller };
}

const row = (patch: Partial<Label> = {}): Label => ({ refKind: 'pr', refKey: KEY, relation: 'review', addedBy: 'scan', inUserMessage: false, suppressed: false, firstSeenAt: '2026-12-01T00:00:00.000Z', ...patch });

describe('the session.label action', () => {
  it('offers Allow once and nothing else, so another scope is refused by the broker', async () => {
    const f = await rig();
    const id = await f.propose();
    expect(f.broker.get(id)?.offered, 'the scopes of the card').toEqual(['once']);
    await expect(f.broker.decide(id, { allow: 'session' }), 'no session scope').rejects.toMatchObject({ code: 'invalid' });
    await expect(f.broker.decide(id, { allow: 'always' }), 'no always scope').rejects.toMatchObject({ code: 'invalid' });
    expect(f.broker.get(id)?.state, 'the request is open').toBe('pending');
  });

  it('shows the reference, the relation and the title of the session as data', async () => {
    const f = await rig();
    const id = await f.propose('Sample/Repo#7');
    expect(await f.broker.detail(id), 'the reference is shown as its normalised key').toEqual({ targetTitle: 'Garden shed', label: { ref: KEY, relation: 'review' } });
    const hostile = '<b>x</b> ‮gnp.exe';
    const other = await rig({ title: hostile });
    expect((await other.broker.detail(await other.propose())).targetTitle, 'a title is returned as it is, for the card to show as text').toBe(hostile);
  });

  it('adds the label as the user at the decision, and the call that waited for it reads the result', async () => {
    const f = await rig();
    const id = await f.propose();
    expect(f.store.labelsOf(f.session.id), 'nothing is stored for a pending request').toEqual([]);
    const decided = await f.broker.decide(id, { allow: 'once' });
    expect(decided, 'the action ran at the decision').toMatchObject({ state: 'allowed', performed: true });
    const expected = { refKind: 'pr', refKey: KEY, relation: 'review', addedBy: 'user', inUserMessage: false, suppressed: false, firstSeenAt: NOW.toISOString() };
    expect(f.store.labelsOf(f.session.id), 'the label is the user\'s').toEqual([expected]);
    expect(f.changed, 'the label store told its listeners').toEqual([f.session.id]);
    expect(await f.resultOf(id), 'the agent reads what the tool returns').toEqual({ requestId: id, state: 'allowed', scope: 'once', result: { applied: true, labels: [expected] } });
  });

  it('makes a label that an agent added or a scan found the user\'s, keeping its first-seen time', async () => {
    const f = await rig();
    f.store.upsert(f.session.id, [row({ addedBy: 'agent' })]);
    f.changed.length = 0;
    await f.broker.decide(await f.propose(), { allow: 'once' });
    expect(f.store.labelsOf(f.session.id), 'one row, the user\'s, with the first-seen time').toEqual([row({ addedBy: 'user' })]);
    expect(f.changed, 'the change is announced').toEqual([f.session.id]);
  });

  it('returns only the labels that are not suppressed', async () => {
    const f = await rig();
    f.store.upsert(f.session.id, [row({ refKey: 'other/repo#1', relation: 'mentioned', addedBy: 'pr_link' }), row({ refKey: 'other/repo#2', relation: 'mentioned' })]);
    f.store.remove(f.session.id, 'other/repo#2', 'mentioned');
    const id = await f.propose();
    await f.broker.decide(id, { allow: 'once' });
    const value = await f.resultOf(id);
    const labels = (value as { result: { labels: Label[] } }).result.labels;
    expect(labels.map((label) => label.refKey), 'the removed label is not part of the answer').toEqual(['other/repo#1', KEY]);
  });

  it('refuses with a conflict, and keeps the label removed, when the user removed it between the proposal and the decision', async () => {
    const f = await rig();
    const id = await f.propose();
    f.store.upsert(f.session.id, [row({ addedBy: 'scan' })]);
    f.store.remove(f.session.id, KEY, 'review');
    f.changed.length = 0;
    const decided = await f.broker.decide(id, { allow: 'once' });
    expect(decided, 'the request ends denied with the reason conflict').toMatchObject({ state: 'denied', reason: 'conflict' });
    expect(decided.message, 'the text is neutral and names no reference').toBe('the user removed the label meanwhile');
    expect(f.store.labelsOf(f.session.id), 'the row stays suppressed and is not written again').toEqual([row({ suppressed: true })]);
    expect(f.changed, 'nothing changed').toEqual([]);
    expect(await f.resultOf(id), 'the agent reads the denial').toMatchObject({ state: 'denied', reason: 'conflict' });
  });

  it('refuses when the session is gone', async () => {
    const f = await rig();
    const id = await f.propose();
    await f.sessions.close(f.session.id);
    const decided = await f.broker.decide(id, { allow: 'once' });
    expect(decided, 'the request ends denied').toMatchObject({ state: 'denied', reason: 'stale' });
    expect(f.store.labelsOf(f.session.id), 'nothing is stored for a session that is gone').toEqual([]);
  });

  it('refuses when the session has no room for another label', async () => {
    const f = await rig();
    const id = await f.propose();
    f.store.upsert(f.session.id, Array.from({ length: 2 * REFS_PER_SESSION }, (_, n) => row({ refKey: `other/repo#${n + 1}`, relation: 'mentioned', addedBy: 'user' })));
    const decided = await f.broker.decide(id, { allow: 'once' });
    expect(decided, 'the request ends denied').toMatchObject({ state: 'denied', reason: 'failed' });
    expect(f.store.labelsOf(f.session.id).some((label) => label.refKey === KEY), 'the label is not stored').toBe(false);
  });

  it('rejects the detail of a forged input and does not throw while it is called', async () => {
    const handler = createLabelAccessHandler({ store: new MemorySessionRefsStore(), sessions: new FakeSessionService() });
    const request = (input: Record<string, unknown>) => ({ input, target: { kind: 'session', id: 's1', nodeId: 'n1' } }) as unknown as Parameters<typeof handler.detail>[0];
    for (const input of [{ ref: 'not a reference', relation: 'review' }, { ref: KEY, relation: 'created' }, { relation: 'review' }, { ref: 7, relation: 'review' }]) {
      let pending: Promise<unknown> | undefined;
      expect(() => { pending = handler.detail(request(input)); }, `the call returns a promise for ${JSON.stringify(input)}`).not.toThrow();
      await expect(pending, `the promise rejects for ${JSON.stringify(input)}`).rejects.toMatchObject({ reason: 'failed' });
      let performing: Promise<unknown> | undefined;
      expect(() => { performing = handler.perform(request(input), {} as never); }, `performing returns a promise for ${JSON.stringify(input)}`).not.toThrow();
      await expect(performing, `performing rejects for ${JSON.stringify(input)}`).rejects.toMatchObject({ reason: 'failed' });
    }
  });

  it('writes nothing when the user denies', async () => {
    const f = await rig();
    const id = await f.propose();
    await f.broker.decide(id, { deny: true });
    expect(f.store.labelsOf(f.session.id), 'a denial leaves no label').toEqual([]);
    expect(await f.resultOf(id), 'the agent reads the denial').toMatchObject({ state: 'denied', reason: 'user' });
  });

  it('is refused by the broker when the module that owns the sessions does not relate the target', async () => {
    const f = await rig({ related: false });
    const decided: AccessRequestRecord = await f.broker.decide(await f.propose(), { allow: 'once' });
    expect(decided, 'no relation, no label').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(f.store.labelsOf(f.session.id), 'nothing is stored').toEqual([]);
  });
});
