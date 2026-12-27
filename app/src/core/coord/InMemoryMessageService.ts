import { messageRelation } from './rules';
import { randomUUID } from 'node:crypto';
import type { Caller } from '../commands/types';
import type { Unsubscribe } from '../events/EventBus';
import type { NoticeDelivery } from '../inbox/delivery/types';
import { cleanLine, cleanText } from '../inbox/text';
import type { SessionId } from '../session/types';
import { addressedRecipients, NO_REACH_GRANTS, peerRelation, type ScopeRule } from './messages/scope';
import { alreadyHandled, cutToCodePoints, storedInstant } from './messages/text';
import type { CoordSettings } from './settings';
import {
  CoordError,
  MESSAGE_BODY_MAX,
  MESSAGE_LINES,
  MESSAGE_NOTICE_MINUTES,
  MESSAGE_READ_MAX,
  MESSAGE_SUBJECT_MAX,
  MESSAGE_WINDOW_MINUTES,
  MESSAGES_PER_WINDOW,
  UNREAD_PER_RECIPIENT,
  WAIT_SECONDS_MAX,
  messageRecordId,
  type CoordClock,
  type CoordEvent,
  type GrantedMessage,
  type GrantedOutcome,
  type MessageFacts,
  type MessageReachGrants,
  type MessageRecord,
  type MessageSessionFacts,
  type MessageSendInput,
  type MessageSendResult,
  type RecipientOutcome,
  type MessageService,
  type MessageView,
  type PeerView,
} from './types';

export interface InMemoryMessageServiceDeps {
  readonly clock: CoordClock;
  readonly settings: () => CoordSettings;
  readonly facts: MessageFacts;
  readonly delivery: NoticeDelivery;
  /** The user's grants of `message.reach`; without it no pair is granted. */
  readonly reach?: MessageReachGrants;
}

type Mcp = Caller & { kind: 'mcp' };

interface Delivery {
  state: 'unread' | 'read' | 'dropped';
  readAt?: string;
}

interface NoticeState {
  queued: boolean;
  lastDeliveredAt?: number;
  cancelDeferred?: () => void;
}

const MINUTE_MS = 60_000;

/**
 * The message rules of 0050 section 5.5 in memory: the scope table checked per recipient at send, replies to a received message,
 * swarm addresses, the limits and the unread cap, one order by `seq`, read marks, the wait of `message_read`, mute, retention,
 * the trust flag of amendment 1, and one coalesced notice per session at most every `MESSAGE_NOTICE_MINUTES`. The SQLite service
 * of w-messages passes the same suite.
 */
export class InMemoryMessageService implements MessageService {
  private readonly messages: MessageRecord[] = [];
  private readonly deliveries = new Map<string, Map<SessionId, Delivery>>();
  private readonly muted = new Set<SessionId>();
  private readonly notices = new Map<SessionId, NoticeState>();
  private readonly readers = new Map<SessionId, Set<() => void>>();
  private readonly listeners = new Set<(event: CoordEvent) => void>();
  private seq = 0;
  private disposed = false;

  constructor(private readonly deps: InMemoryMessageServiceDeps) {}

  peers(caller: Mcp): readonly PeerView[] {
    return this.deps.facts.sessions().flatMap((sessionId) => {
      const relation = peerRelation(this.scopeRule(), caller, sessionId);
      const facts = this.deps.facts.session(sessionId);
      if (relation === undefined || facts === undefined) return [];
      return [{ sessionId, title: cleanLine(facts.title), status: facts.status, relation, ...(facts.swarm === undefined ? {} : { swarm: facts.swarm }) }];
    });
  }

