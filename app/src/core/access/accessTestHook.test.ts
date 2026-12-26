import { describe, expect, it } from 'vitest';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { createAccessTestHook } from './accessTestHook';
import { createFakeAccessAction } from './fakeAccessAction';
import { InMemoryAccessBroker } from './InMemoryAccessBroker';
import type { AccessActionHandler } from './types';

function setup() {
  const tree = new InMemoryTreeService();
  const inbox = new InMemoryInboxService(tree);
  const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
  const inner = new InMemoryAccessBroker({ inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'S', isLive: () => true });
  const { broker, hook } = createAccessTestHook(inner);
  const owner: AccessActionHandler = { action: 'note.read', offered: () => ['once'], detail: () => Promise.resolve({ targetTitle: 'Owner' }), perform: () => Promise.resolve('owner') };
  return { inbox, folder, leaf, inner, broker, hook, owner };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the access test hook', () => {
  it('lets a fake take an action over from its owner and gives it back', async () => {
    const { broker, hook, owner, folder, leaf, inbox } = setup();
    broker.register(owner);
    hook.fake('note.read', { detail: { targetTitle: 'Fake' } });
    const index = hook.raise({ sessionId: 's1', folderId: folder.id, action: 'note.read', target: { kind: 'note', id: 'n1', nodeId: leaf.id } });
    await tick();
    const id = inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    expect(await broker.detail(id), 'the fake answers the detail').toEqual({ targetTitle: 'Fake' });
    expect(hook.call(index), 'the call returned pending, since the wait is zero').toMatchObject({ done: true, value: { access: 'pending' } });
    await broker.decide(id, { allow: 'once' });
    await broker.result({ kind: 'mcp', sessionId: 's1', folderId: folder.id }, id, 0, new AbortController().signal);
    expect(hook.log('note.read')?.performed, 'the fake ran the read').toEqual([id]);
    hook.restore('note.read');
    expect(hook.log('note.read'), 'no fake after restore').toBeUndefined();
    expect(() => broker.register(owner), 'the owner holds the action again').toThrow();
  });

  it('answers openRequestId from the broker it wraps', async () => {
    const { broker, hook, folder, leaf, inbox } = setup();
    hook.fake('note.read');
    expect(broker.openRequestId('s1', 'note.read', 'n1'), 'nothing is open before the call').toBeUndefined();
    hook.raise({ sessionId: 's1', folderId: folder.id, action: 'note.read', target: { kind: 'note', id: 'n1', nodeId: leaf.id } });
    await tick();
    expect(broker.openRequestId('s1', 'note.read', 'n1'), 'the request of the call').toBe(inbox.list({ kinds: ['approval'] })[0]?.id);
  });

  it('passes the withdrawal of an action to the broker it wraps', async () => {
    const { broker, hook, folder, leaf, inner } = setup();
    hook.fake('note.read');
    hook.raise({ sessionId: 's1', folderId: folder.id, action: 'note.read', target: { kind: 'note', id: 'n1', nodeId: leaf.id } });
    await tick();
    const id = broker.openRequestId('s1', 'note.read', 'n1') ?? '';
    broker.withdrawAction('note.read');
    expect(inner.get(id)?.state, 'the wrapped broker ended the request').toBe('withdrawn');
    expect(hook.log('note.read')?.ended, 'the fake owner heard of it').toEqual([id]);
  });

  it('keeps an owner that registers while a fake holds the action until the fake is gone', () => {
    const { broker, hook, owner, inner } = setup();
    hook.fake('note.read');
    const off = broker.register(owner);
    expect(() => inner.register(createFakeAccessAction('note.read').handler), 'the fake holds the action').toThrow();
    hook.restore('note.read');
    off();
    expect(() => inner.register(createFakeAccessAction('note.read').handler), 'the owner left; the action is free').not.toThrow();
  });

  it('cancels a call at once and reports an error of the broker', async () => {
    const { hook, folder, leaf } = setup();
    hook.fake('note.change', { offered: ['once'], refuse: { reason: 'stale', message: 'moved' } });
    const cancelled = hook.raise({ sessionId: 's1', folderId: folder.id, action: 'note.change', target: { kind: 'note', id: 'n1', nodeId: leaf.id }, cancelled: true });
    const missing = hook.raise({ sessionId: 's1', folderId: folder.id, action: 'mount.read', target: { kind: 'mount', id: 'm1', nodeId: leaf.id } });
    await tick();
    expect(hook.call(cancelled), 'a cancelled call returns pending').toMatchObject({ done: true, value: { access: 'pending' } });
    expect(hook.call(missing).error, 'no owner of mount.read').toContain('no owner');
    expect(hook.call(99), 'an unknown call').toMatchObject({ done: false });
  });
});
