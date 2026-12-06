import { describe, expect, it } from 'vitest';
import { ACCESS_MODULE, accessMigrations } from '../access/accessMigrations';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { migrate, openStore, type Database } from '../store/index';
import { TREE_MODULE, treeMigrations } from '../tree/treeMigrations';
import { COORD_MODULE, coordMigrations } from './coordMigrations';

/** Module coord after the tree, inbox and access migrations, with one folder `f1` in the tree. */
function fresh(): Database {
  const db = openStore(':memory:');
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, INBOX_MODULE, inboxMigrations);
  migrate(db, ACCESS_MODULE, accessMigrations);
  migrate(db, COORD_MODULE, coordMigrations);
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position) VALUES ('f1', NULL, 'folder', 'Folder', 0)").run();
  return db;
}

const AT = '2026-12-06T09:00:00.000Z';

const RESOURCE = {
  id: 'disk-home',
  title: 'Free disk',
  kind: 'counted',
  unit: 'MiB',
  capacity: null,
  max_amount: 20480,
  measure: '{"source":"disk","folder":"/home/u","floorMiB":3072}',
  advice: null,
  default_hold_minutes: 30,
  max_hold_minutes: 120,
  idle_release_minutes: 5,
  yield_grace_minutes: 2,
  folder_id: null,
  rank: 0,
  builtin: 1,
  paused: 0,
  created_by: 'app',
  created_at: AT,
};

function insertResource(db: Database, change: Record<string, unknown> = {}): void {
  const row = { ...RESOURCE, ...change };
  db.prepare(
    `INSERT INTO coord_resources (id, title, kind, unit, capacity, max_amount, measure, advice, default_hold_minutes, max_hold_minutes, idle_release_minutes, yield_grace_minutes, folder_id, rank, builtin, paused, created_by, created_at)
     VALUES (:id, :title, :kind, :unit, :capacity, :max_amount, :measure, :advice, :default_hold_minutes, :max_hold_minutes, :idle_release_minutes, :yield_grace_minutes, :folder_id, :rank, :builtin, :paused, :created_by, :created_at)`,
  ).run(row as never);
}

const EXCLUSIVE = { id: 'e2e-desktop', title: 'Desktop', kind: 'exclusive', unit: null, max_amount: null, measure: '{"source":"none"}', builtin: 0, created_by: 'user', rank: 1 };

const LEASE = {
  lease_id: 'lease_1',
  parts: '[{"resourceId":"disk-home","amount":8192}]',
  holder_kind: 'session',
  holder_session_id: 's1',
  holder_label: null,
  reason: 'e2e run',
  requested_at: AT,
  granted_at: AT,
  ended_at: AT,
  end_reason: 'released',
  reported_use: null,
  holder_run_id: null,
  user_message: null,
};

function insertLease(db: Database, change: Record<string, unknown> = {}): void {
  const row = { ...LEASE, ...change };
  db.prepare(
    `INSERT INTO coord_lease_log (lease_id, parts, holder_kind, holder_session_id, holder_label, holder_run_id, reason, requested_at, granted_at, ended_at, end_reason, reported_use, user_message)
     VALUES (:lease_id, :parts, :holder_kind, :holder_session_id, :holder_label, :holder_run_id, :reason, :requested_at, :granted_at, :ended_at, :end_reason, :reported_use, :user_message)`,
  ).run(row as never);
}

const MESSAGE = { id: 'msg_1', seq: 1, from_session_id: 's1', from_title: 'Builder', to_address: '{"session":"s2"}', subject: 'status', body: 'green', reply_to: null, sent_at: AT };

function insertMessage(db: Database, change: Record<string, unknown> = {}): void {
  const row = { ...MESSAGE, ...change };
  db.prepare(
    `INSERT INTO coord_messages (id, seq, from_session_id, from_title, to_address, subject, body, reply_to, sent_at)
     VALUES (:id, :seq, :from_session_id, :from_title, :to_address, :subject, :body, :reply_to, :sent_at)`,
  ).run(row as never);
}

function insertDelivery(db: Database, change: Record<string, unknown> = {}): void {
  const row = { message_id: 'msg_1', session_id: 's2', state: 'unread', read_at: null, ...change };
  db.prepare('INSERT INTO coord_message_recipients (message_id, session_id, state, read_at) VALUES (:message_id, :session_id, :state, :read_at)').run(row as never);
}

