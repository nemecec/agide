import { transaction } from '../../store/Store';
import { messageRelation } from '../rules';
import { randomUUID } from 'node:crypto';
import type { Caller } from '../../commands/types';
import type { Unsubscribe } from '../../events/EventBus';
import { cleanLine, cleanText } from '../../inbox/text';
import type { SessionId } from '../../session/types';
import type { Database } from '../../store/Store';
import type { InMemoryMessageServiceDeps } from '../InMemoryMessageService';
import { messageAddressSchema } from '../schemas';
import { storedJson } from '../storedJson';
import {
  CoordError,
  MESSAGE_BODY_MAX,
  MESSAGE_READ_MAX,
  MESSAGE_SUBJECT_MAX,
  MESSAGE_WINDOW_MINUTES,
  MESSAGES_PER_WINDOW,
  UNREAD_PER_RECIPIENT,
  WAIT_SECONDS_MAX,
  type CoordEvent,
  type GrantedMessage,
  type GrantedOutcome,
  type MessageAddress,
  type MessageRecord,
  type MessageSessionFacts,
  type MessageSendInput,
  type MessageSendResult,
  type MessageService,
  type MessageView,
  type PeerView,
  type RecipientOutcome,
} from '../types';
import { MessageNotices } from './MessageNotices';
import { addressedRecipients, NO_REACH_GRANTS, peerRelation, type ScopeRule } from './scope';
import { alreadyHandled, cutToCodePoints, storedInstant } from './text';

export type SqliteMessageServiceDeps = InMemoryMessageServiceDeps & { readonly db: Database };

type Mcp = Caller & { kind: 'mcp' };

interface MessageRow {
  id: string;
  seq: number;
  from_session_id: string;
  from_title: string;
  to_address: string;
  subject: string;
  body: string;
  reply_to: string | null;
  sent_at: string;
}

const MINUTE_MS = 60_000;
const COLUMNS = 'm.id, m.seq, m.from_session_id, m.from_title, m.to_address, m.subject, m.body, m.reply_to, m.sent_at';

/**
 * The message service over the tables of migration 1 of module `coord` (0050 sections 5.5 to 5.7). Messages are stored with a row
 * per recipient (`unread`, `read`, or `dropped` when the recipient's unread messages were at the cap) and the muted senders, so
 * both outlive a restart of the app. The scope table of `rules.ts` is checked per recipient at send; the rate window counts the
 * deliveries of the sender's stored messages, so it outlives a restart too. Retention deletes messages by age before every read
 * of the tables, so only unread messages inside retention count against the cap. The notice of `MessageNotices`, the waits of
 * `message_read` and the listeners live in memory; at the start a notice is queued for every session with unread messages, which
 * the planner types at the session's first idle.
 */
export class SqliteMessageService implements MessageService {
  private readonly db: Database;
  private readonly notices: MessageNotices;
  private readonly readers = new Map<SessionId, Set<() => void>>();
  private readonly listeners = new Set<(event: CoordEvent) => void>();
  private lastSeq = 0;
  private disposed = false;

  constructor(private readonly deps: SqliteMessageServiceDeps) {
    this.db = deps.db;
    this.notices = new MessageNotices({ clock: deps.clock, delivery: deps.delivery, unreadCount: (sessionId) => this.unreadCount(sessionId) });
    this.lastSeq = this.storedSeq();
    this.prune();
    const waiting = this.db.prepare("SELECT DISTINCT session_id FROM coord_message_recipients WHERE state = 'unread' ORDER BY session_id").all() as { session_id: string }[];
    for (const row of waiting) this.notices.notify(row.session_id);
  }

  peers(caller: Mcp): readonly PeerView[] {
    const { facts } = this.deps;
    return facts.sessions().flatMap((sessionId) => {
      const relation = peerRelation(this.scopeRule(), caller, sessionId);
      const session = facts.session(sessionId);
      if (relation === undefined || session === undefined) return [];
      return [{ sessionId, title: cleanLine(session.title), status: session.status, relation, ...(session.swarm === undefined ? {} : { swarm: session.swarm }) }];
    });
  }

