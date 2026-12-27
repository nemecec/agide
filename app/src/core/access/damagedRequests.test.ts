import { afterEach, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery';
import { AccessRequestStore } from './AccessRequestStore';
import { SqliteAccessBroker } from './SqliteAccessBroker';

const databases: Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });
const time = '2026-12-01T00:00:00.000Z';
function fixture() {
  const db = openStore(':memory:');
  databases.push(db);
  const inbox = new SqliteInboxService(db, new SqliteTreeService(db), { now: () => new Date(time) });
  const store = new AccessRequestStore(db);
  for (const id of ['bad', 'good']) {
    db.prepare(`INSERT INTO inbox_items (id, kind, source, origin, message, text_author, created_at, updated_at)
      VALUES (?, 'approval', 'app', 'access', 'private agent text', 'agent', ?, ?)`).run(id, time, time);
    store.insert({ requestId: id, sessionId: 'session', action: 'note.read', target: { kind: 'note', id: 'note', nodeId: 'leaf' },
      input: { text: 'private agent text' }, offered: ['once'], state: 'pending', callState: 'returned', delivery: 'none',
      performed: false, createdAt: time, expiresAt: '2026-12-02T00:00:00.000Z' });
  }
  db.exec('PRAGMA ignore_check_constraints = ON');
  return { db, inbox, store };
}

it.each([
  ['input', '{private agent text'], ['input', 'null'], ['input', '[]'],
  ['offered', '{private agent text'], ['offered', '["future"]'],
  ['state', 'future'], ['call_state', 'future'], ['delivery', 'future'],
  ['action', 'future'], ['target_kind', 'future'], ['performed', 'not a number'],
  ['created_at', 'not a date'], ['expires_at', 'not a date'], ['decided_at', 'not a date'],
])('keeps healthy requests and preserves a damaged %s value (%s)', (column, value) => {
  const { db, store } = fixture();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.prepare(`UPDATE access_requests SET ${column} = ? WHERE item_id = 'bad'`).run(value);
  const before = db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get();
  expect(store.get('bad')).toBeUndefined();
  expect(store.pending().map((row) => row.requestId)).toEqual(['good']);
  expect(store.findOpen('session', 'note.read', 'note', '')?.requestId).toBe('good');
  expect(store.undelivered()).toEqual([]);
  expect(store.countOpen('session')).toBe(column === 'state' ? 1 : 2);
  expect(db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get()).toEqual(before);
  expect(warning.mock.calls, 'one report for all reads, without text of the request').toEqual([['Ignoring invalid access request', 'bad']]);
});

it.each([
  ['input', '[]'], ['offered', '["future"]'], ['scope', null], ['reason', 'future'],
  ['action', 'future'], ['target_kind', 'future'], ['performed', 2],
  ['created_at', 'soon'], ['expires_at', 'soon'], ['decided_at', null],
])('recovers readable interrupted calls without changing a damaged %s', (column, value) => {
  const { db, store } = fixture();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const id of ['bad', 'good']) {
    store.finish(id, { state: 'allowed', scope: 'once', decidedAt: time });
    store.setCallState(id, 'waiting');
    store.setDelivery(id, 'in_call');
  }
  db.prepare(`UPDATE access_requests SET ${column} = ? WHERE item_id = 'bad'`).run(value);
  const before = db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get();
  store.recoverCalls();
  store.recoverCalls();
  expect(db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get(), 'every stored field of the damaged row stays intact').toEqual(before);
  expect(store.get('bad'), 'the damaged request reads as absent').toBeUndefined();
  expect(store.get('good'), 'the readable call closes and waits for delivery').toMatchObject({ state: 'allowed', callState: 'closed', delivery: 'none' });
  expect(store.undelivered().map(row => row.requestId), 'only the readable request is offered for delivery').toEqual(['good']);
  expect(warning.mock.calls, 'recovery reports the damaged id once without its contents').toEqual([['Ignoring invalid access request', 'bad']]);
});

it('starts the broker with a damaged allowed request without delivering or granting it', () => {
  const { db, inbox, store } = fixture();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  store.finish('bad', { state: 'allowed', scope: 'once', decidedAt: time });
  db.prepare("UPDATE access_requests SET input = 'null' WHERE item_id = 'bad'").run();
  const before = db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get();
  const delivery = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
  const enqueue = vi.spyOn(delivery, 'enqueue');
  const broker = new SqliteAccessBroker({ db, inbox, delivery, now: () => new Date(time),
    settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Session', isLive: () => true, inScope: () => false });
  try {
    expect(store.unread()).toEqual([]);
    expect(broker.get('good')?.state).toBe('pending');
    expect(broker.get('bad')).toBeUndefined();
    expect(broker.check('session', 'note.read', { kind: 'note', id: 'note', nodeId: 'leaf' })).toBe('ask');
    expect(enqueue).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get()).toEqual(before);
  } finally { broker.dispose(); }
});

it('refuses another request while the item of a damaged one is open', async () => {
  const { db, inbox, store } = fixture();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  store.finish('bad', { state: 'denied', reason: 'user', decidedAt: time });
  db.exec("UPDATE access_requests SET input = '{' WHERE item_id = 'bad'");
  const before = db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get();
  const broker = new SqliteAccessBroker({ db, inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    now: () => new Date(time), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Session', isLive: () => true, inScope: () => false });
  const perform = vi.fn();
  broker.register({ action: 'note.read', offered: () => ['once'], detail: async () => ({ targetTitle: 'Note' }), perform });
  try {
    await expect(broker.request({ kind: 'mcp', sessionId: 'session', folderId: 'folder' }, 'note.read',
      { kind: 'note', id: 'note', nodeId: 'leaf' }, {}, new AbortController().signal)).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('bad') });
    expect(perform).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM access_requests WHERE item_id = 'bad'").get()).toEqual(before);
  } finally { broker.dispose(); }
});

it('takes a new request once the user has dismissed the item of the damaged one', async () => {
  const { db, inbox } = fixture();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.exec("DELETE FROM inbox_items WHERE id = 'good'; UPDATE access_requests SET input = '{' WHERE item_id = 'bad'");
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'note' });
  const broker = new SqliteAccessBroker({ db, inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    now: () => new Date(time), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Session', isLive: () => true, inScope: () => true });
  broker.register({ action: 'note.read', offered: () => ['once'], detail: async () => ({ targetTitle: 'Note' }), perform: async () => ({}) });
  const ask = () => broker.request({ kind: 'mcp', sessionId: 'session', folderId: folder.id }, 'note.read',
    { kind: 'note', id: 'note', nodeId: leaf.id }, {}, new AbortController().signal);
  try {
    await expect(ask(), 'the item waits for the user').rejects.toMatchObject({ code: 'refused' });
    inbox.resolve('bad', 'dismissed');
    const answer = await ask() as { access: string; requestId: string };
    expect(answer.access).toBe('pending');
    expect(inbox.list({ states: ['new'] }).map((item) => item.id), 'the new request has its own item').toEqual([answer.requestId]);
    expect(db.prepare("SELECT input, state FROM access_requests WHERE item_id = 'bad'").get(), 'the damaged request stays').toEqual({ input: '{', state: 'pending' });
  } finally { broker.dispose(); }
});
