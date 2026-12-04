import { afterEach, describe, expect, it } from 'vitest';
import { ACCESS_TEST_HOOK_KEY } from '../../core/access/accessTestHook';
import { createFakeAccessAction } from '../../core/access/fakeAccessAction';
import type { AccessAction, AccessBroker, AccessTarget } from '../../core/access/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import type { ProfileService } from '../../core/profile/index';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore, type Database } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import type { ModuleHandle } from '../context';
import { init } from './access';

/**
 * The access module over its real broker on an in-memory database, with the session service of the tests: what the module adds
 * to the broker is the liveness of a session from the session's status, the end of grants at the exit and the close of a session,
 * the tree for the broker's own folder check, and the test hook of hidden runs.
 */

const handles: ModuleHandle<AccessBroker>[] = [];
const dbs: Database[] = [];
const hidden = process.env['AGIDE_HIDDEN'];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.dispose?.();
  for (const db of dbs.splice(0)) db.close();
  if (hidden === undefined) delete process.env['AGIDE_HIDDEN'];
  else process.env['AGIDE_HIDDEN'] = hidden;
});

function start(options: { readonly withTree?: boolean } = {}) {
  const db = openStore(':memory:');
  dbs.push(db);
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new FakeSessionService();
  const events: AppEvent[] = [];
  const bus = createAppEventBus();
  bus.onAny((event) => events.push(event));
  const profile = { settings: () => ({ access: { waitSeconds: 0 } }) } as unknown as ProfileService;
  const delivery = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
  const handle = init(
    { events: bus, commands: new CommandRegistry(), db, dataDir: '/nonexistent' },
    { inbox, sessions, profile, delivery, ...(options.withTree === true ? { tree } : {}) },
  );
  handles.push(handle);
  const folder = tree.createFolder({ title: 'P' });
  const leaf = tree.createLeaf({ title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
  const broker = handle.service;
  const fakes = new Map<AccessAction, ReturnType<typeof createFakeAccessAction>>();
  for (const action of ['note.read', 'note.change'] as const) {
    const fake = createFakeAccessAction(action);
    fakes.set(action, fake);
    broker.register(fake.handler);
  }
  const target = (id: string): AccessTarget => ({ kind: 'note', id, nodeId: leaf.id });
  const raise = async (sessionId: string, action: AccessAction, targetId = 'n1'): Promise<string> => {
    const value = (await broker.request({ kind: 'mcp', sessionId, folderId: folder.id }, action, target(targetId), {}, new AbortController().signal)) as { requestId: string };
    return value.requestId;
  };
  return { tree, inbox, sessions, broker, folder, leaf, target, raise, fakes, events };
}

describe('the access module', () => {
  it('takes no session grant and no quiet deny for a session whose process exited, as its session status says', async () => {
    const m = start();
    const running = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const exited = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    m.sessions.exit(exited.id);
    expect(m.sessions.get(exited.id)?.status, 'the session service keeps the session as exited').toBe('exited');

    const change = await m.raise(exited.id, 'note.change');
    await expect(m.broker.decide(change, { allow: 'session' }), 'an exited session takes no session grant').rejects.toMatchObject({ code: 'refused' });
    const read = await m.raise(exited.id, 'note.read');
    await m.broker.decide(read, { deny: true });
    expect(m.broker.check(exited.id, 'note.read', m.target('n1')), 'a denied read of an exited session leaves no quiet deny').toBe('ask');

    const live = await m.raise(running.id, 'note.change');
    await m.broker.decide(live, { allow: 'session' });
    expect(m.broker.check(running.id, 'note.change', m.target('n1')), 'an idle session takes the session grant').toBe('allow');
    const unknown = await m.raise('no-such-session', 'note.change');
    await expect(m.broker.decide(unknown, { allow: 'session' }), 'a session the service does not know takes no session grant').rejects.toMatchObject({ code: 'refused' });
  });

  it('ends the grants and expires the pending reads of a session that is closed, and tells the bus', async () => {
    const m = start();
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const granted = await m.raise(session.id, 'note.read');
    await m.broker.decide(granted, { allow: 'session' });
    expect(m.broker.check(session.id, 'note.read', m.target('n1')), 'the session holds the grant').toBe('allow');
    const pending = await m.raise(session.id, 'note.read', 'n2');
    const change = await m.raise(session.id, 'note.change', 'n2');
    m.events.length = 0;

    await m.sessions.close(session.id);
    expect(m.broker.check(session.id, 'note.read', m.target('n1')), 'the close ends the grant').toBe('ask');
    expect(m.broker.get(pending)?.state, 'the pending read expires').toBe('expired');
    expect(m.broker.get(change)?.state, 'the pending change stays open for the user').toBe('pending');
    expect(m.events, 'the bus hears that the grants of the session changed').toContainEqual({ type: 'access.grants_changed', sessionId: session.id });
    expect(m.broker.get(change)?.delivery, 'the open change of the closed session is marked as one whose decision reaches no session').toBe('failed');
    const decided = await m.broker.decide(change, { allow: 'once' });
    expect(decided.state, 'the user can still allow the change').toBe('allowed');
    expect(m.fakes.get('note.change')?.log.performed.length, 'the change ran').toBe(1);
    expect(decided.delivery, 'no notice was queued for the closed session').toBe('failed');
  });

  it('checks the folder of the request before the action runs when the tree is passed', async () => {
    const m = start({ withTree: true });
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const other = m.tree.createFolder({ title: 'Other' });
    const id = await m.raise(session.id, 'note.change');
    m.tree.move(m.leaf.id, { parentId: other.id });
    const decided = await m.broker.decide(id, { allow: 'once' });
    expect(decided, 'a target moved out of the folder ends the request denied').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(m.fakes.get('note.change')?.log.performed, 'the owner is not asked to run it').toEqual([]);
  });

  it('installs the test hook in hidden runs only', () => {
    delete process.env['AGIDE_HIDDEN'];
    start();
    expect((globalThis as Record<string, unknown>)[ACCESS_TEST_HOOK_KEY], 'no hook outside a hidden run').toBeUndefined();
    for (const handle of handles.splice(0)) handle.dispose?.();

    process.env['AGIDE_HIDDEN'] = '1';
    start();
    expect((globalThis as Record<string, unknown>)[ACCESS_TEST_HOOK_KEY], 'a hidden run gets the hook').toBeDefined();
    for (const handle of handles.splice(0)) handle.dispose?.();
    expect((globalThis as Record<string, unknown>)[ACCESS_TEST_HOOK_KEY], 'the hook goes with the module').toBeUndefined();
  });
});