  send(caller: Mcp, input: MessageSendInput): MessageSendResult {
    const sender = this.senderOf(caller.sessionId);
    const subject = cutToCodePoints(cleanLine(input.subject), MESSAGE_SUBJECT_MAX);
    if (subject === '') throw new CoordError('invalid_input', 'the subject is empty');
    this.prune();
    const { inScope, needsAccess, outOfScope } = addressedRecipients(this.scopeRule(), caller, input.to, (messageId) => this.senderOfReceived(caller.sessionId, messageId));
    const results = inScope.map((sessionId) => ({
      sessionId,
      outcome: (needsAccess.has(sessionId) ? 'access_pending' : this.unreadCount(sessionId) >= UNREAD_PER_RECIPIENT ? 'limit_reached' : 'delivered') as RecipientOutcome,
    }));
    const open = results.filter((result) => result.outcome === 'delivered').map((result) => result.sessionId);
    const messageId = `msg_${randomUUID()}`;
    if (open.length === 0) {
      if (results.some((result) => result.outcome === 'access_pending')) return { messageId, recipients: 0, results, outOfScope };
      throw new CoordError('limit_reached', `the recipients have ${UNREAD_PER_RECIPIENT} unread messages; wait until they read them`);
    }
    const now = this.deps.clock.now();
    const used = this.deliveriesSince(caller.sessionId, new Date(now.getTime() - MESSAGE_WINDOW_MINUTES * MINUTE_MS));
    if (used + open.length > MESSAGES_PER_WINDOW) {
      throw new CoordError('limit_reached', `you may send ${MESSAGES_PER_WINDOW} deliveries in ${MESSAGE_WINDOW_MINUTES} minutes; ${Math.max(0, MESSAGES_PER_WINDOW - used)} remain`);
    }
    const record = this.recordOf(messageId, caller.sessionId, sender, input.to, subject, input.body, now);
    this.store(record, results.filter((result) => result.outcome !== 'access_pending'));
    this.reached(open);
    this.emit({ type: 'coord.message_sent', messageId: record.messageId, recipients: open.length });
    return { messageId: record.messageId, recipients: open.length, results, outOfScope };
  }

  deliverGranted(senderId: SessionId, recipientId: SessionId, message: GrantedMessage): GrantedOutcome {
    const sender = this.senderOf(senderId);
    if (this.deps.facts.session(recipientId) === undefined) throw new CoordError('not_found', 'the recipient is gone');
    if (this.deps.facts.isAssistant(recipientId)) throw new CoordError('refused', 'that session takes no messages');
    if (this.deps.facts.isAssistant(senderId) && messageRelation(this.deps.facts, senderId, '', recipientId, this.scopeRule().reach) === undefined) throw new CoordError('refused', 'that session takes no messages');
    this.prune();
    const stored = this.db.prepare('SELECT from_session_id FROM coord_messages WHERE id = ?').get(message.messageId) as { from_session_id: string } | undefined;
    if (stored !== undefined && stored.from_session_id !== senderId) throw new CoordError('refused', 'that message belongs to another sender');
    const held = this.db.prepare('SELECT state FROM coord_message_recipients WHERE message_id = ? AND session_id = ?').get(message.messageId, recipientId) as { state: string } | undefined;
    if (held !== undefined) throw new CoordError('refused', alreadyHandled(held.state));
    if (this.unreadCount(recipientId) >= UNREAD_PER_RECIPIENT) return 'limit_reached';
    const now = this.deps.clock.now();
    if (this.deliveriesSince(senderId, new Date(now.getTime() - MESSAGE_WINDOW_MINUTES * MINUTE_MS)) >= MESSAGES_PER_WINDOW) return 'limit_reached';
    if (stored === undefined) {
      const subject = cutToCodePoints(cleanLine(message.subject), MESSAGE_SUBJECT_MAX);
      this.store(this.recordOf(message.messageId, senderId, sender, { session: recipientId }, subject, message.body, now), [{ sessionId: recipientId, outcome: 'delivered' }]);
    } else {
      this.db.prepare("INSERT INTO coord_message_recipients (message_id, session_id, state) VALUES (?, ?, 'unread')").run(message.messageId, recipientId);
    }
    this.reached([recipientId]);
    this.emit({ type: 'coord.message_sent', messageId: message.messageId, recipients: 1 });
    return 'delivered';
  }

