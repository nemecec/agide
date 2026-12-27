import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCESS_MODULE, accessMigrations } from '../../access/accessMigrations';
import type { Caller } from '../../commands/types';
import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import { INBOX_MODULE, inboxMigrations } from '../../inbox/inboxMigrations';
import { migrate, openStore, type Database } from '../../store/index';
import { TREE_MODULE, treeMigrations } from '../../tree/treeMigrations';
import { COORD_MODULE, coordMigrations } from '../coordMigrations';
import { FakeClock, FakeCoordWorld, FakeReachGrants } from '../fakes';
import { describeMessageServiceContract } from '../messageServiceContract';
import { DEFAULT_COORD_SETTINGS, type CoordSettings } from '../settings';
import { MESSAGE_BODY_MAX, MESSAGE_LINES, MESSAGE_SUBJECT_MAX, MESSAGES_PER_WINDOW, type MessageFacts } from '../types';
import { createMessageService } from './createMessageService';
import { SqliteMessageService } from './SqliteMessageService';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A profile database file in a temporary directory with the migrations up to module `coord`, closed and removed after the test. */
function databaseFile(): { open(): Database } {
  const dir = mkdtempSync(join(tmpdir(), 'coord-messages-'));
  const opened: Database[] = [];
  cleanups.push(() => {
    for (const db of opened) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    open: () => {
      const db = openStore(join(dir, 'app.db'));
      migrate(db, TREE_MODULE, treeMigrations);
      migrate(db, INBOX_MODULE, inboxMigrations);
      migrate(db, ACCESS_MODULE, accessMigrations);
      migrate(db, COORD_MODULE, coordMigrations);
      opened.push(db);
      return db;
    },
  };
}

interface Rig {
  readonly db: Database;
  readonly clock: FakeClock;
  readonly world: FakeCoordWorld;
  readonly delivery: InMemoryNoticeDelivery;
  readonly settings: Mutable<CoordSettings>;
  readonly grants: FakeReachGrants;
  readonly service: SqliteMessageService;
}

function rig(db: Database, shared: { clock?: FakeClock; world?: FakeCoordWorld; settings?: Mutable<CoordSettings>; facts?: MessageFacts } = {}): Rig {
  const clock = shared.clock ?? new FakeClock();
  const world = shared.world ?? new FakeCoordWorld(clock);
  const delivery = new InMemoryNoticeDelivery(world);
  const settings = shared.settings ?? { ...DEFAULT_COORD_SETTINGS };
  const grants = new FakeReachGrants();
  const service = new SqliteMessageService({ db, clock, settings: () => settings, facts: shared.facts ?? world, delivery, reach: grants });
  cleanups.push(() => service.dispose());
  return { db, clock, world, delivery, settings, grants, service };
}

describeMessageServiceContract('SqliteMessageService', () => {
  const { service, clock, world, delivery, settings, grants } = rig(databaseFile().open());
  return { service, clock, world, delivery, settings, grants };
});

describe('SqliteMessageService', () => {
  const as = (sessionId: string, folderId = 'team'): Caller & { kind: 'mcp' } => ({ kind: 'mcp', sessionId, folderId });

  /** `a` and `b` in folder `team`, both busy. */
  function team(r: Rig): void {
    r.world.add('a', { folders: ['team', 'root'], status: 'busy', title: 'Planner' });
    r.world.add('b', { folders: ['team', 'root'], status: 'busy', title: 'Builder' });
  }

  const count = (db: Database, sql: string): number => (db.prepare(sql).get() as { n: number }).n;

  it('preserves automatic rollback errors while storing messages', () => {
    const r = rig(databaseFile().open());
    team(r);
    r.db.exec("CREATE TRIGGER fail_message BEFORE INSERT ON coord_messages BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END");
    expect(() => r.service.send(as('a'), { to: { session: 'b' }, subject: 's', body: 'b' }), 'the storage error survives automatic rollback').toThrow('disk full');
  });

  it('is what the factory builds', () => {
    const r = rig(databaseFile().open());
    const built = createMessageService({ db: r.db, clock: r.clock, settings: () => r.settings, facts: r.world, delivery: r.delivery });
    cleanups.push(() => built.dispose());
    expect(built, 'the stored service').toBeInstanceOf(SqliteMessageService);
  });

  describe('a restart of the app', () => {
    it('keeps the messages, the read marks, the mutes and the order after the database is opened again', async () => {
      const file = databaseFile();
      const first = rig(file.open());
      team(first);
      first.world.add('c', { folders: ['team', 'root'], status: 'busy' });
      const kept = first.service.send(as('a'), { to: { session: 'b' }, subject: 'kept', body: 'one' });
      first.service.send(as('a'), { to: { session: 'b' }, subject: 'read', body: 'two' });
      first.service.send(as('b'), { to: { session: 'a' }, subject: 'for a', body: 'three' });
      expect((await first.service.read(as('a'), { limit: 5, waitSeconds: 0 })).map((message) => message.body), 'a reads before the restart').toEqual(['three']);
      first.service.mute('c', true);
      first.service.dispose();
      first.db.close();

      const second = rig(file.open(), { clock: first.clock, world: first.world, settings: first.settings });
      expect(() => second.service.send(as('c'), { to: { session: 'a' }, subject: 'x', body: '' }), 'the mute survives').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(await second.service.read(as('a'), { limit: 5, waitSeconds: 0 }), 'a read mark survives').toEqual([]);
      const unread = await second.service.read(as('b'), { limit: 5, waitSeconds: 0 });
      expect(unread.map((message) => [message.messageId, message.body]), 'the unread messages survive in their order').toEqual([
        [kept.messageId, 'one'],
        [expect.any(String), 'two'],
      ]);
      const next = second.service.send(as('a'), { to: { session: 'b' }, subject: 'after', body: 'four' });
      const seqs = second.service.list({ limit: 10 }).map((message) => message.seq);
      expect(seqs.at(-1), 'the order goes on after the restart').toBe(Math.max(...seqs));
      expect(second.service.list({ limit: 1 })[0]?.messageId, 'the newest is the one sent after the restart').toBe(next.messageId);
    });

    it('queues the notice of unread messages at the start and types it at the first idle', async () => {
      const file = databaseFile();
      const first = rig(file.open());
      team(first);
      first.service.send(as('a'), { to: { session: 'b' }, subject: 'waiting', body: '' });
      first.service.send(as('b'), { to: { session: 'a' }, subject: 'read before', body: '' });
      await first.service.read(as('a'), { limit: 5, waitSeconds: 0 });
      first.service.dispose();
      first.db.close();

      const second = rig(file.open(), { clock: first.clock, world: first.world, settings: first.settings });
      expect(second.world.linesOf('b'), 'nothing while busy').toEqual([]);
      second.world.setStatus('b', 'idle');
      second.delivery.flush('b');
      expect(second.world.linesOf('b'), 'the notice after the restart').toEqual([MESSAGE_LINES.noticeLine]);
      second.world.setStatus('a', 'idle');
      second.delivery.flush('a');
      expect(second.world.linesOf('a'), 'no notice for a session whose messages are all read').toEqual([]);
    });

    it('goes on with the order after a restart whose prune deletes every message', async () => {
      const file = databaseFile();
      const first = rig(file.open());
      team(first);
      first.service.send(as('a'), { to: { session: 'b' }, subject: 'one', body: '' });
      const handedOut = first.service.send(as('a'), { to: { session: 'b' }, subject: 'two', body: '' });
      const lastSeq = first.service.list({ limit: 1 })[0]?.seq ?? 0;
      first.service.dispose();
      first.db.close();

      await first.clock.advance((first.settings.messages.retentionDays + 1) * 24 * 60 * 60_000);
      const second = rig(file.open(), { clock: first.clock, world: first.world, settings: first.settings });
      expect(count(second.db, 'SELECT COUNT(*) AS n FROM coord_messages'), 'the startup prune deleted every message').toBe(0);
      const next = second.service.send(as('a'), { to: { session: 'b' }, subject: 'three', body: '' });
      expect(next.messageId, 'a new message').not.toBe(handedOut.messageId);
      expect(second.service.list({ limit: 1 })[0]?.seq, 'a number above every one handed out before the restart').toBeGreaterThan(lastSeq);
    });

    it('keeps the rate window of a sender across the restart', () => {
      const file = databaseFile();
      const first = rig(file.open());
      team(first);
      for (let index = 0; index < MESSAGES_PER_WINDOW; index += 1) first.service.send(as('a'), { to: { session: 'b' }, subject: String(index), body: '' });
      first.service.dispose();
      first.db.close();

      const second = rig(file.open(), { clock: first.clock, world: first.world, settings: first.settings });
      expect(() => second.service.send(as('a'), { to: { session: 'b' }, subject: 'more', body: '' }), 'the window is still full').toThrow(expect.objectContaining({ code: 'limit_reached' }));
    });
  });

  describe('the tables', () => {
    it('stores a message with the sender title, the address and a row per recipient', () => {
      const r = rig(databaseFile().open());
      team(r);
      const sent = r.service.send(as('a'), { to: { session: 'b' }, subject: 'hello', body: 'body' });
      const row = r.db.prepare('SELECT from_session_id, from_title, to_address, subject, body FROM coord_messages WHERE id = ?').get(sent.messageId);
      expect(row, 'the message row').toEqual({ from_session_id: 'a', from_title: 'Planner', to_address: '{"session":"b"}', subject: 'hello', body: 'body' });
      expect(r.db.prepare('SELECT session_id, state FROM coord_message_recipients WHERE message_id = ?').all(sent.messageId), 'one unread row').toEqual([{ session_id: 'b', state: 'unread' }]);
    });

    it.each(['null', '{}', '{"team":"x"}'])('shows a message whose stored address reads %s as sent to the session it went to, and delivers it', async (address) => {
      const r = rig(databaseFile().open());
      team(r);
      const damaged = r.service.send(as('a'), { to: { session: 'b' }, subject: 'one', body: 'first' });
      r.service.send(as('a'), { to: { session: 'b' }, subject: 'two', body: 'second' });
      r.db.prepare('UPDATE coord_messages SET to_address = ? WHERE id = ?').run(address, damaged.messageId);
      expect(r.service.list({ limit: 10 }).map((message) => [message.subject, message.to]), 'the list of the user').toEqual([['one', { session: 'b' }], ['two', { session: 'b' }]]);
      expect((await r.service.read(as('b'), { limit: 5, waitSeconds: 0 })).map((message) => message.body), 'the recipient').toEqual(['first', 'second']);
      r.service.sessionRemoved('b');
      expect(r.service.list({ limit: 10 })[0]?.to, 'no recipient is left').toEqual({ session: '' });
    });

    it('deletes the messages past retention with their recipient rows, and a reply to one keeps its text', async () => {
      const r = rig(databaseFile().open());
      team(r);
      const original = r.service.send(as('a'), { to: { session: 'b' }, subject: 'old', body: '' });
      await r.clock.advance(2 * 24 * 60 * 60_000);
      const reply = r.service.send(as('b'), { to: { replyTo: original.messageId }, subject: 'reply', body: 'later' });
      await r.clock.advance(6 * 24 * 60 * 60_000);
      expect(r.service.list({ limit: 10 }).map((message) => [message.messageId, message.replyTo]), 'the old message is gone and the reply lost its reference').toEqual([[reply.messageId, undefined]]);
      expect(count(r.db, 'SELECT COUNT(*) AS n FROM coord_messages'), 'one message row').toBe(1);
      expect(count(r.db, `SELECT COUNT(*) AS n FROM coord_message_recipients WHERE message_id = '${original.messageId}'`), 'no recipient row of the old message').toBe(0);
    });

    it('stores a subject and a body cut on characters, with an emoji at the end kept whole', () => {
      const r = rig(databaseFile().open());
      team(r);
      const emoji = '\u{1F600}';
      const sent = r.service.send(as('a'), { to: { session: 'b' }, subject: `${'s'.repeat(MESSAGE_SUBJECT_MAX - 1)}${emoji}tail`, body: `${'b'.repeat(MESSAGE_BODY_MAX - 1)}${emoji}tail` });
      const row = r.db.prepare('SELECT length(subject) AS subject, length(body) AS body, substr(subject, -1) AS subjectEnd, substr(body, -1) AS bodyEnd FROM coord_messages WHERE id = ?').get(sent.messageId);
      expect(row, 'the lengths in characters and the emoji at the end').toEqual({ subject: MESSAGE_SUBJECT_MAX, body: MESSAGE_BODY_MAX, subjectEnd: emoji, bodyEnd: emoji });
    });

    it('follows a shorter retention set in the profile', async () => {
      const r = rig(databaseFile().open());
      team(r);
      r.service.send(as('a'), { to: { session: 'b' }, subject: 'short', body: '' });
      await r.clock.advance(24 * 60 * 60_000 + 60_000);
      expect(r.service.list({ limit: 10 }), 'kept within seven days').toHaveLength(1);
      r.settings.messages = { ...r.settings.messages, retentionDays: 1 };
      expect(r.service.list({ limit: 10 }), 'gone after one day').toEqual([]);
    });

    it('prunes a thousand expired messages of a large table in well under a second', async () => {
      const r = rig(databaseFile().open());
      const total = 40_000;
      const expired = 1_000;
      const start = r.clock.now().getTime();
      const insertMessage = r.db.prepare('INSERT INTO coord_messages (id, seq, from_session_id, from_title, to_address, subject, body, reply_to, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const insertRecipient = r.db.prepare("INSERT INTO coord_message_recipients (message_id, session_id, state) VALUES (?, 'b', 'unread')");
      r.db.exec('BEGIN');
      for (let index = 0; index < total; index += 1) {
        const sentAt = new Date(start + (index < expired ? 0 : 3 * 24 * 60 * 60_000)).toISOString();
        insertMessage.run(`m${index}`, index + 1, 'a', 'A', '{"session":"b"}', 's', '', index === 0 ? null : `m${index - 1}`, sentAt);
        insertRecipient.run(`m${index}`);
      }
      r.db.exec('COMMIT');
      await r.clock.advance(7 * 24 * 60 * 60_000 + 60_000);
      const began = performance.now();
      const left = r.service.list({ limit: 1 });
      const took = performance.now() - began;
      expect(left, 'the newest message is left').toHaveLength(1);
      expect(count(r.db, 'SELECT COUNT(*) AS n FROM coord_messages'), 'the expired messages are gone').toBe(total - expired);
      expect(took, 'the prune and the list in milliseconds').toBeLessThan(1_000);
    });

    it('drops the rows and the mute of a removed session and keeps the messages it sent', () => {
      const r = rig(databaseFile().open());
      team(r);
      r.service.send(as('b'), { to: { session: 'a' }, subject: 'from b', body: '' });
      r.service.send(as('a'), { to: { session: 'b' }, subject: 'to b', body: '' });
      r.service.mute('b', true);
      r.service.sessionRemoved('b');
      expect(count(r.db, "SELECT COUNT(*) AS n FROM coord_message_recipients WHERE session_id = 'b'"), 'no row of b').toBe(0);
      expect(count(r.db, "SELECT COUNT(*) AS n FROM coord_muted_senders WHERE session_id = 'b'"), 'no mute of b').toBe(0);
      expect(r.service.list({ sessionId: 'b', limit: 10 }).map((message) => message.subject), 'what b sent stays for the list').toEqual(['from b']);
    });

    it('counts in the window of a later send only the recipients a stored message reached', async () => {
      const r = rig(databaseFile().open());
      team(r);
      r.world.addSwarm('sw', 'a', [{ sessionId: 'w1', agent: 'full' }, { sessionId: 'w2', agent: 'open' }]);
      for (let index = 0; index < 50; index += 1) {
        if (index > 0 && index % MESSAGES_PER_WINDOW === 0) await r.clock.advance(10 * 60_000 + 1_000);
        r.service.send(as('a'), { to: { session: 'w1' }, subject: String(index), body: '' });
      }
      await r.clock.advance(10 * 60_000 + 1_000);
      expect(r.service.send(as('a'), { to: { swarm: 'sw' }, subject: 'both', body: '' }).recipients, 'w1 is full, w2 is reached').toBe(1);
      for (let index = 0; index < MESSAGES_PER_WINDOW - 1; index += 1) r.service.send(as('a'), { to: { session: 'b' }, subject: `more ${index}`, body: '' });
      expect(() => r.service.send(as('a'), { to: { session: 'b' }, subject: 'over', body: '' }), 'the window is full after exactly its deliveries').toThrow(expect.objectContaining({ code: 'limit_reached' }));
    });

    it('unmutes a sender', () => {
      const r = rig(databaseFile().open());
      team(r);
      r.service.mute('a', true);
      r.service.mute('a', true);
      expect(count(r.db, 'SELECT COUNT(*) AS n FROM coord_muted_senders'), 'one row however often muted').toBe(1);
      r.service.mute('a', false);
      expect(r.service.send(as('a'), { to: { session: 'b' }, subject: 'again', body: '' }).recipients, 'sends again').toBe(1);
    });
  });

  describe('facts that cannot be read', () => {
    it('reads and marks the messages, untrusted, when the facts of the sender fail', async () => {
      let failing = false;
      const clock = new FakeClock();
      const world = new FakeCoordWorld(clock);
      const facts: MessageFacts = {
        isAssistant: () => false,
        session: (sessionId) => {
          if (failing) throw new Error('the tree cannot be read');
          return world.session(sessionId);
        },
        sessions: () => world.sessions(),
        swarm: (swarmId) => world.swarm(swarmId),
        isWithin: (sessionId, folderId) => world.isWithin(sessionId, folderId),
      };
      const r = rig(databaseFile().open(), { clock, world, facts });
      team(r);
      r.settings.trustedSenders = ['leaf-a'];
      r.service.send(as('a'), { to: { session: 'b' }, subject: 'kept', body: '' });
      failing = true;
      const read = await r.service.read(as('b'), { limit: 5, waitSeconds: 0 });
      expect(read.map((message) => [message.subject, message.trusted]), 'the message, not trusted').toEqual([['kept', false]]);
      expect(count(r.db, "SELECT COUNT(*) AS n FROM coord_message_recipients WHERE state = 'read'"), 'marked read once returned').toBe(1);
    });
  });

  describe('waiting reads', () => {
    it('returns a waiting read when its session is removed and when the service is disposed', async () => {
      const r = rig(databaseFile().open());
      team(r);
      const removed = r.service.read(as('b'), { limit: 5, waitSeconds: 60 });
      r.service.sessionRemoved('b');
      expect(await removed, 'empty after the removal').toEqual([]);
      const disposed = r.service.read(as('a'), { limit: 5, waitSeconds: 60 });
      r.service.dispose();
      expect(await disposed, 'empty after the dispose').toEqual([]);
      expect(r.clock.pending, 'no timer left behind').toBe(0);
    });
  });
});

it('retains assistant title and rate accounting after reopening', () => {
  const file = databaseFile(); const first = rig(file.open());
  first.world.add('assistant'); first.world.add('recipient'); first.world.assistants.add('assistant');
  const caller = { kind: 'mcp', sessionId: 'assistant', folderId: 'folder' } as const;
  for (let i = 0; i < MESSAGES_PER_WINDOW; i++) first.service.send(caller, { to: { session: 'recipient' }, subject: 's', body: 'b' });
  first.service.dispose(); first.db.close();
  const second = rig(file.open(), first);
  expect(second.service.list({ limit: 100 }).every(row => row.fromTitle === 'Assistant'), 'fixed title survives reopen').toBe(true);
  expect(() => second.service.send(caller, { to: { session: 'recipient' }, subject: 's', body: 'b' }), 'rate persists').toThrow();
});

it('keeps assistant mutes across removal and database reopening', () => {
  const file = databaseFile(); const first = rig(file.open());
  first.world.add('old'); first.world.add('recipient'); first.world.assistants.add('old');
  const as = (sessionId: string) => ({ kind: 'mcp', sessionId, folderId: 'folder' } as const);
  first.service.send(as('old'), { to: { session: 'recipient' }, subject: 's', body: 'b' });
  first.service.mute('old', true); first.service.sessionRemoved('old');
  first.service.dispose(); first.db.close();
  const second = rig(file.open(), { world: first.world });
  second.world.add('new'); second.world.assistants.add('new');
  expect(second.service.mutedSenders(), 'old and new assistant share persisted mute').toEqual(['old', 'new']);
  expect(second.service.mutedAssistant(), 'the stored mute names the old assistant').toBe('old');
  expect(() => second.service.send(as('new'), { to: { session: 'recipient' }, subject: 's', body: 'b' }), 'restart retains mute').toThrow('the user muted your messages');
  expect(() => second.service.deliverGranted('new', 'recipient', { messageId: 'held', subject: 's', body: 'b' }), 'restart mute covers grants').toThrow('the user muted your messages');
  second.service.mute('new', true); second.service.mute('new', false);
  expect(second.service.mutedSenders(), 'unmute clears persisted assistant rows').toEqual([]);
  for (const id of ['old', 'new']) expect(second.service.send(as(id), { to: { session: 'recipient' }, subject: 's', body: 'b' }).recipients, `${id} can send`).toBe(1);
});