  send(caller: Mcp, input: MessageSendInput): MessageSendResult {
    const sender = this.senderOf(caller.sessionId);
    const subject = cutToCodePoints(cleanLine(input.subject), MESSAGE_SUBJECT_MAX);
    if (subject === '') throw new CoordError('invalid_input', 'the subject is empty');
    // Only messages inside retention count against the unread cap.
    this.prune();
    const { inScope, needsAccess, outOfScope } = addressedRecipients(this.scopeRule(), caller, input.to, (messageId) => this.senderOfReceived(caller.sessionId, messageId));
    const results = inScope.map((sessionId) => ({
      sessionId,
      outcome: (needsAccess.has(sessionId) ? 'access_pending' : this.unread(sessionId).length >= UNREAD_PER_RECIPIENT ? 'limit_reached' : 'delivered') as RecipientOutcome,
    }));
    const open = results.filter((result) => result.outcome === 'delivered').map((result) => result.sessionId);
    const messageId = `msg_${randomUUID()}`;
    if (open.length === 0) {
      if (results.some((result) => result.outcome === 'access_pending')) return { messageId, recipients: 0, results, outOfScope };
      throw new CoordError('limit_reached', `the recipients have ${UNREAD_PER_RECIPIENT} unread messages; wait until they read them`);
    }
    const now = this.deps.clock.now();
    const used = this.deliveriesSince(caller.sessionId, new Date(now.getTime() - MESSAGE_WINDOW_MINUTES * MINUTE_MS).toISOString());
    if (used + open.length > MESSAGES_PER_WINDOW) {
      throw new CoordError('limit_reached', `you may send ${MESSAGES_PER_WINDOW} deliveries in ${MESSAGE_WINDOW_MINUTES} minutes; ${Math.max(0, MESSAGES_PER_WINDOW - used)} remain`);
    }
    const record = this.recordOf(messageId, caller.sessionId, sender, input.to, subject, input.body, now);
    this.messages.push(record);
    this.deliveries.set(record.messageId, new Map(results.filter((result) => result.outcome !== 'access_pending').map((result) => [result.sessionId, { state: result.outcome === 'delivered' ? 'unread' : 'dropped' }])));
    this.reached(open);
    this.emit({ type: 'coord.message_sent', messageId: record.messageId, recipients: open.length });
    return { messageId: record.messageId, recipients: open.length, results, outOfScope };
  }