  async read(caller: Mcp, input: { readonly limit: number; readonly waitSeconds: number }, signal?: AbortSignal): Promise<readonly MessageView[]> {
    const cancelled = (): boolean => this.disposed || signal?.aborted === true;
    if (cancelled()) return [];
    this.prune();
    const waitSeconds = Math.max(0, Math.min(input.waitSeconds, WAIT_SECONDS_MAX));
    if (this.unreadCount(caller.sessionId) === 0 && waitSeconds > 0) await this.waitForMessage(caller.sessionId, waitSeconds * 1000, signal);
    // A cancelled call drops its result, so it must not mark messages as read.
    if (cancelled()) return [];
    this.prune();
    const limit = Math.max(1, Math.min(input.limit, MESSAGE_READ_MAX));
    const rows = this.db
      .prepare(`SELECT ${COLUMNS} FROM coord_messages m JOIN coord_message_recipients r ON r.message_id = m.id WHERE r.session_id = ? AND r.state = 'unread' ORDER BY m.seq LIMIT ?`)
      .all(caller.sessionId, limit) as unknown as MessageRow[];
    const trusted = this.trustOf(rows.map((row) => row.from_session_id));
    const readAt = this.deps.clock.now().toISOString();
    const mark = this.db.prepare("UPDATE coord_message_recipients SET state = 'read', read_at = ? WHERE message_id = ? AND session_id = ?");
    this.transaction(() => {
      for (const row of rows) mark.run(readAt, row.id, caller.sessionId);
    });
    if (this.unreadCount(caller.sessionId) === 0) this.notices.cancel(caller.sessionId);
    else this.notices.notify(caller.sessionId);
    return rows.map((row) => ({ ...this.stored(row), trusted: trusted.get(row.from_session_id) === true }));
  }

