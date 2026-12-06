import { randomUUID } from 'node:crypto';
import type { Caller } from '../commands/types';
import type { Unsubscribe } from '../events/EventBus';
import type { NoticeDelivery } from '../inbox/delivery/types';
import { cleanLine, cleanText } from '../inbox/text';
import type { SessionId } from '../session/types';
import { cutToCodePoints, storedInstant } from './messages/text';
import { messageRelation } from './rules';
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
  type MessageFacts,
  type MessageRecord,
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
      const relation = messageRelation(this.deps.facts, caller.sessionId, caller.folderId, sessionId);
      const facts = this.deps.facts.session(sessionId);
      if (relation === undefined || facts === undefined) return [];
      return [{ sessionId, title: cleanLine(facts.title), status: facts.status, relation, ...(facts.swarm === undefined ? {} : { swarm: facts.swarm }) }];
    });
  }

  send(caller: Mcp, input: MessageSendInput): MessageSendResult {
    if (this.disposed) throw new CoordError('refused', 'the app is stopping');
    if (!this.deps.settings().messages.enabled) throw new CoordError('refused', 'messages between sessions are off in this profile');
    if (this.muted.has(caller.sessionId)) throw new CoordError('refused', 'the user muted your messages');
    const sender = this.deps.facts.session(caller.sessionId);
    if (sender === undefined) throw new CoordError('not_found', 'your session is not known');
    const subject = cutToCodePoints(cleanLine(input.subject), MESSAGE_SUBJECT_MAX);
    if (subject === '') throw new CoordError('invalid_input', 'the subject is empty');
    // Only messages inside retention count against the unread cap.
    this.prune();
    const { inScope, outOfScope: outOfScopeCount } = this.recipientsOf(caller, input);
    const results = inScope.map((sessionId) => ({
      sessionId,
      outcome: (this.unread(sessionId).length >= UNREAD_PER_RECIPIENT ? 'limit_reached' : 'delivered') as RecipientOutcome,
    }));
    const open = results.filter((result) => result.outcome === 'delivered').map((result) => result.sessionId);
    if (open.length === 0) throw new CoordError('limit_reached', `the recipients have ${UNREAD_PER_RECIPIENT} unread messages; wait until they read them`);
    const now = this.deps.clock.now();
    const used = this.deliveriesSince(caller.sessionId, new Date(now.getTime() - MESSAGE_WINDOW_MINUTES * MINUTE_MS).toISOString());
    if (used + open.length > MESSAGES_PER_WINDOW) {
      throw new CoordError('limit_reached', `you may send ${MESSAGES_PER_WINDOW} deliveries in ${MESSAGE_WINDOW_MINUTES} minutes; ${Math.max(0, MESSAGES_PER_WINDOW - used)} remain`);
    }
    this.seq += 1;
    const record: MessageRecord = {
      messageId: `msg_${randomUUID()}`,
      seq: this.seq,
      fromSessionId: caller.sessionId,
      fromTitle: cutToCodePoints(cleanLine(sender.title) || caller.sessionId, MESSAGE_SUBJECT_MAX),
      to: input.to,
      subject,
      body: cutToCodePoints(cleanText(input.body), MESSAGE_BODY_MAX),
      ...('replyTo' in input.to ? { replyTo: input.to.replyTo } : {}),
      sentAt: now.toISOString(),
    };
    this.messages.push(record);
    this.deliveries.set(record.messageId, new Map(results.map((result) => [result.sessionId, { state: result.outcome === 'delivered' ? 'unread' : 'dropped' }])));
    for (const sessionId of open) {
      this.notify(sessionId);
      for (const wake of [...(this.readers.get(sessionId) ?? [])]) wake();
    }
    this.emit({ type: 'coord.message_sent', messageId: record.messageId, recipients: open.length });
    return { messageId: record.messageId, recipients: open.length, results, outOfScope: outOfScopeCount };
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
    this.cancelNotice(caller.sessionId);
    const trusted = new Set(this.deps.settings().trustedSenders);
    return taken.map((record) => {
      const leafId = this.deps.facts.session(record.fromSessionId)?.leafId;
      return { ...record, trusted: leafId !== undefined && trusted.has(leafId) };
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
    else this.muted.delete(sessionId);
  }

  mutedSenders(): readonly SessionId[] {
    return [...this.muted];
  }

  sessionRemoved(sessionId: SessionId): void {
    this.muted.delete(sessionId);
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

  /**
   * The sessions in scope that an address names, and how many agents of a swarm address are out of scope. A reply reaches the
   * sender of a message the caller received (a delivery left out at the cap is no message received). An unknown session or swarm
   * answers as one out of scope, and a swarm none of whose agents the caller may message counts as out of scope, so an answer
   * says nothing about what the caller may not see. `agent` and `role` narrow the agents in scope only, and the count of the
   * others is that of the whole swarm, whatever the narrowing.
   */
  private recipientsOf(caller: Mcp, input: MessageSendInput): { readonly inScope: readonly SessionId[]; readonly outOfScope: number } {
    const to = input.to;
    if ('replyTo' in to) {
      const original = this.messages.find((record) => record.messageId === to.replyTo);
      const delivery = original === undefined ? undefined : this.deliveries.get(original.messageId)?.get(caller.sessionId);
      if (original === undefined || delivery === undefined || delivery.state === 'dropped') throw new CoordError('not_found', `no message ${to.replyTo} to you`);
      if (this.deps.facts.session(original.fromSessionId) === undefined) throw new CoordError('not_found', 'the sender of that message is gone');
      return { inScope: [original.fromSessionId], outOfScope: 0 };
    }
    if ('session' in to) {
      if (!this.allowed(caller, to.session)) throw outOfScope(to);
      return { inScope: [to.session], outOfScope: 0 };
    }
    const swarm = this.deps.facts.swarm(to.swarm);
    const others = (swarm?.agents ?? []).filter((agent) => agent.sessionId !== caller.sessionId);
    const allowed = others.filter((agent) => this.allowed(caller, agent.sessionId));
    if (allowed.length === 0) throw outOfScope(to);
    const named = allowed.filter((agent) => (to.agent === undefined || agent.agent === to.agent) && (to.role === undefined || agent.role === to.role));
    if (named.length === 0) throw new CoordError('not_found', 'the address names no agent you may message; call message_peers');
    return { inScope: named.map((agent) => agent.sessionId), outOfScope: others.length - allowed.length };
  }

  private allowed(caller: Mcp, sessionId: SessionId): boolean {
    return messageRelation(this.deps.facts, caller.sessionId, caller.folderId, sessionId) !== undefined;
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
    state.queued = true;
    this.deps.delivery.enqueue({
      recordId: messageRecordId(sessionId),
      source: 'coord',
      sessionId,
      ...MESSAGE_LINES,
      onDelivered: (kind) => {
        state.queued = false;
        if (kind !== 'failed') state.lastDeliveredAt = this.deps.clock.now().getTime();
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

/** The one answer for an address the caller may not message, whether it names something unknown or something out of scope. */
function outOfScope(to: MessageSendInput['to']): CoordError {
  const named = 'session' in to ? `session ${to.session}` : 'swarm' in to ? `swarm ${to.swarm}` : 'that address';
  return new CoordError('out_of_scope', `you may not message ${named}; call message_peers to see whom you may message`);
}