  deliverGranted(senderId: SessionId, recipientId: SessionId, message: GrantedMessage): GrantedOutcome {
    const sender = this.senderOf(senderId);
    const recipient = this.deps.facts.session(recipientId);
    if (recipient === undefined) throw new CoordError('not_found', 'the recipient is gone');
    if (this.deps.facts.isAssistant(recipientId)) throw new CoordError('refused', 'that session takes no messages');
    if (this.deps.facts.isAssistant(senderId) && messageRelation(this.deps.facts, senderId, '', recipientId, this.scopeRule().reach) === undefined) throw new CoordError('refused', 'that session takes no messages');
    this.prune();
    const stored = this.messages.find((record) => record.messageId === message.messageId);
    if (stored !== undefined && stored.fromSessionId !== senderId) throw new CoordError('refused', 'that message belongs to another sender');
    const held = this.deliveries.get(message.messageId)?.get(recipientId);
    if (held !== undefined) throw new CoordError('refused', alreadyHandled(held.state));
    if (this.unread(recipientId).length >= UNREAD_PER_RECIPIENT) return 'limit_reached';
    const now = this.deps.clock.now();
    if (this.deliveriesSince(senderId, new Date(now.getTime() - MESSAGE_WINDOW_MINUTES * MINUTE_MS).toISOString()) >= MESSAGES_PER_WINDOW) return 'limit_reached';
    const subject = cutToCodePoints(cleanLine(message.subject), MESSAGE_SUBJECT_MAX);
    if (stored === undefined) {
      const record = this.recordOf(message.messageId, senderId, sender, { session: recipientId }, subject, message.body, now);
      this.messages.push(record);
      this.deliveries.set(record.messageId, new Map([[recipientId, { state: 'unread' }]]));
    } else {
      this.deliveries.get(stored.messageId)?.set(recipientId, { state: 'unread' });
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
    if (this.unread(caller.sessionId).length === 0 && waitSeconds > 0) await this.waitForMessage(caller.sessionId, waitSeconds * 1000, signal);
    // A cancelled call drops its result, so it must not mark messages as read.
    if (cancelled()) return [];
    const limit = Math.max(1, Math.min(input.limit, MESSAGE_READ_MAX));
    const taken = this.unread(caller.sessionId).slice(0, limit);
    const readAt = this.deps.clock.now().toISOString();
    for (const record of taken) {
      const delivery = this.deliveries.get(record.messageId)?.get(caller.sessionId);
      if (delivery !== undefined) {
        delivery.state = 'read';
        delivery.readAt = readAt;
      }
    }
    if (this.unread(caller.sessionId).length === 0) this.cancelNotice(caller.sessionId);
    else this.notify(caller.sessionId);
    const trusted = new Set(this.deps.settings().trustedSenders);
    return taken.map((record) => {
      const leafId = this.deps.facts.session(record.fromSessionId)?.leafId;
      return { ...record, trusted: !this.deps.facts.isAssistant(record.fromSessionId) && leafId !== undefined && trusted.has(leafId) };
    });
  }

  list(query: { readonly sessionId?: SessionId; readonly since?: string; readonly limit: number }): readonly MessageRecord[] {
    this.prune();
    const since = query.since === undefined ? undefined : storedInstant(query.since);
    const matching = this.messages.filter((record) => {
      if (since !== undefined && record.sentAt < since) return false;
      if (query.sessionId === undefined) return true;
      return record.fromSessionId === query.sessionId || this.deliveries.get(record.messageId)?.has(query.sessionId) === true;
    });
    return matching.slice(Math.max(0, matching.length - query.limit));
  }

  mute(sessionId: SessionId, muted: boolean): void {
    if (muted) this.muted.add(sessionId);
    else if (this.deps.facts.isAssistant(sessionId)) {
      for (const id of this.muted) if (this.deps.facts.isAssistant(id)) this.muted.delete(id);
    } else this.muted.delete(sessionId);
  }

  mutedSenders(): readonly SessionId[] {
    const ids = new Set(this.muted);
    if (this.mutedAssistant() !== undefined) {
      for (const id of [...this.knownSessions(), ...this.messages.map(message => message.fromSessionId)]) {
        if (this.deps.facts.isAssistant(id)) ids.add(id);
      }
    }
    return [...ids];
  }

  mutedAssistant(): SessionId | undefined {
    return [...this.muted].find(id => this.deps.facts.isAssistant(id));
  }

  /** None while the facts cannot be read, so that the user's list answers all the same. */
  private knownSessions(): readonly SessionId[] {
    try {
      return this.deps.facts.sessions();
    } catch {
      return [];
    }
  }

  sessionRemoved(sessionId: SessionId): void {
    if (!this.deps.facts.isAssistant(sessionId)) this.muted.delete(sessionId);
    for (const deliveries of this.deliveries.values()) deliveries.delete(sessionId);
    this.cancelNotice(sessionId);
    this.notices.delete(sessionId);
    for (const wake of [...(this.readers.get(sessionId) ?? [])]) wake();
  }

  /** `coord.message_sent` for each send; no text. */
  subscribe(listener: (event: CoordEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.notices.values()) state.cancelDeferred?.();
    for (const readers of this.readers.values()) for (const wake of [...readers]) wake();
  }

  private scopeRule(): ScopeRule {
    return { facts: this.deps.facts, reach: this.deps.settings().swarmMayMessageStartedTasks, grants: this.deps.reach ?? NO_REACH_GRANTS };
  }

  /** The sender's facts, after the checks every delivery makes: the app runs, messages are on, the user did not mute the sender. */
  private senderOf(sessionId: SessionId): MessageSessionFacts {
    if (this.disposed) throw new CoordError('refused', 'the app is stopping');
    if (!this.deps.settings().messages.enabled) throw new CoordError('refused', 'messages between sessions are off in this profile');
    if (this.muted.has(sessionId) || (this.deps.facts.isAssistant(sessionId) && [...this.muted].some(id => this.deps.facts.isAssistant(id)))) throw new CoordError('refused', 'the user muted your messages');
    const sender = this.deps.facts.session(sessionId);
    if (sender === undefined) throw new CoordError('not_found', 'your session is not known');
    return sender;
  }

  /** The sender of a message that reached the caller; a recipient left out at the cap received nothing. */
  private senderOfReceived(sessionId: SessionId, messageId: string): SessionId | undefined {
    const original = this.messages.find((record) => record.messageId === messageId);
    const delivery = original === undefined ? undefined : this.deliveries.get(original.messageId)?.get(sessionId);
    return delivery === undefined || delivery.state === 'dropped' ? undefined : original?.fromSessionId;
  }

  private recordOf(messageId: string, senderId: SessionId, sender: MessageSessionFacts, to: MessageSendInput['to'], subject: string, body: string, now: Date): MessageRecord {
    this.seq += 1;
    return {
      messageId,
      seq: this.seq,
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
      this.notify(sessionId);
      for (const wake of [...(this.readers.get(sessionId) ?? [])]) wake();
    }
  }

  private unread(sessionId: SessionId): MessageRecord[] {
    return this.messages.filter((record) => this.deliveries.get(record.messageId)?.get(sessionId)?.state === 'unread');
  }

  /**
   * The recipients the sender's messages sent after the time reached; recipients left out at the cap do not count. Messages
   * stamped later than now, after the clock stepped back, still count.
   */
  private deliveriesSince(sessionId: SessionId, since: string): number {
    let count = 0;
    for (const record of this.messages) {
      if (record.fromSessionId !== sessionId || record.sentAt <= since) continue;
      for (const delivery of this.deliveries.get(record.messageId)?.values() ?? []) if (delivery.state !== 'dropped') count += 1;
    }
    return count;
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
        resolve();
      };
      readers.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  unreadCount(sessionId: SessionId): number {
    return this.unread(sessionId).length;
  }

  /**
   * One notice record per session: a queued notice is replaced, and after a delivered notice the next waits until
   * `MESSAGE_NOTICE_MINUTES` have passed, so senders cannot start turns of an idle session at their own rate.
   */
  private notify(sessionId: SessionId): void {
    const state = this.notices.get(sessionId) ?? { queued: false };
    this.notices.set(sessionId, state);
    const now = this.deps.clock.now().getTime();
    if (!state.queued && state.lastDeliveredAt !== undefined && now - state.lastDeliveredAt < MESSAGE_NOTICE_MINUTES * MINUTE_MS) {
      // A clock that stepped back would otherwise defer the notice by the length of the step.
      const delay = Math.min(MESSAGE_NOTICE_MINUTES * MINUTE_MS, state.lastDeliveredAt + MESSAGE_NOTICE_MINUTES * MINUTE_MS - now);
      state.cancelDeferred ??= this.deps.clock.setTimer(delay, () => {
        delete state.cancelDeferred;
        if (this.unread(sessionId).length > 0) this.enqueueNotice(sessionId, state);
      });
      return;
    }
    this.enqueueNotice(sessionId, state);
  }

  private enqueueNotice(sessionId: SessionId, state: NoticeState): void {
    state.cancelDeferred?.();
    delete state.cancelDeferred;
    if (this.unreadCount(sessionId) === 0) return;
    state.queued = true;
    this.deps.delivery.enqueue({
      recordId: messageRecordId(sessionId),
      source: 'coord',
      sessionId,
      ...MESSAGE_LINES,
      onDelivered: (kind) => {
        state.queued = false;
        if (kind !== 'failed') state.lastDeliveredAt = this.deps.clock.now().getTime();
        else state.cancelDeferred ??= this.deps.clock.setTimer(MESSAGE_NOTICE_MINUTES * MINUTE_MS, () => {
          delete state.cancelDeferred;
          this.enqueueNotice(sessionId, state);
        });
      },
    });
  }

  private cancelNotice(sessionId: SessionId): void {
    this.deps.delivery.cancel(messageRecordId(sessionId));
    const state = this.notices.get(sessionId);
    if (state === undefined) return;
    state.queued = false;
    state.cancelDeferred?.();
    delete state.cancelDeferred;
  }

  /** Messages older than `coord.messages.retentionDays` go with their deliveries; a reply to one keeps its text and loses `replyTo`. */
  private prune(): void {
    const cutoff = new Date(this.deps.clock.now().getTime() - this.deps.settings().messages.retentionDays * 24 * 60 * MINUTE_MS).toISOString();
    const gone = new Set<string>();
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const record = this.messages[index];
      if (record !== undefined && record.sentAt < cutoff) {
        this.messages.splice(index, 1);
        this.deliveries.delete(record.messageId);
        gone.add(record.messageId);
      }
    }
    if (gone.size === 0) return;
    for (let index = 0; index < this.messages.length; index += 1) {
      const record = this.messages[index];
      if (record?.replyTo !== undefined && gone.has(record.replyTo)) {
        const { replyTo: _gone, ...rest } = record;
        this.messages[index] = rest;
      }
    }
  }

  private emit(event: CoordEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}