/** Whether the insert succeeds on a fresh database after `prepare`. */
function taken(insert: (db: Database) => void, prepare: (db: Database) => void = () => undefined): boolean {
  const db = fresh();
  try {
    prepare(db);
    insert(db);
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

describe('coord migration 1: resources', () => {
  it('takes a counted disk resource and an exclusive resource in a folder', () => {
    expect(taken((db) => insertResource(db)), 'a counted disk resource').toBe(true);
    expect(taken((db) => insertResource(db, { ...EXCLUSIVE, folder_id: 'f1' })), 'an exclusive resource in a folder').toBe(true);
    expect(taken((db) => insertResource(db, { idle_release_minutes: null, yield_grace_minutes: null })), 'no idle release and no grace').toBe(true);
  });

  it.each([
    ['an exclusive resource with a unit', { ...EXCLUSIVE, unit: 'count' }],
    ['an exclusive resource with a capacity', { ...EXCLUSIVE, capacity: 2 }],
    ['an exclusive resource with a maximum amount', { ...EXCLUSIVE, max_amount: 2 }],
    ['a counted resource without a unit', { unit: null }],
    ['an id with an upper-case letter', { id: 'aB' }],
    ['an id with an underscore', { id: 'a_b' }],
    ['an id with a space', { id: 'a b' }],
    ['an id that starts with a digit', { id: '1a' }],
    ['an empty id', { id: '' }],
    ['an id of 33 characters', { id: `a${'b'.repeat(32)}` }],
    ['a default hold above the maximum', { default_hold_minutes: 121 }],
    ['a measure that is not JSON', { measure: 'disk' }],
    ['an empty title', { title: '' }],
    ['a grace of 0 minutes', { yield_grace_minutes: 0 }],
    ['a grace above an hour', { yield_grace_minutes: 61 }],
    ['an idle release above 240 minutes', { idle_release_minutes: 241 }],
    ['an unknown creator', { created_by: 'agent' }],
    ['a folder that does not exist', { folder_id: 'nope' }],
  ])('refuses %s', (_name, change) => {
    expect(taken((db) => insertResource(db, change)), 'refused').toBe(false);
  });

  it('accepts the id of 32 characters and refuses a repeated rank', () => {
    expect(taken((db) => insertResource(db, { id: `a${'b'.repeat(31)}` })), 'the longest id').toBe(true);
    expect(taken((db) => insertResource(db, { ...EXCLUSIVE, rank: 0 }), (db) => insertResource(db)), 'a repeated rank').toBe(false);
  });

  it('removes a resource with its folder', () => {
    const db = fresh();
    insertResource(db, { ...EXCLUSIVE, folder_id: 'f1' });
    db.prepare("DELETE FROM tree_nodes WHERE id = 'f1'").run();
    expect(db.prepare('SELECT count(*) AS n FROM coord_resources').get(), 'gone with the folder').toEqual({ n: 0 });
    db.close();
  });
});

describe('coord migration 1: the lease log', () => {
  it('takes a released session lease, a lapsed queued ticket and a withdrawn request', () => {
    expect(taken((db) => insertLease(db)), 'a released session lease').toBe(true);
    expect(taken((db) => insertLease(db, { granted_at: null, end_reason: 'claim_lapsed' })), 'a lapsed offer').toBe(true);
    expect(taken((db) => insertLease(db, { granted_at: null, end_reason: 'released' })), 'a withdrawn request').toBe(true);
    expect(taken((db) => insertLease(db, { holder_kind: 'app', holder_session_id: null, holder_label: 'review-check', holder_run_id: 'run-1', end_reason: 'app_stopped', granted_at: null })), 'a stopped app request').toBe(true);
    expect(taken((db) => insertLease(db, { holder_kind: 'user', holder_session_id: null, end_reason: 'user', user_message: 'm'.repeat(500) })), 'a message of the longest length').toBe(true);
    expect(taken((db) => insertLease(db, { end_reason: 'holder_lost' })), 'a lost holder').toBe(true);
  });

  it.each([
    ['an app lease without a label', { holder_kind: 'app', holder_session_id: null }],
    ['a session lease without a session', { holder_session_id: null }],
    ['a user lease with a session', { holder_kind: 'user' }],
    ['an idle end without a grant', { granted_at: null, end_reason: 'idle' }],
    ['an unknown end reason', { end_reason: 'expired' }],
    ['a negative use', { reported_use: -1 }],
    ['parts that are not JSON', { parts: 'disk' }],
    ['a reason over 140 characters', { reason: 'r'.repeat(141) }],
    ['a user message over 500 characters', { user_message: 'm'.repeat(501) }],
  ])('refuses %s', (_name, change) => {
    expect(taken((db) => insertLease(db, change)), 'refused').toBe(false);
  });
});

describe('coord migration 1: messages', () => {
  it('takes a message, a reply and an unread delivery', () => {
    expect(taken((db) => insertMessage(db)), 'a message').toBe(true);
    expect(taken((db) => insertMessage(db, { id: 'msg_2', seq: 2, reply_to: 'msg_1' }), (db) => insertMessage(db)), 'a reply').toBe(true);
    expect(taken((db) => insertDelivery(db), (db) => insertMessage(db)), 'an unread delivery').toBe(true);
    expect(taken((db) => insertDelivery(db, { state: 'read', read_at: AT }), (db) => insertMessage(db)), 'a read delivery').toBe(true);
    expect(taken((db) => insertDelivery(db, { state: 'dropped' }), (db) => insertMessage(db)), 'a dropped delivery').toBe(true);
  });

  it.each([
    ['a repeated sequence number', (db: Database) => insertMessage(db, { id: 'msg_2' })],
    ['a body over 4,000 characters', (db: Database) => insertMessage(db, { id: 'msg_2', seq: 2, body: 'b'.repeat(4001) })],
    ['an empty subject', (db: Database) => insertMessage(db, { id: 'msg_2', seq: 2, subject: '' })],
    ['a sequence of 0', (db: Database) => insertMessage(db, { id: 'msg_2', seq: 0 })],
    ['an address that is not JSON', (db: Database) => insertMessage(db, { id: 'msg_2', seq: 2, to_address: 'b' })],
    ['a read delivery without a time', (db: Database) => insertDelivery(db, { state: 'read' })],
    ['an unread delivery with a time', (db: Database) => insertDelivery(db, { read_at: AT })],
    ['a delivery of an unknown message', (db: Database) => insertDelivery(db, { message_id: 'msg_9' })],
  ])('refuses %s', (_name, insert) => {
    expect(taken(insert, (db) => insertMessage(db)), 'refused').toBe(false);
  });

  it('removes the deliveries with their message and keeps a reply with its reference cleared', () => {
    const db = fresh();
    insertMessage(db);
    insertMessage(db, { id: 'msg_2', seq: 2, reply_to: 'msg_1' });
    insertDelivery(db);
    db.prepare("DELETE FROM coord_messages WHERE id = 'msg_1'").run();
    expect(db.prepare('SELECT count(*) AS n FROM coord_message_recipients').get(), 'deliveries go').toEqual({ n: 0 });
    expect(db.prepare("SELECT reply_to FROM coord_messages WHERE id = 'msg_2'").get(), 'the reply stays').toEqual({ reply_to: null });
    db.close();
  });

  it('keeps the muted senders by session', () => {
    expect(taken((db) => db.prepare("INSERT INTO coord_muted_senders (session_id, created_at) VALUES ('s1', ?)").run(AT)), 'a muted sender').toBe(true);
  });

  it('keeps one value per key of the module', () => {
    expect(taken((db) => db.prepare("INSERT INTO coord_meta (key, value) VALUES ('builtins', '1')").run()), 'a value').toBe(true);
    expect(taken((db) => db.prepare("INSERT INTO coord_meta (key, value) VALUES ('builtins', NULL)").run()), 'no value').toBe(false);
    expect(
      taken((db) => {
        db.prepare("INSERT INTO coord_meta (key, value) VALUES ('builtins', '1')").run();
        db.prepare("INSERT INTO coord_meta (key, value) VALUES ('builtins', '2')").run();
      }),
      'a second value of a key',
    ).toBe(false);
  });
});
