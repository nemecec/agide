import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { SessionNoticePlanner } from '../inbox/delivery/SessionNoticePlanner';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { migrate, openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { describeAccessBrokerContract } from './accessBrokerContract';
import { ACCESS_MODULE, accessMigrations } from './accessMigrations';
import { SqliteAccessBroker } from './SqliteAccessBroker';
import { accessContextLine, accessExpiredContextLine, accessNoticeLine, accessWithdrawnContextLine, AccessError, AccessRefusal, type AccessAction, type AccessActionHandler, type AccessRelation, type AccessRequestRecord, type AccessTarget } from './types';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A database file in a temporary directory, closed and removed after the test. */
function databaseFile(): { readonly path: string; open(): Database } {
  const dir = mkdtempSync(join(tmpdir(), 'access-broker-'));
  const opened: Database[] = [];
  cleanups.push(() => {
    for (const db of opened) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'app.db');
  return {
    path,
    open: () => {
      const db = openStore(path);
      opened.push(db);
      return db;
    },
  };
}

interface World {
  readonly db: Database;
  readonly tree: SqliteTreeService;
  readonly inbox: SqliteInboxService;
  readonly sessions: ScriptedDeliverySessions;
  readonly delivery: InMemoryNoticeDelivery;
  readonly settings: { waitSeconds: number; requestHours: number };
  readonly ended: Set<string>;
  readonly broker: SqliteAccessBroker;
  setFolderResolver(resolve: (sessionId: string) => string | undefined): void;
}

function world(db: Database, options: { readonly ended?: Set<string>; readonly settings?: { waitSeconds: number; requestHours: number }; readonly related?: AccessRelation } = {}): World {
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new ScriptedDeliverySessions();
  const delivery = new InMemoryNoticeDelivery(sessions);
  const settings = options.settings ?? { waitSeconds: 115, requestHours: 24 };
  const ended = options.ended ?? new Set<string>();
  const folderOptions = { folderOf: undefined as ((sessionId: string) => string | undefined) | undefined };
  const broker = new SqliteAccessBroker({
    get folderOf() { return folderOptions.folderOf; },
    db,
    inbox,
    delivery,
    settings: () => settings,
    sessionTitle: (sessionId) => `Build ${sessionId}`,
    isLive: (sessionId) => !ended.has(sessionId),
    inScope: (target, folderId) => tree.get(target.nodeId) !== undefined && tree.isWithin(target.nodeId, folderId),
    ...(options.related === undefined ? {} : { related: options.related }),
  });
  cleanups.push(() => broker.dispose());
  return { db, tree, inbox, sessions, delivery, settings, ended, broker, setFolderResolver: (resolve) => { folderOptions.folderOf = resolve; } };
}

it('supersedes orphan approval cards at startup', () => {
  const db = databaseFile().open();
  const w = world(db);
  const folder = w.tree.createFolder({ title: 'P', titleSource: 'user' });
  const { item } = w.inbox.post({ folderId: folder.id, kind: 'approval', urgency: 'high', source: 'app', origin: 'access:request', message: 'orphan', textAuthor: 'app' });
  w.broker.dispose();
  const restarted = world(db);
  expect(restarted.inbox.get(item.id), 'the orphan approval is closed at startup').toMatchObject({ state: 'done', resolution: 'superseded' });
});

describeAccessBrokerContract('SqliteAccessBroker', (related) => {
  const w = world(databaseFile().open(), { ...(related === undefined ? {} : { related }) });
  const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
  const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
  return {
    broker: w.broker,
    setFolderResolver: w.setFolderResolver,
    inbox: w.inbox,
    delivery: w.delivery,
    sessions: w.sessions,
    folderId: folder.id,
    nodeId: leaf.id,
    settings: w.settings,
    endSession: (sessionId) => {
      w.ended.add(sessionId);
      w.broker.sessionEnded(sessionId);
    },
    startSession: (sessionId) => void w.ended.delete(sessionId),
    loseProcess: (sessionId) => void w.ended.add(sessionId),
  };
});

/** A fake owner of an action that records what the broker asks of it. */
function owner(action: AccessAction): { handler: AccessActionHandler; performed: AccessRequestRecord[]; ended: AccessRequestRecord[]; hold?: Promise<void>; failWith?: Error } {
  const state: { handler: AccessActionHandler; performed: AccessRequestRecord[]; ended: AccessRequestRecord[]; hold?: Promise<void>; failWith?: Error } = {
    performed: [],
    ended: [],
    handler: undefined as unknown as AccessActionHandler,
  };
  state.handler = {
    action,
    offered: () => ['once', 'session', 'always'],
    detail: () => Promise.resolve({ targetTitle: 'Plan' }),
    perform: async (request) => {
      state.performed.push(request);
      await state.hold;
      if (state.failWith) throw state.failWith;
      return { done: request.requestId };
    },
    ended: (request) => void state.ended.push(request),
  };
  return state;
}

const mcp = (sessionId: string, folderId: string) => ({ kind: 'mcp' as const, sessionId, folderId });
const never = (): AbortSignal => new AbortController().signal;
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('SqliteAccessBroker over a database file', () => {
  it.each(['allow', 'deny', 'read', 'notice', 'failed', 'old', 'interrupted', 'returned'])('recovers the %s decision state after restart', async (decision) => {
    const file = databaseFile();
    const first = world(file.open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = first.tree.createFolder({ title: 'P', titleSource: 'user' });
    const leaf = first.tree.createLeaf({ title: 'Note', titleSource: 'user', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    first.broker.register(owner('note.change').handler);
    const { requestId } = await first.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never()) as { requestId: string };
    await first.broker.decide(requestId, decision === 'deny' ? { deny: true } : { allow: 'once' });
    first.broker.dispose();
    first.db.close();
    const stored = file.open();
    if (['read', 'notice', 'failed'].includes(decision)) stored.prepare('UPDATE access_requests SET delivery = ? WHERE item_id = ?').run(decision, requestId);
    if (decision === 'old') stored.prepare("UPDATE access_requests SET decided_at = '2000-01-01T00:00:00.000Z' WHERE item_id = ?").run(requestId);
    if (decision === 'interrupted') stored.prepare("UPDATE access_requests SET delivery = 'in_call', call_state = 'waiting' WHERE item_id = ?").run(requestId);
    if (decision === 'returned') stored.prepare("UPDATE access_requests SET delivery = 'in_call', call_state = 'returned' WHERE item_id = ?").run(requestId);
    stored.close();
    const second = world(file.open());
    expect(second.delivery.takeContext('s1').map((notice) => notice.recordId), 'the decisions that the session has not heard of').toEqual(['allow', 'deny', 'old', 'interrupted'].includes(decision) ? [requestId] : []);
  });

  it('rolls back an approval card and events if its request insert fails', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ title: 'P', titleSource: 'user' });
    const leaf = w.tree.createLeaf({ title: 'Note', titleSource: 'user', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    w.broker.register(owner('note.change').handler);
    const events: unknown[] = [];
    w.inbox.subscribe((event) => events.push(event));
    w.db.exec("CREATE TRIGGER reject_access BEFORE INSERT ON access_requests BEGIN SELECT RAISE(FAIL, 'disk full'); END");
    await expect(w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never()), 'the request reports its failed insert').rejects.toThrow('disk full');
    expect(w.inbox.list(), 'the failed request leaves no approval card').toEqual([]);
    expect(events, 'the rolled-back card emits no event').toEqual([]);
  });

  it('keeps open requests over a restart: a change stays open and can be taken, a read of a session without a process expires, no call counts as waiting', async () => {
    const file = databaseFile();
    const first = world(file.open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    first.broker.register(owner('note.change').handler);
    first.broker.register(owner('note.read').handler);
    const change = (await first.broker.request(mcp('s1', folder.id), 'note.change', target, { text: 'more' }, never())) as { requestId: string };
    const read = (await first.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never())) as { requestId: string };
    first.broker.dispose();
    first.db.close();

    const second = world(file.open(), { ended: new Set(['s1']) });
    expect(second.broker.get(change.requestId)?.state, 'the change is still open after the restart').toBe('pending');
    expect(second.broker.get(change.requestId)?.input, 'its tool input was kept').toEqual({ text: 'more' });
    expect(second.broker.get(read.requestId)?.state, 'the read of a session without a process expired at start').toBe('expired');
    expect(second.inbox.get(read.requestId)?.resolution, 'its item is superseded').toBe('superseded');
    const changeOwner = owner('note.change');
    second.broker.register(changeOwner.handler);
    const readOwner = owner('note.read');
    second.broker.register(readOwner.handler);
    expect(readOwner.ended.map((record) => record.requestId), 'the owner of the read hears of the end when it registers').toEqual([read.requestId]);
    const decided = await second.broker.decide(change.requestId, { allow: 'once' });
    expect(decided.performed, 'the change ran at the decision after the restart').toBe(true);
    expect(changeOwner.performed.length, 'once').toBe(1);
    expect(second.sessions.typed, 'nothing is typed into a session without a known state').toEqual([]);
    expect(second.delivery.takeContext('s1').map((notice) => notice.recordId), 'the decision waits for the session as a notice of its id').toEqual([change.requestId]);
  });

  it('turns a waiting call into a closed one at start and expires a request whose time passed while the app was not running', async () => {
    const file = databaseFile();
    let clock = new Date('2026-12-01T10:00:00.000Z');
    const db = file.open();
    const tree = new SqliteTreeService(db);
    const inbox = new SqliteInboxService(db, tree);
    const delivery = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
    const make = (): SqliteAccessBroker => new SqliteAccessBroker({ db, inbox, delivery, settings: () => ({ waitSeconds: 115, requestHours: 1 }), sessionTitle: () => 'S', isLive: () => true, now: () => clock });
    const broker = make();
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    broker.register(owner('note.change').handler);
    const controller = new AbortController();
    const call = broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, controller.signal);
    const [item] = inbox.list({ kinds: ['approval'] });
    const id = item?.id ?? '';
    broker.dispose();
    controller.abort();
    await call;
    db.prepare("UPDATE access_requests SET call_state = 'waiting' WHERE item_id = ?").run(id);

    const again = make();
    cleanups.push(() => again.dispose());
    expect(again.get(id)?.callState, 'no call survives a restart').toBe('closed');
    expect(again.get(id)?.state, 'still open within its hour').toBe('pending');
    clock = new Date('2026-12-01T11:00:01.000Z');
    const later = make();
    cleanups.push(() => later.dispose());
    expect(later.get(id)?.state, 'a request past its time expires at start').toBe('expired');
    expect(inbox.get(id)?.resolution, 'its item expired').toBe('expired');
    expect(delivery.takeContext('s1'), 'the session is told with its next prompt').toEqual([{ recordId: id, contextLine: accessExpiredContextLine(id) }]);
  });

  describe('a notice that no session took before the app ended', () => {
    /** Starts of the app over one database: each has a planner of its own, as the app has. */
    const app = () => {
      const file = databaseFile();
      let clock = new Date('2026-12-01T10:00:00.000Z');
      const start = () => {
        const db = file.open();
        const tree = new SqliteTreeService(db);
        const inbox = new SqliteInboxService(db, tree);
        const sessions = new ScriptedDeliverySessions();
        const delivery = new SessionNoticePlanner(sessions);
        let exited = false;
        const broker = new SqliteAccessBroker({ db, inbox, delivery, settings: () => ({ waitSeconds: 0, requestHours: 1 }), sessionTitle: () => 'S', isLive: () => !exited, now: () => clock });
        const change = owner('note.change');
        broker.register(change.handler);
        broker.register(owner('note.read').handler);
        cleanups.push(() => broker.dispose());
        const quit = (): void => {
          broker.dispose();
          db.close();
        };
        const exit = (): void => {
          exited = true;
          broker.sessionEnded('s1');
        };
        return { tree, inbox, sessions, delivery, broker, change, quit, exit };
      };
      const first = start();
      const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
      const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
      const ask = async (action: AccessAction): Promise<string> =>
        ((await first.broker.request(mcp('s1', folder.id), action, { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never())) as { requestId: string }).requestId;
      const read = (id: string, on: ReturnType<typeof start>) => on.broker.result(mcp('s1', folder.id), id, 0, never());
      return { first, start, ask, read, passTime: () => void (clock = new Date('2026-12-01T11:00:00.000Z')) };
    };

    it.each<{ name: string; action: AccessAction; line(id: string): string; end(id: string, a: ReturnType<typeof app>): unknown }>([
      { name: 'an allow', action: 'note.change', line: accessContextLine, end: (id, a) => a.first.broker.decide(id, { allow: 'once' }) },
      { name: 'a deny', action: 'note.change', line: accessContextLine, end: (id, a) => a.first.broker.decide(id, { deny: true }) },
      { name: 'an expiry', action: 'note.change', line: accessExpiredContextLine, end: (_id, a) => (a.passTime(), a.first.broker.openRequestId('s1', 'note.change', 'n1')) },
      { name: 'a withdrawal', action: 'note.change', line: accessWithdrawnContextLine, end: (_id, a) => a.first.broker.withdrawTarget('n1') },
      {
        name: 'an access taken back after the session heard of the allow',
        action: 'note.read',
        line: accessContextLine,
        end: async (id, a) => {
          await a.first.broker.decide(id, { allow: 'once' });
          expect(a.first.delivery.takeContext('s1'), 'the session heard of the allow').toHaveLength(1);
          a.first.broker.invalidateReads('n1');
        },
      },
    ])('gives the session $name with its next prompt, once', async ({ action, line, end }) => {
      const a = app();
      const id = await a.ask(action);
      await end(id, a);
      expect(a.first.broker.get(id)?.delivery, 'no session took it').toBe('none');
      a.first.quit();
      const second = a.start();
      expect(second.delivery.takeContext('s1')).toEqual([{ recordId: id, contextLine: line(id) }]);
      expect(second.broker.get(id)?.delivery).toBe('context');
      second.quit();
      expect(a.start().delivery.takeContext('s1'), 'the next start brings nothing').toEqual([]);
    });

    it('types the line once the session runs again and is idle, and the agent reads the decision', async () => {
      const a = app();
      const id = await a.ask('note.read');
      await a.first.broker.decide(id, { allow: 'once' });
      a.first.quit();
      const second = a.start();
      expect(second.sessions.typed, 'the session has no process at the start').toEqual([]);
      second.sessions.set('s1', 'idle');
      second.delivery.flush('s1');
      expect(second.sessions.typed).toEqual([{ sessionId: 's1', line: accessNoticeLine(id) }]);
      expect(second.broker.get(id)?.delivery).toBe('notice');
      expect(await a.read(id, second), 'the allow holds after the restart').toMatchObject({ state: 'allowed', result: { done: id } });
    });

    it.each<{ name: string; action: AccessAction; delivery: string; end(id: string, a: ReturnType<typeof app>): unknown }>([
      { name: 'read the decision itself', action: 'note.change', delivery: 'read', end: async (id, a) => (await a.first.broker.decide(id, { allow: 'once' }), a.read(id, a.first)) },
      { name: 'ended the request by its own exit', action: 'note.read', delivery: 'none', end: (_id, a) => a.first.exit() },
      { name: 'was closed after the decision', action: 'note.change', delivery: 'failed', end: async (id, a) => (await a.first.broker.decide(id, { deny: true }), a.first.broker.sessionClosed('s1')) },
      { name: 'was closed after the withdrawal', action: 'note.change', delivery: 'failed', end: (_id, a) => (a.first.broker.withdrawTarget('n1'), a.first.broker.sessionClosed('s1')) },
      { name: 'was closed before the withdrawal', action: 'note.change', delivery: 'failed', end: (_id, a) => (a.first.broker.sessionClosed('s1'), a.first.broker.withdrawTarget('n1')) },
    ])('tells nothing to a session that $name', async ({ action, delivery, end }) => {
      const a = app();
      const id = await a.ask(action);
      await end(id, a);
      expect(a.first.broker.get(id)?.delivery).toBe(delivery);
      a.first.quit();
      expect(a.start().delivery.queuedFor('s1')).toEqual([]);
    });

    it('keeps the mark of an action that the end of the app cut off, so the card can say that the outcome is unknown', async () => {
      const a = app();
      const id = await a.ask('note.change');
      a.first.change.hold = new Promise<void>(() => undefined);
      void a.first.broker.decide(id, { allow: 'once' });
      await flush();
      expect(a.first.change.performed, 'the action started').toHaveLength(1);
      a.first.quit();
      const second = a.start();
      expect(second.broker.get(id)).toMatchObject({ state: 'pending', performed: true });
      expect(second.delivery.queuedFor('s1'), 'the session hears nothing before the user answers').toEqual([]);
      second.change.failWith = new AccessError('refused', 'the target changed');
      await expect(second.broker.decide(id, { allow: 'once' })).rejects.toBe(second.change.failWith);
      expect(second.broker.get(id), 'a second run that is refused tells nothing about the first one').toMatchObject({ state: 'pending', performed: true });
      expect(await second.broker.decide(id, { deny: true })).toMatchObject({ state: 'denied', reason: 'user' });
    });
  });

  it('expires a request on its next use when its time passed while no timer ran', async () => {
    const file = databaseFile();
    let clock = new Date('2026-12-01T10:00:00.000Z');
    const db = file.open();
    const tree = new SqliteTreeService(db);
    const inbox = new SqliteInboxService(db, tree);
    const folderOptions = { folderOf: undefined as ((sessionId: string) => string | undefined) | undefined };
  const broker = new SqliteAccessBroker({
    get folderOf() { return folderOptions.folderOf; }, db, inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 1 }), sessionTitle: () => 'S', isLive: () => true, now: () => clock });
    cleanups.push(() => broker.dispose());
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const change = owner('note.change');
    broker.register(change.handler);
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    const first = (await broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    clock = new Date('2026-12-01T11:00:00.000Z');
    await expect(broker.decide(first.requestId, { allow: 'once' }), 'a decision after the time is refused as decided').rejects.toMatchObject({ code: 'invalid_state' });
    expect(change.performed, 'nothing ran').toEqual([]);
    const second = (await broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    expect(second.requestId, 'a new call does not join the expired request').not.toBe(first.requestId);
  });

  it('names the open request of a pair after a restart, and none once its time passed while no timer ran', async () => {
    const file = databaseFile();
    let clock = new Date('2026-12-01T10:00:00.000Z');
    const db = file.open();
    const tree = new SqliteTreeService(db);
    const inbox = new SqliteInboxService(db, tree);
    const delivery = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
    const make = (): SqliteAccessBroker =>
      new SqliteAccessBroker({ db, inbox, delivery, settings: () => ({ waitSeconds: 0, requestHours: 1 }), sessionTitle: () => 'S', isLive: () => true, related: () => true, now: () => clock });
    const first = make();
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 'task-1' });
    first.register(owner('message.reach').handler);
    const asked = (await first.request(mcp('s1', folder.id), 'message.reach', { kind: 'session', id: 'task-1', nodeId: leaf.id }, { messageId: 'm', subject: 's', body: 'b' }, never())) as { requestId: string };
    first.dispose();

    const second = make();
    cleanups.push(() => second.dispose());
    expect(second.openRequestId('s1', 'message.reach', 'task-1'), 'the request of the earlier run is open').toBe(asked.requestId);
    clock = new Date('2026-12-01T11:00:00.000Z');
    expect(second.openRequestId('s1', 'message.reach', 'task-1'), 'is not open after the expiry').toBeUndefined();
    expect(second.get(asked.requestId)?.state, 'and it ended expired').toBe('expired');
  });

  it('checks the folder of the request again before the action runs and ends it denied with reason scope', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const other = w.tree.createFolder({ titleSource: 'user', title: 'Other' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const change = owner('note.change');
    w.broker.register(change.handler);
    const call = w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never());
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    w.tree.move(leaf.id, { parentId: other.id });
    const decided = await w.broker.decide(id, { allow: 'session' });
    expect(decided.state, 'the request is denied').toBe('denied');
    expect(decided.reason, 'because the target left the folder').toBe('scope');
    expect(change.performed, 'the owner was not asked to run the action').toEqual([]);
    expect(await call, 'the call hears the refusal').toMatchObject({ access: 'denied', reason: 'scope' });
    expect(w.broker.grants(), 'no grant came of it').toEqual([]);
  });

  it('keeps a pending change of a closed session open for the user and queues no notice of a later decision, since no session reads it', async () => {
    const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const change = owner('note.change');
    w.broker.register(change.handler);
    w.broker.register(owner('note.read').handler);
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    const pendingChange = (await w.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    const pendingRead = (await w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never())) as { requestId: string };
    w.ended.add('s1');
    w.broker.sessionClosed('s1');
    expect(w.broker.get(pendingRead.requestId)?.state, 'the read of the closed session expired').toBe('expired');
    expect(w.broker.get(pendingChange.requestId)?.state, 'the change stays open for the user').toBe('pending');
    expect(w.broker.get(pendingChange.requestId)?.delivery, 'the record says that no decision reaches the session').toBe('failed');
    const enqueue = vi.spyOn(w.delivery, 'enqueue');
    const decided = await w.broker.decide(pendingChange.requestId, { allow: 'once' });
    expect(decided.state, 'the user can still allow the change').toBe('allowed');
    expect(change.performed.map((record) => record.requestId), 'the change ran at the decision').toEqual([pendingChange.requestId]);
    expect(enqueue, 'no notice is queued for the closed session').not.toHaveBeenCalled();
    expect(w.delivery.takeContext('s1'), 'no notice waits for the closed session').toEqual([]);
    expect(w.broker.get(pendingChange.requestId)?.delivery, 'the delivery stays failed').toBe('failed');
  });

  it('cancels the queued notice of a request whose time ran out when the session is closed before it read it', async () => {
    vi.useFakeTimers();
    try {
      const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 1 } });
      const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
      const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
      w.broker.register(owner('note.change').handler);
      const asked = (await w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never())) as { requestId: string };
      vi.advanceTimersByTime(3_600_000);
      expect(w.broker.get(asked.requestId), 'its notice waits for the session').toMatchObject({ state: 'expired', delivery: 'none' });
      w.broker.sessionClosed('s1');
      expect(w.delivery.takeContext('s1'), 'no notice waits for the closed session').toEqual([]);
      expect(w.broker.get(asked.requestId)?.delivery, 'recorded').toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('queues no notice when the time of a request runs out after its session was closed', async () => {
    vi.useFakeTimers();
    try {
      const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 1 } });
      const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
      const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
      w.broker.register(owner('note.change').handler);
      const asked = (await w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never())) as { requestId: string };
      w.broker.sessionClosed('s1');
      vi.advanceTimersByTime(3_600_000);
      expect(w.broker.get(asked.requestId), 'it ends, and no agent hears of it').toMatchObject({ state: 'expired', delivery: 'failed' });
      expect(w.delivery.takeContext('s1'), 'no notice waits for the closed session').toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the queued notice of a decision when the session is closed before it read it', async () => {
    const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    w.broker.register(owner('note.change').handler);
    const pending = (await w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never())) as { requestId: string };
    w.ended.add('s1');
    w.broker.sessionEnded('s1');
    const enqueue = vi.spyOn(w.delivery, 'enqueue');
    const cancel = vi.spyOn(w.delivery, 'cancel');
    await w.broker.decide(pending.requestId, { deny: true });
    expect(w.broker.get(pending.requestId)?.state, 'the user denied the change of the exited session').toBe('denied');
    expect(enqueue.mock.calls.map(([notice]) => notice.recordId), 'the decision waits as a notice for a resume').toEqual([pending.requestId]);
    w.broker.sessionClosed('s1');
    expect(cancel, 'the close cancels the queued notice').toHaveBeenCalledWith(pending.requestId);
    expect(w.delivery.takeContext('s1'), 'the notice of the decision is gone with the session').toEqual([]);
    expect(w.broker.get(pending.requestId)?.delivery, 'its delivery failed').toBe('failed');
  });

  it('adds no session grant when the process of the session ends while the allowed action runs', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const change = owner('note.change');
    let release: () => void = () => undefined;
    change.hold = new Promise<void>((resolve) => (release = resolve));
    w.broker.register(change.handler);
    void w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never());
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    const deciding = w.broker.decide(id, { allow: 'session' });
    await flush();
    w.ended.add('s1');
    w.broker.sessionEnded('s1');
    release();
    const decided = await deciding;
    expect(decided.state, 'the change was allowed and ran').toBe('allowed');
    expect(w.broker.check('s1', 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }), 'a session without a process holds no grant').toBe('ask');
    expect(w.broker.grants(), 'no grant is listed').toEqual([]);
  });

  it('takes no decision for a request that ended while its action ran', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const change = owner('note.change');
    let release: () => void = () => undefined;
    change.hold = new Promise<void>((resolve) => (release = resolve));
    w.broker.register(change.handler);
    void w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never());
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    const deciding = w.broker.decide(id, { allow: 'session' });
    await flush();
    w.broker.withdrawTarget('n1');
    release();
    const decided = await deciding;
    expect(decided.state, 'the removal of the target ended the request first').toBe('withdrawn');
    expect(w.broker.grants(), 'no session grant follows').toEqual([]);
    expect(w.inbox.get(id)?.resolution, 'the item stays superseded').toBe('superseded');
  });

  it('keeps a long refusal message within the limit of the table', async () => {
    const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const change = owner('note.change');
    change.failWith = new AccessRefusal('stale', 'x'.repeat(900));
    w.broker.register(change.handler);
    const call = (await w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never())) as { requestId: string };
    const decided = await w.broker.decide(call.requestId, { allow: 'once' });
    expect(decided.reason, 'the refusal is recorded').toBe('stale');
    expect(decided.message?.length, 'the message is cut to the limit').toBe(500);
  });

  it('replaces an open item of the same key that belongs to no pending request', async () => {
    const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    w.broker.register(owner('note.change').handler);
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    const first = (await w.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    w.db.prepare("UPDATE access_requests SET state = 'denied', reason = 'user', decided_at = '2026-12-01T00:00:00.000Z' WHERE item_id = ?").run(first.requestId);
    const second = (await w.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    expect(second.requestId, 'a new item for the new request').not.toBe(first.requestId);
    expect(w.inbox.get(first.requestId)?.resolution, 'the stray item is superseded').toBe('superseded');
    expect(w.broker.get(second.requestId)?.state, 'the new request is pending').toBe('pending');
  });

  it('lets an unregistered owner register again and refuses a request while no owner is registered', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const first = owner('note.read');
    const off = w.broker.register(first.handler);
    const later = owner('note.read');
    off();
    off();
    w.broker.register(later.handler);
    await expect(w.broker.request(mcp('s1', folder.id), 'mount.read', { kind: 'mount', id: 'm', nodeId: leaf.id }, {}, never()), 'no owner of mount.read').rejects.toMatchObject({ code: 'invalid' });
  });

  it('tells subscribers when a new call joins an open request whose call returned, also after a restart', async () => {
    const file = databaseFile();
    const first = world(file.open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    first.broker.register(owner('note.change').handler);
    const { requestId } = (await first.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    expect(first.broker.get(requestId)?.callState, 'the first call returned at the end of its wait').toBe('returned');

    first.settings.waitSeconds = 115;
    const seen: string[] = [];
    first.broker.subscribe((record) => seen.push(`${record.requestId}/${record.callState}`));
    const controller = new AbortController();
    const joined = first.broker.request(mcp('s1', folder.id), 'note.change', target, {}, controller.signal);
    expect(first.broker.get(requestId)?.callState, 'the joined call waits').toBe('waiting');
    expect(seen, 'subscribers hear that a call waits on the request again').toEqual([`${requestId}/waiting`]);
    controller.abort();
    await joined;
    first.broker.dispose();
    first.db.close();

    const second = world(file.open());
    second.broker.register(owner('note.change').handler);
    const after: string[] = [];
    second.broker.subscribe((record) => after.push(`${record.requestId}/${record.callState}`));
    const again = new AbortController();
    const rejoined = second.broker.request(mcp('s1', folder.id), 'note.change', target, {}, again.signal);
    expect(after, 'after a restart a joining call is announced as well').toEqual([`${requestId}/waiting`]);
    again.abort();
    expect(await rejoined, 'the joined call returns pending on its abort').toMatchObject({ access: 'pending', requestId });
  });

  it('lets an allow that runs win over a dismissal of the item, and the item shows the allow', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    const read = owner('note.read');
    let release: () => void = () => undefined;
    read.hold = new Promise<void>((resolve) => (release = resolve));
    w.broker.register(read.handler);
    const call = w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never());
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    const deciding = w.broker.decide(id, { allow: 'once' });
    await flush();
    w.inbox.resolve(id, 'dismissed');
    release();
    const decided = await deciding;
    expect(decided.state, 'the allow that was running wins').toBe('allowed');
    expect(await call, 'the call gets the result of the read').toEqual({ done: id });
    expect(w.inbox.get(id)?.resolution, 'the item shows the allow, not the dismissal').toBe('approved');
    expect(w.broker.check('s1', 'note.read', target), 'the dismissal left no quiet deny').toBe('ask');
  });

  it('applies a dismissal made while a decision ran when the decision is refused because the target moved', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    const read = owner('note.read');
    w.broker.register({ ...read.handler, detail: () => Promise.resolve({ targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 2 } }) });
    const call = w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never());
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    const deciding = w.broker.decide(id, { allow: 'once' }, { revision: 1 });
    w.inbox.resolve(id, 'dismissed');
    await expect(deciding, 'the decision is refused: the card showed an older revision').rejects.toMatchObject({ code: 'refused' });
    expect(w.broker.get(id), 'the dismissal then denies the request as the user').toMatchObject({ state: 'denied', reason: 'user' });
    expect(await call, 'the waiting call hears the denial').toMatchObject({ access: 'denied', reason: 'user' });
    expect(read.performed, 'nothing ran').toEqual([]);
    expect(w.broker.check('s1', 'note.read', target), 'a dismissed read is a quiet deny').toBe('quiet_deny');
  });

  it('ends a pending request whose item is resolved another way, so a new call raises a new request with an open item', async () => {
    const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    const read = owner('note.read');
    w.broker.register(read.handler);
    const first = (await w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never())) as { requestId: string };
    w.inbox.resolve(first.requestId, 'approved');
    expect(w.broker.get(first.requestId)?.state, 'a resolution the broker did not make never allows: the request is withdrawn').toBe('withdrawn');
    expect(read.performed, 'nothing ran').toEqual([]);
    expect(read.ended.map((record) => record.requestId), 'the owner hears of the end').toEqual([first.requestId]);
    expect(w.broker.check('s1', 'note.read', target), 'no quiet deny follows').toBe('ask');
    const second = (await w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never())) as { requestId: string };
    expect(second.requestId, 'the new call does not join the ended request').not.toBe(first.requestId);
    expect(w.inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] }).map((item) => item.id), 'the new request has an open item').toEqual([second.requestId]);
  });

  it('tells a waiting call when the item of its request is resolved another way', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    w.broker.register(owner('note.change').handler);
    const call = w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never());
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    w.inbox.resolve(id, 'acted');
    expect(await call, 'the call is told that no decision was made').toMatchObject({ access: 'denied', requestId: id, reason: 'failed' });
  });

  it('keeps a pending request and its waiting call when its item is marked seen, snoozed or woken', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    w.broker.register(owner('note.read').handler);
    let settled = false;
    const call = w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never()).finally(() => (settled = true));
    await flush();
    const id = w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    w.inbox.markSeen(id);
    w.inbox.snooze(id, new Date(Date.now() - 1000).toISOString());
    w.inbox.wakeDue();
    await flush();
    expect(w.broker.get(id), 'the request stays pending and its call waits').toMatchObject({ state: 'pending', callState: 'waiting' });
    expect(settled, 'the call has not returned').toBe(false);
    expect(w.broker.check('s1', 'note.read', target), 'no quiet deny follows an ordinary update of the item').toBe('ask');
    await w.broker.decide(id, { allow: 'once' });
    expect(await call, 'the call still takes the decision of the user').toEqual({ done: id });
  });

  it('announces a new request once, with its call waiting', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    w.broker.register(owner('note.change').handler);
    const seen: string[] = [];
    w.broker.subscribe((record) => seen.push(`${record.state}/${record.callState}`));
    const controller = new AbortController();
    const call = w.broker.request(mcp('s1', folder.id), 'note.change', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, controller.signal);
    await flush();
    expect(seen, 'subscribers hear of the new request once').toEqual(['pending/waiting']);
    controller.abort();
    await call;
  });

  it('forgets the in-memory state of a request once it ended and nothing waits on it or still has to read its result', async () => {
    const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    w.broker.register(owner('note.read').handler);
    w.broker.register(owner('note.change').handler);
    const read = (await w.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never())) as { requestId: string };
    expect(w.broker.heldInMemory(), 'a pending request keeps its expiry timer').toBe(1);
    await w.broker.decide(read.requestId, { allow: 'once' });
    expect(w.broker.heldInMemory(), 'an allowed read that has not run holds nothing: it runs at the result').toBe(0);
    expect(await w.broker.result(mcp('s1', folder.id), read.requestId, 0, never()), 'the read runs at the result').toMatchObject({ state: 'allowed', result: { done: read.requestId } });
    expect(w.broker.heldInMemory(), 'nothing is held after the result was read').toBe(0);

    const later = (await w.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never())) as { requestId: string };
    await w.broker.decide(later.requestId, { allow: 'once' });
    expect(w.broker.heldInMemory(), 'the result of a change that ran after its call ended is kept for the agent').toBe(1);
    expect(await w.broker.result(mcp('s1', folder.id), later.requestId, 0, never()), 'the agent reads it').toMatchObject({ state: 'allowed', result: { done: later.requestId } });
    expect(w.broker.heldInMemory(), 'nothing is held once the agent read it').toBe(0);

    w.settings.waitSeconds = 115;
    const change = w.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never());
    await flush();
    const changeId = w.inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] })[0]?.id ?? '';
    await w.broker.decide(changeId, { allow: 'once' });
    expect(await change, 'the change ran in the call').toEqual({ done: changeId });
    expect(w.broker.heldInMemory(), 'nothing is held after the call got the result').toBe(0);

    const denied = w.broker.request(mcp('s1', folder.id), 'note.change', target, {}, never());
    await flush();
    const deniedId = w.inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] })[0]?.id ?? '';
    await w.broker.decide(deniedId, { deny: true });
    await denied;
    await expect(w.broker.decide(deniedId, { allow: 'once' }), 'a second decision is refused').rejects.toMatchObject({ code: 'invalid_state' });
    expect(w.broker.heldInMemory(), 'nothing is held after a denial, nor after a second decision').toBe(0);
  });

  it('holds no content of a read whose call ended while it ran', async () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const read = owner('note.read');
    let release: () => void = () => undefined;
    read.hold = new Promise<void>((resolve) => (release = resolve));
    w.broker.register(read.handler);
    const client = new AbortController();
    const call = w.broker.request(mcp('s1', folder.id), 'note.read', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, client.signal) as Promise<{ requestId: string }>;
    await flush();
    const deciding = w.broker.decide(w.inbox.list({ kinds: ['approval'] })[0]?.id ?? '', { allow: 'once' });
    client.abort();
    const { requestId } = await call;
    release();
    expect(await deciding).toMatchObject({ requestId, state: 'allowed', performed: false });
    expect(w.broker.heldInMemory()).toBe(0);
  });

  it('holds nothing in memory for the requests of a withdrawn action, and the withdrawal survives a restart', async () => {
    const file = databaseFile();
    const first = world(file.open());
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const target: AccessTarget = { kind: 'note', id: 'n1', nodeId: leaf.id };
    first.broker.register(owner('note.read').handler);
    first.broker.register(owner('note.change').handler);
    const reads = [first.broker.request(mcp('s1', folder.id), 'note.read', target, {}, never()), first.broker.request(mcp('s2', folder.id), 'note.read', target, {}, never())];
    const leave = new AbortController();
    const change = first.broker.request(mcp('s1', folder.id), 'note.change', target, {}, leave.signal);
    await flush();
    const open = first.inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] });
    const ids = (action: string): string[] => open.filter((item) => (item.dedupeKey ?? '').includes(`:${action}:`)).map((item) => item.id);
    expect(first.broker.heldInMemory(), 'three requests keep a call and a timer each').toBe(3);
    first.broker.withdrawAction('note.read');
    expect(await Promise.all(reads), 'both waiting calls of the action returned').toHaveLength(2);
    expect(first.broker.heldInMemory(), 'only the request of the other action is held').toBe(1);
    leave.abort();
    await change;
    first.broker.dispose();
    first.db.close();

    const second = world(file.open());
    expect(ids('note.read').map((id) => second.broker.get(id)?.state), 'the withdrawal is stored').toEqual(['withdrawn', 'withdrawn']);
    expect(ids('note.change').map((id) => second.broker.get(id)?.state), 'the request of the other action is open').toEqual(['pending']);
  });

  it('tells subscribers of the request and stops after they leave', async () => {
    vi.useFakeTimers();
    try {
      const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
      const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
      const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
      w.broker.register(owner('note.read').handler);
      const seen: string[] = [];
      const off = w.broker.subscribe((record) => seen.push(record.state));
      await w.broker.request(mcp('s1', folder.id), 'note.read', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never());
      off();
      const count = seen.length;
      w.broker.withdrawTarget('n1');
      expect(count, 'the new request was told').toBeGreaterThan(0);
      expect(seen.length, 'nothing after unsubscribing').toBe(count);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SqliteAccessBroker and the path of a mount request', () => {
  const mountWorld = (db: Database): World => world(db, { settings: { waitSeconds: 0, requestHours: 24 } });

  it('reads a row written without a path as the root of its mount, and a note row without one', () => {
    const w = mountWorld(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Mount', parentId: folder.id, surfaceType: 'mount', surfaceId: 'm1' });
    for (const [kind, id] of [['mount', 'm1'], ['note', 'n1']] as const) {
      const item = w.inbox.post({ folderId: folder.id, kind: 'approval', source: 'app', origin: 'access:request', message: 'asks', textAuthor: 'app', dedupeKey: `legacy:${id}` });
      w.db
        .prepare(
          `INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at)
           VALUES (?, 's1', ?, ?, ?, ?, '{"path":"a.md"}', '["once"]', 'closed', '2026-12-04T10:00:00.000Z', '2026-12-05T10:00:00.000Z')`,
        )
        .run(item.item.id, kind === 'mount' ? 'mount.read' : 'note.read', kind, id, leaf.id);
      const target = w.broker.get(item.item.id)?.target;
      if (kind === 'mount') expect(target, 'a mount row without a path reads as the root').toEqual({ kind: 'mount', id, nodeId: leaf.id, path: '' });
      else expect(target, 'a note row has no path').toEqual({ kind: 'note', id, nodeId: leaf.id });
    }
  });

  it('keeps the path of a request over a restart, joins the same path again and gives another path its own request', async () => {
    const file = databaseFile();
    const first = mountWorld(file.open());
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Mount', parentId: folder.id, surfaceType: 'mount', surfaceId: 'm1' });
    first.broker.register(owner('mount.read').handler);
    const at = (path: string): AccessTarget => ({ kind: 'mount', id: 'm1', nodeId: leaf.id, path });
    const asked = (await first.broker.request(mcp('s1', folder.id), 'mount.read', at('docs/a.md'), { path: 'docs/a.md' }, never())) as { requestId: string };
    first.broker.dispose();
    first.db.close();

    const second = mountWorld(file.open());
    second.broker.register(owner('mount.read').handler);
    expect(second.broker.get(asked.requestId)?.target.path, 'the path survived the restart').toBe('docs/a.md');
    const joined = (await second.broker.request(mcp('s1', folder.id), 'mount.read', at('docs/a.md'), { path: 'docs/a.md' }, never())) as { requestId: string };
    expect(joined.requestId, 'the same path joins the request that survived').toBe(asked.requestId);
    const other = (await second.broker.request(mcp('s1', folder.id), 'mount.read', at('docs/b.md'), { path: 'docs/b.md' }, never())) as { requestId: string };
    expect(other.requestId, 'another path has its own request').not.toBe(asked.requestId);
    expect(second.broker.get(other.requestId)?.target.path, 'with its own path').toBe('docs/b.md');
  });

  it('lets a restart keep the stored input of a request and the key that joins it', async () => {
    const file = databaseFile();
    const first = mountWorld(file.open());
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Mount', parentId: folder.id, surfaceType: 'mount', surfaceId: 'm1' });
    first.broker.register(owner('mount.write').handler);
    const target: AccessTarget = { kind: 'mount', id: 'm1', nodeId: leaf.id, path: 'a.md' };
    const asked = (await first.broker.request(mcp('s1', folder.id), 'mount.write', target, { tool: 'mount_write', path: 'a.md', text: 'x' }, never())) as { requestId: string };
    first.broker.dispose();
    first.db.close();
    const second = mountWorld(file.open());
    second.broker.register(owner('mount.write').handler);
    await expect(second.broker.request(mcp('s1', folder.id), 'mount.write', target, { tool: 'mount_write', path: 'a.md', text: 'y' }, never()), 'another text for the same file is refused after the restart too').rejects.toMatchObject({ code: 'refused' });
    expect(second.broker.get(asked.requestId)?.input, 'the stored input is the tool input as it was').toEqual({ tool: 'mount_write', path: 'a.md', text: 'x' });
  });
});

describe('SqliteAccessBroker and a request about a session', () => {
  const ownSession: AccessRelation = (action, target, requesterSessionId) => action === 'session.label' && target.id === requesterSessionId;

  it('reads the rows of the target kinds session and resource as targets without a path', () => {
    const w = world(databaseFile().open());
    const folder = w.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = w.tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    for (const [kind, id, action] of [['session', 's1', 'session.label'], ['resource', 'r1', 'resource.define']] as const) {
      const item = w.inbox.post({ folderId: folder.id, kind: 'approval', source: 'app', origin: 'access:request', message: 'asks', textAuthor: 'app', dedupeKey: `row:${id}` });
      w.db
        .prepare(
          `INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at)
           VALUES (?, 's1', ?, ?, ?, ?, '{}', '["once"]', 'closed', '2026-12-04T10:00:00.000Z', '2026-12-05T10:00:00.000Z')`,
        )
        .run(item.item.id, action, kind, id, leaf.id);
      expect(w.broker.get(item.item.id)?.target, `a ${kind} row keeps its kind and has no path`).toEqual({ kind, id, nodeId: leaf.id });
    }
  });

  it('keeps a request about a session over a restart and runs it at the decision when the relation holds', async () => {
    const file = databaseFile();
    const first = world(file.open(), { settings: { waitSeconds: 0, requestHours: 24 }, related: ownSession });
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const target: AccessTarget = { kind: 'session', id: 's1', nodeId: leaf.id };
    first.broker.register(owner('session.label').handler);
    const asked = (await first.broker.request(mcp('s1', folder.id), 'session.label', target, { ref: 'org/repo#1', relation: 'review' }, never())) as { requestId: string };
    first.broker.dispose();
    first.db.close();

    const second = world(file.open(), { related: ownSession });
    const label = owner('session.label');
    second.broker.register(label.handler);
    expect(second.broker.get(asked.requestId), 'the request survived with its target and input').toMatchObject({ state: 'pending', action: 'session.label', target, input: { ref: 'org/repo#1', relation: 'review' } });
    const decided = await second.broker.decide(asked.requestId, { allow: 'once' });
    expect(decided.performed, 'the action ran at the decision after the restart').toBe(true);
    expect(label.performed.map((request) => request.requestId), 'once').toEqual([asked.requestId]);
  });

  it('refuses another input for an open request about a session after a restart, and joins the same input with its keys in another order', async () => {
    const file = databaseFile();
    const settings = { waitSeconds: 0, requestHours: 24 };
    const first = world(file.open(), { settings, related: ownSession });
    const folder = first.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = first.tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const target: AccessTarget = { kind: 'session', id: 's1', nodeId: leaf.id };
    first.broker.register(owner('session.label').handler);
    const asked = (await first.broker.request(mcp('s1', folder.id), 'session.label', target, { ref: 'org/repo#1', relation: 'review' }, never())) as { requestId: string };
    first.broker.dispose();
    first.db.close();

    const second = world(file.open(), { settings, related: ownSession });
    const label = owner('session.label');
    second.broker.register(label.handler);
    await expect(
      second.broker.request(mcp('s1', folder.id), 'session.label', target, { ref: 'org/repo#2', relation: 'review' }, never()),
      'another input is refused after the restart, not joined to the open request',
    ).rejects.toMatchObject({ code: 'refused', message: `access request ${asked.requestId} is open with another input; wait for its result with access_request_result` });

    const joined = await second.broker.request(mcp('s1', folder.id), 'session.label', target, { relation: 'review', ref: 'org/repo#1' }, never());
    expect(joined, 'the same input with its keys in another order joins the open request').toMatchObject({ access: 'pending', requestId: asked.requestId });
    expect(second.db.prepare('SELECT count(*) AS n FROM access_requests').get(), 'one request in the table').toEqual({ n: 1 });
    expect(second.inbox.list({ kinds: ['approval'] }).length, 'one item').toBe(1);

    await second.broker.decide(asked.requestId, { allow: 'once' });
    expect(label.performed.map((request) => ({ requestId: request.requestId, input: request.input })), 'the action ran once, with the first input').toEqual([
      { requestId: asked.requestId, input: { ref: 'org/repo#1', relation: 'review' } },
    ]);
  });

  it('keeps a request that is open when the request table is rebuilt, with its input and its offered scopes, and decides it', async () => {
    const file = databaseFile();
    const old = file.open();
    const tree = new SqliteTreeService(old);
    const inbox = new SqliteInboxService(old, tree);
    migrate(old, ACCESS_MODULE, accessMigrations.slice(0, 1));
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' });
    const item = inbox.post({ folderId: folder.id, kind: 'approval', source: 'app', origin: 'access:request', message: 'Build s1 asks to change a note', textAuthor: 'app', dedupeKey: 'access:s1:note.change:n1' });
    old
      .prepare(
        `INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_node_id, input, offered, call_state, created_at, expires_at)
         VALUES (?, 's1', 'note.change', 'note', 'n1', ?, '{"text":"more"}', '["once","session"]', 'closed', '2026-12-04T10:00:00.000Z', ?)`,
      )
      .run(item.item.id, leaf.id, new Date(Date.now() + 3_600_000).toISOString());
    old.close();

    const reopened = world(file.open());
    expect(reopened.db.prepare("SELECT version FROM schema_versions WHERE module = 'access'").get(), 'opening the broker migrated the request table').toEqual({ version: 2 });
    expect(reopened.broker.get(item.item.id), 'the request has its stored values').toMatchObject({ state: 'pending', target: { kind: 'note', id: 'n1', nodeId: leaf.id }, input: { text: 'more' }, offered: ['once', 'session'] });
    const change = owner('note.change');
    reopened.broker.register(change.handler);
    const decided = await reopened.broker.decide(item.item.id, { allow: 'once' });
    expect(decided.state, 'the request can be decided').toBe('allowed');
    expect(change.performed.length, 'the change ran').toBe(1);
  });
});


it('keeps an unread allowed result silent after the session closes', async () => {
  const w = world(databaseFile().open(), { settings: { waitSeconds: 0, requestHours: 24 } });
  const folder = w.tree.createFolder({ titleSource: 'user', title: 'Home' });
  const leaf = w.tree.createLeaf({ titleSource: 'user', parentId: folder.id, title: 'Note', surfaceType: 'note', surfaceId: 'n1' });
  w.broker.register(owner('note.read').handler);
  const answer = await w.broker.request(mcp('s1', folder.id), 'note.read', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, never()) as { requestId: string };
  await w.broker.decide(answer.requestId, { allow: 'once' });
  w.broker.sessionClosed('s1');
  const enqueue = vi.spyOn(w.delivery, 'enqueue');
  w.broker.invalidateReads('n1');
  expect(enqueue).not.toHaveBeenCalled();
});