  list(query: { readonly sessionId?: SessionId; readonly since?: string; readonly limit: number }): readonly MessageRecord[] {
    this.prune();
    const where: string[] = [];
    const params: string[] = [];
    if (query.since !== undefined) {
      where.push('m.sent_at >= ?');
      params.push(storedInstant(query.since));
    }
    if (query.sessionId !== undefined) {
      where.push('(m.from_session_id = ? OR EXISTS (SELECT 1 FROM coord_message_recipients r WHERE r.message_id = m.id AND r.session_id = ?))');
      params.push(query.sessionId, query.sessionId);
    }
    const sql = `SELECT ${COLUMNS} FROM coord_messages m ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY m.seq DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, Math.max(0, query.limit)) as unknown as MessageRow[];
    return rows.reverse().map((row) => this.stored(row));
  }

  mute(sessionId: SessionId, muted: boolean): void {
    if (muted) this.db.prepare('INSERT OR IGNORE INTO coord_muted_senders (session_id, created_at) VALUES (?, ?)').run(sessionId, this.deps.clock.now().toISOString());
    else if (this.deps.facts.isAssistant(sessionId)) {
      for (const id of this.storedMutes()) if (this.deps.facts.isAssistant(id)) this.db.prepare('DELETE FROM coord_muted_senders WHERE session_id = ?').run(id);
    } else this.db.prepare('DELETE FROM coord_muted_senders WHERE session_id = ?').run(sessionId);
  }

  mutedSenders(): readonly SessionId[] {
    const ids = new Set(this.storedMutes());
    if (this.mutedAssistant() !== undefined) {
      const senders = this.db.prepare('SELECT DISTINCT from_session_id FROM coord_messages').all() as { from_session_id: string }[];
      for (const id of [...this.knownSessions(), ...senders.map(row => row.from_session_id)]) {
        if (this.deps.facts.isAssistant(id)) ids.add(id);
      }
    }
    return [...ids];
  }

  mutedAssistant(): SessionId | undefined {
    return this.storedMutes().find(id => this.deps.facts.isAssistant(id));
  }

  /** None while the facts cannot be read, so that the user's list answers all the same. */
  private knownSessions(): readonly SessionId[] {
    try {
      return this.deps.facts.sessions();
    } catch {
      return [];
    }
  }

  private storedMutes(): readonly SessionId[] {
    return (this.db.prepare('SELECT session_id FROM coord_muted_senders ORDER BY rowid').all() as { session_id: string }[]).map((row) => row.session_id);
  }

  /** The session's deliveries and ordinary mute go; assistant mutes and sent messages stay. */
  sessionRemoved(sessionId: SessionId): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM coord_message_recipients WHERE session_id = ?').run(sessionId);
      if (!this.deps.facts.isAssistant(sessionId)) this.db.prepare('DELETE FROM coord_muted_senders WHERE session_id = ?').run(sessionId);
    });
    this.notices.forget(sessionId);
    this.wake(sessionId);
  }

  /** `coord.message_sent` for each send; no text. */
  subscribe(listener: (event: CoordEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.notices.dispose();
    for (const sessionId of [...this.readers.keys()]) this.wake(sessionId);
  }

  private scopeRule(): ScopeRule {
    return { facts: this.deps.facts, reach: this.deps.settings().swarmMayMessageStartedTasks, grants: this.deps.reach ?? NO_REACH_GRANTS };
  }

  /** The sender's facts, after the checks every delivery makes: the app runs, messages are on, the user did not mute the sender. */
  private senderOf(sessionId: SessionId): MessageSessionFacts {
    if (this.disposed) throw new CoordError('refused', 'the app is stopping');
    if (!this.deps.settings().messages.enabled) throw new CoordError('refused', 'messages between sessions are off in this profile');
    if (this.isMuted(sessionId)) throw new CoordError('refused', 'the user muted your messages');
    const sender = this.deps.facts.session(sessionId);
    if (sender === undefined) throw new CoordError('not_found', 'your session is not known');
    return sender;
  }

  private recordOf(messageId: string, senderId: SessionId, sender: MessageSessionFacts, to: MessageAddress, subject: string, body: string, now: Date): MessageRecord {
    return {
      messageId,
      seq: this.nextSeq(),
      fromSessionId: senderId,
      fromTitle: this.deps.facts.isAssistant(senderId) ? 'Assistant' : cutToCodePoints(cleanLine(sender.title) || senderId, MESSAGE_SUBJECT_MAX),
      to,
      subject,
      body: cutToCodePoints(cleanText(body), MESSAGE_BODY_MAX),
      ...('replyTo' in to ? { replyTo: to.replyTo } : {}),
      sentAt: now.toISOString(),
    };
  }

  /** The recipients got a message: their notice and their waiting reads. */
  private reached(recipients: readonly SessionId[]): void {
    for (const sessionId of recipients) {
      this.notices.notify(sessionId);
      this.wake(sessionId);
    }
  }

  /** Whether each sender's leaf is a trusted sender; a sender whose facts cannot be read is not trusted, and the read goes on. */
  private trustOf(senders: readonly SessionId[]): ReadonlyMap<SessionId, boolean> {
    const leaves = new Set(this.deps.settings().trustedSenders);
    const trusted = new Map<SessionId, boolean>();
    for (const sender of new Set(senders)) {
      if (this.deps.facts.isAssistant(sender)) { trusted.set(sender, false); continue; }
      let leafId: string | undefined;
      try {
        leafId = this.deps.facts.session(sender)?.leafId;
      } catch {
        leafId = undefined;
      }
      trusted.set(sender, leafId !== undefined && leaves.has(leafId));
    }
    return trusted;
  }

  private isMuted(sessionId: SessionId): boolean {
    return this.db.prepare('SELECT 1 FROM coord_muted_senders WHERE session_id = ?').get(sessionId) !== undefined
      || (this.deps.facts.isAssistant(sessionId) && this.storedMutes().some(id => this.deps.facts.isAssistant(id)));
  }

  /** The sender of a message that reached the caller; a recipient left out at the cap received nothing. */
  private senderOfReceived(sessionId: SessionId, messageId: string): SessionId | undefined {
    const row = this.db
      .prepare("SELECT m.from_session_id FROM coord_messages m JOIN coord_message_recipients r ON r.message_id = m.id WHERE m.id = ? AND r.session_id = ? AND r.state != 'dropped'")
      .get(messageId, sessionId) as { from_session_id: string } | undefined;
    return row?.from_session_id;
  }

  unreadCount(sessionId: SessionId): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM coord_message_recipients WHERE session_id = ? AND state = 'unread'").get(sessionId) as { n: number };
    return row.n;
  }

  /**
   * The recipients the sender's messages sent after the time reached; recipients left out at the cap do not count. Messages
   * stamped later than now, after the clock stepped back, still count.
   */
  private deliveriesSince(sessionId: SessionId, since: Date): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM coord_messages m JOIN coord_message_recipients r ON r.message_id = m.id WHERE m.from_session_id = ? AND m.sent_at > ? AND r.state != 'dropped'")
      .get(sessionId, since.toISOString()) as { n: number };
    return row.n;
  }

  /**
   * One increasing order over the profile. The largest stored `seq` is read at the start, before the startup prune, and the
   * count goes on in memory, so retention never makes a number come back while the process runs or at the next start. Only
   * when retention emptied the table in an earlier run does the order start again at 1.
   */
  private nextSeq(): number {
    return this.lastSeq + 1;
  }

  private storedSeq(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM coord_messages').get() as { seq: number }).seq;
  }

  private store(record: MessageRecord, results: readonly { readonly sessionId: SessionId; readonly outcome: RecipientOutcome }[]): void {
    const insertRecipient = this.db.prepare('INSERT INTO coord_message_recipients (message_id, session_id, state) VALUES (?, ?, ?)');
    this.transaction(() => {
      this.db
        .prepare('INSERT INTO coord_messages (id, seq, from_session_id, from_title, to_address, subject, body, reply_to, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(record.messageId, record.seq, record.fromSessionId, record.fromTitle, JSON.stringify(record.to), record.subject, record.body, record.replyTo ?? null, record.sentAt);
      for (const result of results) insertRecipient.run(record.messageId, result.sessionId, result.outcome === 'delivered' ? 'unread' : 'dropped');
    });
    this.lastSeq = record.seq;
  }

  /** Messages older than `coord.messages.retentionDays` go, with their recipient rows; a reply keeps its text and loses the reference. */
  private prune(): void {
    const cutoff = new Date(this.deps.clock.now().getTime() - this.deps.settings().messages.retentionDays * 24 * 60 * MINUTE_MS).toISOString();
    this.db.prepare('DELETE FROM coord_messages WHERE sent_at < ?').run(cutoff);
  }

  /** A stored message. One whose address cannot be read is shown as sent to the first session it went to. */
  private stored(row: MessageRow): MessageRecord {
    const to = storedJson(messageAddressSchema, row.to_address) as MessageAddress | undefined;
    if (to !== undefined) return toRecord(row, to);
    const first = this.db.prepare('SELECT session_id FROM coord_message_recipients WHERE message_id = ? ORDER BY rowid').get(row.id) as { session_id: string } | undefined;
    return toRecord(row, { session: first?.session_id ?? '' });
  }

  private waitForMessage(sessionId: SessionId, ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
      const readers = this.readers.get(sessionId) ?? new Set<() => void>();
      this.readers.set(sessionId, readers);
      const cancel = this.deps.clock.setTimer(ms, () => done());
      const onAbort = (): void => done();
      const done = (): void => {
        cancel();
        signal?.removeEventListener('abort', onAbort);
        readers.delete(done);
        if (readers.size === 0) this.readers.delete(sessionId);
        resolve();
      };
      readers.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private wake(sessionId: SessionId): void {
    for (const done of [...(this.readers.get(sessionId) ?? [])]) done();
  }

  private transaction(work: () => void): void {
    return transaction(this.db, work, 'deferred');
  }

  private emit(event: CoordEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function toRecord(row: MessageRow, to: MessageAddress): MessageRecord {
  return {
    messageId: row.id,
    seq: row.seq,
    fromSessionId: row.from_session_id,
    fromTitle: row.from_title,
    to,
    subject: row.subject,
    body: row.body,
    ...(row.reply_to === null ? {} : { replyTo: row.reply_to }),
    sentAt: row.sent_at,
  };
}
