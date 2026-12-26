import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { createAccessHandlers } from './createAccessHandlers';
import { createFakeAccessAction } from './fakeAccessAction';
import { SqliteAccessBroker } from './SqliteAccessBroker';
import type { AccessAction, AccessTarget } from './types';

/**
 * What an access request, a grant and the end of a session reach: one session, one action, one target and, for a mount, one path.
 * Sessions s1 and s2 work in the same folder, so nothing but the session id keeps them apart.
 */

let db: Database;
let broker: SqliteAccessBroker;
let inbox: SqliteInboxService;
let folderId: string;
let nodeId: string;
const signal = new AbortController().signal;

beforeEach(() => {
  db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree);
  broker = new SqliteAccessBroker({ db, inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Build', isLive: () => true });
  for (const action of ['note.read', 'note.change', 'note.remove', 'mount.read', 'mount.write'] as const) broker.register(createFakeAccessAction(action).handler);
  folderId = tree.createFolder({ titleSource: 'user', title: 'P' }).id;
  nodeId = tree.createLeaf({ titleSource: 'user', title: 'Leaf', parentId: folderId, surfaceType: 'mount', surfaceId: 'm1' }).id;
});
afterEach(() => {
  broker.dispose();
  db.close();
});

const caller = (sessionId: string) => ({ kind: 'mcp', sessionId, folderId }) as const;
const note = (id = 'n1'): AccessTarget => ({ kind: 'note', id, nodeId });
const mount = (path: string, id = 'm1'): AccessTarget => ({ kind: 'mount', id, nodeId, path });
const raise = async (sessionId: string, action: AccessAction, target: AccessTarget): Promise<string> => ((await broker.request(caller(sessionId), action, target, {}, signal)) as { requestId: string }).requestId;

describe('a session grant', () => {
  it('for a path of a mount covers neither a path that starts with it nor one below it nor one above it', async () => {
    await broker.decide(await raise('s1', 'mount.read', mount('a/b')), { allow: 'session' });
    expect(broker.check('s1', 'mount.read', mount('a/b')), 'the path of the grant').toBe('allow');
    for (const path of ['a/bc', 'a/b/c', 'a', '', 'a/B', 'a/b/']) expect(broker.check('s1', 'mount.read', mount(path)), `the path ${JSON.stringify(path)}`).toBe('ask');
    expect(broker.check('s1', 'mount.read', mount('a/b', 'm2')), 'the same path of another mount').toBe('ask');
    expect(broker.check('s1', 'mount.write', mount('a/b')), 'a write').toBe('ask');
    expect(broker.check('s2', 'mount.read', mount('a/b')), 'another session').toBe('ask');
  });

  it('for the root of a mount covers no path below it', async () => {
    await broker.decide(await raise('s1', 'mount.read', mount('')), { allow: 'session' });
    expect(broker.check('s1', 'mount.read', mount('a')), 'a path of the mount').toBe('ask');
  });

  it('does not cover a target of another kind that has the same id', async () => {
    await broker.decide(await raise('s1', 'note.read', note('same')), { allow: 'session' });
    expect(broker.check('s1', 'mount.read', mount('', 'same')), 'a mount with the id of the note').toBe('ask');
  });
});

describe('the end of one session', () => {
  it('expires its own reads, ends its own grants, and leaves the requests and grants of another session', async () => {
    const mine = await raise('s1', 'note.read', note());
    const other = await raise('s2', 'note.read', note());
    for (const sessionId of ['s1', 's2']) await broker.decide(await raise(sessionId, 'note.read', note('n2')), { allow: 'session' });
    broker.sessionEnded('s1');
    expect([broker.get(mine)?.state, broker.get(other)?.state], 'the open reads').toEqual(['expired', 'pending']);
    expect(broker.grants().map((grant) => grant.sessionId), 'the grants').toEqual(['s2']);
  });

  it('marks only its own open changes and undelivered decisions as undeliverable when it is closed', async () => {
    const open = [await raise('s1', 'note.change', note()), await raise('s2', 'note.change', note())];
    const decided = [await raise('s1', 'note.read', note('n2')), await raise('s2', 'note.read', note('n2'))];
    for (const id of decided) await broker.decide(id, { allow: 'once' });
    const before = decided.map((id) => broker.get(id)?.delivery);
    broker.sessionClosed('s1');
    expect(open.map((id) => broker.get(id)?.delivery), 'the open changes').toEqual(['failed', 'none']);
    expect([before[1], broker.get(decided[1] ?? '')?.delivery], 'the decision for the other session').toEqual([before[1], before[1]]);
  });
});

describe('requests of two sessions for one target', () => {
  it('are two items and two records, and each answers its own session only', async () => {
    const [first, second] = [await raise('s1', 'note.change', note()), await raise('s2', 'note.change', note())];
    expect(second, 'two requests').not.toBe(first);
    expect(await raise('s1', 'note.change', note()), 'the session joins its own open request').toBe(first);
    expect(inbox.list({ kinds: ['approval'] }).map((item) => [item.id, item.sessionId, item.state]).sort(), 'both items are open').toEqual([[first, 's1', 'new'], [second, 's2', 'new']].sort());
    expect([broker.openRequestId('s1', 'note.change', 'n1'), broker.openRequestId('s2', 'note.change', 'n1'), broker.openRequestId('s3', 'note.change', 'n1')], 'the open request of each session').toEqual([first, second, undefined]);
    for (const [sessionId, id] of [['s1', second], ['s2', first]] as const) await expect(broker.result(caller(sessionId), id, 0, signal), 'the request of the other').rejects.toMatchObject({ code: 'not_found', message: `no access request ${id}` });
    await expect(broker.result(caller('s1'), 'nope', 0, signal), 'an unknown request reads the same').rejects.toMatchObject({ code: 'not_found', message: 'no access request nope' });
  });

  it('are two for two actions and for two targets of one session', async () => {
    const ids = [await raise('s1', 'note.read', note()), await raise('s1', 'note.change', note()), await raise('s1', 'note.read', note('n2')), await raise('s1', 'mount.read', mount('a')), await raise('s1', 'mount.read', mount('b'))];
    expect(new Set(ids).size, 'five requests').toBe(5);
    expect(inbox.list({ kinds: ['approval'], states: ['new'] }).length, 'five open items: none took the place of another').toBe(5);
  });
});

describe('the commands of access requests', () => {
  it('answer access_request_result to the asking session only, and to a caller without a session not at all', async () => {
    const handlers = createAccessHandlers({ broker, settings: () => ({ waitSeconds: 0, requestHours: 24 }) });
    const requestId = await raise('s1', 'note.read', note());
    await expect(handlers.requestResult({ requestId, waitSeconds: 0 }, { caller: caller('s2') }), 'another session').rejects.toMatchObject({ code: 'not_found' });
    await expect(handlers.requestResult({ requestId, waitSeconds: 0 }, { caller: { kind: 'ui' } }), 'the user').rejects.toMatchObject({ code: 'not_found' });
    expect(await handlers.requestResult({ requestId, waitSeconds: 0 }, { caller: caller('s1') }), 'the asking session').toEqual({ requestId, state: 'pending' });
  });

  it('list and revoke the grants of the named session only', async () => {
    const handlers = createAccessHandlers({ broker, settings: () => ({ waitSeconds: 0, requestHours: 24 }) });
    await broker.decide(await raise('s2', 'note.read', note()), { allow: 'session' });
    expect(handlers.grantRevoke({ sessionId: 's1', action: 'note.read', targetId: 'n1' }, { caller: { kind: 'ui' } }), 'a session that holds none').toEqual({ revoked: false });
    expect(handlers.grantsList({ sessionId: 's1' }, { caller: { kind: 'ui' } }), 'the list of that session').toEqual([]);
    expect(handlers.grantsList({}, { caller: { kind: 'ui' } }).map((grant) => grant.sessionId), 'the grant of the other session is there').toEqual(['s2']);
  });
});
