import { afterEach, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';

const databases: Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });
const time = '2026-12-01T00:00:00.000Z';
function fixture() {
  const db = openStore(':memory:');
  databases.push(db);
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  let id = 0;
  const inbox = new SqliteInboxService(db, tree, { now: () => new Date(time), newId: () => String(++id) });
  for (const urgency of ['high', 'normal'] as const) inbox.post({ folderId: folder.id, kind: 'approval', source: 'app', origin: 'access',
    textAuthor: 'agent', message: 'private agent text', urgency, payload: { text: 'private agent text' } });
  db.exec('PRAGMA ignore_check_constraints = ON');
  return { db, inbox, tree, folder };
}

it.each([
  ['payload', '{private agent text'],
  ['kind', 'future'], ['state', 'future'], ['urgency', 'future'], ['source', 'future'], ['text_author', 'future'],
  ['occurrences', 'not a number'], ['created_at', 'not a date'], ['updated_at', 'not a date'], ['snoozed_until', 'not a date'],
])('lists good items despite a damaged %s value (%s)', (column, value) => {
  const { db, inbox, tree, folder } = fixture();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.prepare(`UPDATE inbox_items SET ${column} = ? WHERE id = '1'`).run(value);
  const before = db.prepare("SELECT * FROM inbox_items WHERE id = '1'").get();
  expect(inbox.get('1')).toBeUndefined();
  expect(inbox.list({ limit: 1 }).map((item) => item.id)).toEqual(['2']);
  expect(inbox.list({ text: 'private', limit: 1 }).map((item) => item.id)).toEqual(['2']);
  expect(() => inbox.markSeen('1')).toThrow();
  expect(db.prepare("SELECT * FROM inbox_items WHERE id = '1'").get()).toEqual(before);
  expect(warning.mock.calls, 'one report for all reads, without text of the item').toEqual([['Ignoring invalid inbox item', '1']]);
  expect(() => tree.remove(folder.id)).not.toThrow();
  expect(inbox.get('2')?.folderRemoved).toBe(true);
});

it('keeps damaged items through automatic wake, move and retention', () => {
  const { db, inbox } = fixture();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  inbox.snooze('1', '2026-11-30T00:00:00.000Z');
  inbox.snooze('2', '2026-11-30T00:00:00.000Z');
  db.exec("UPDATE inbox_items SET payload = '{', session_id = 'session' WHERE id = '1'");
  const before = db.prepare("SELECT * FROM inbox_items WHERE id = '1'").get();
  expect(inbox.wakeDue().map((item) => item.id)).toEqual(['2']);
  expect(inbox.nextWake()).toBeUndefined();
  expect(inbox.moveSessionItems('session', null)).toEqual([]);
  expect(db.prepare("SELECT * FROM inbox_items WHERE id = '1'").get()).toEqual(before);
  db.exec("UPDATE inbox_items SET state = 'done', done_at = '2026-11-30T00:00:00.000Z' WHERE id = '1'");
  inbox.resolve('2', 'dismissed');
  expect(inbox.purgeDone('2026-12-02T00:00:00.000Z')).toBe(1);
  expect(db.prepare("SELECT payload FROM inbox_items WHERE id = '1'").get()?.payload).toBe('{');
});

it.each(['{private agent text', 'null', '{"future":true}'])('shows an item without its link for the anchor %s', (anchor) => {
  const { db, inbox } = fixture();
  db.prepare("UPDATE inbox_items SET link_anchor = ? WHERE id = '1'").run(anchor);
  expect(inbox.list().map((item) => item.id), 'the item that waits stays in the list').toEqual(['1', '2']);
  expect(inbox.get('1')?.linkAnchor, 'no link of an unknown shape').toBeUndefined();
  expect(inbox.resolve('1', 'dismissed').state, 'the user can end it').toBe('done');
  expect(db.prepare("SELECT link_anchor FROM inbox_items WHERE id = '1'").get()?.link_anchor, 'the stored anchor stays').toBe(anchor);
});

it.each(['folder_id', 'link_node_id'])('shows an item whose %s names no node', (column) => {
  const { db, inbox } = fixture();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(`UPDATE inbox_items SET ${column} = 'missing' WHERE id = '1'`).run();
  expect(inbox.list().map((item) => item.id)).toEqual(['1', '2']);
});

it('counts as unread what the list shows, also from the first count on', () => {
  const { db, inbox, tree, folder } = fixture();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.exec("UPDATE inbox_items SET payload = '{' WHERE id = '1'");
  expect(inbox.list({ states: ['new'] })).toHaveLength(1);
  expect(inbox.unreadCount(), 'after the list met the damaged item').toBe(1);
  expect(inbox.unreadCount(folder.id), 'in its folder').toBe(1);
  warning.mockClear();
  const restarted = new SqliteInboxService(db, tree, { now: () => new Date(time) });
  expect(restarted.unreadCount(), 'before any list of the pane').toBe(1);
  expect(warning.mock.calls, 'one report at the start').toEqual([['Ignoring invalid inbox item', '1']]);
  db.exec("UPDATE inbox_items SET payload = '{}' WHERE id = '1'");
  expect(restarted.list()).toHaveLength(2);
  expect(restarted.unreadCount(), 'a repaired item counts').toBe(2);
});

it('posts a new item for the key of a damaged open one', () => {
  const { db, inbox } = fixture();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.exec("UPDATE inbox_items SET payload = '{', dedupe_key = 'stop:s1' WHERE id = '1'");
  const stop = { folderId: null, kind: 'status', source: 'hook', origin: 'hook:Stop', textAuthor: 'app', message: 'Finished', dedupeKey: 'stop:s1' } as const;
  db.exec("UPDATE inbox_items SET state = 'done', done_at = created_at, resolution = 'viewed', dedupe_key = 'stop:s1' WHERE id = '2'");
  const posted = inbox.post(stop);
  expect(posted.coalesced, 'nothing to join').toBe(false);
  expect(inbox.get(posted.item.id)?.message).toBe('Finished');
  expect(inbox.post(stop).item.id, 'the next one joins the new item').toBe(posted.item.id);
  expect(inbox.get('2')?.dedupeKey, 'a done item keeps its key').toBe('stop:s1');
  expect(db.prepare("SELECT state, payload FROM inbox_items WHERE id = '1'").get(), 'the damaged item stays').toEqual({ state: 'new', payload: '{' });
});

it('reads no row behind the limit', () => {
  const { db, inbox } = fixture();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  db.exec("UPDATE inbox_items SET payload = '{' WHERE id = '2'");
  expect(inbox.list({ limit: 1 }).map((item) => item.id)).toEqual(['1']);
  expect(warning, 'the damaged item behind the limit is not read').not.toHaveBeenCalled();
});

it.each(['null', 'false', '42', '[]', '{}'])('keeps a valid JSON payload %s', (payload) => {
  const { db, inbox } = fixture();
  db.prepare("UPDATE inbox_items SET payload = ? WHERE id = '1'").run(payload);
  expect(inbox.get('1')?.payload).toEqual(JSON.parse(payload));
  expect(inbox.list({ limit: 1 }).map((item) => item.id)).toEqual(['1']);
});
