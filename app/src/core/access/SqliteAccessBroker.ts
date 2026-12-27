import { randomUUID } from 'node:crypto';
import type { Caller } from '../commands/types';
import type { Unsubscribe } from '../events/EventBus';
import type { NoticeDelivery, NoticeDeliveryKind } from '../inbox/delivery/types';
import { cleanLine, cutAtCharacter } from '../inbox/text';
import { InboxError, MESSAGE_MAX, type InboxService, type Resolution } from '../inbox/types';
import type { SessionId } from '../session/types';
import type { Database } from '../store/index';
import { AccessGrants } from './AccessGrants';
import { AccessRequestStore } from './AccessRequestStore';
import { accessDedupeKey, anotherInputText, joinsRunningDecision, sameStoredInput, unreadableRequestText } from './accessKey';
import type { AccessSettings } from './settings';
import {
  ACCESS_EXPIRED_TEXT,
  ACCESS_ITEM_ORIGIN,
  ACCESS_ITEM_TEXT,
  ACCESS_MESSAGE_MAX_CHARS,
  ACCESS_OPEN_PER_SESSION,
  ACCESS_PENDING_NOTE,
  ACCESS_REQUESTS_PER_WINDOW,
  ACCESS_WINDOW_MS,
  ACCESS_WITHDRAWN_TEXT,
  AccessError,
  AccessRefusal,
  accessEndLines,
  accessOpenLimitText,
  accessPathOf,
  accessUnstoredText,
  OPEN_AFTER_SESSION_EXIT,
  PERFORM_AT_DECISION,
  QUIET_DENY_ACTIONS,
  requireRelatedSession,
  type AccessAction,
  type AccessActionHandler,
  type AccessBroker,
  type AccessCallResult,
  type AccessCallState,
  type AccessCheck,
  type AccessDecision,
  type AccessDenyReason,
  type AccessDetail,
  type AccessExpected,
  type AccessGrant,
  type AccessRelation,
  type AccessRequestRecord,
  type AccessResultValue,
  type AccessScope,
  type AccessTarget,
} from './types';

export interface SqliteAccessBrokerOptions {
  readonly db: Database;
  readonly inbox: InboxService;
  readonly delivery: NoticeDelivery;
  readonly settings: () => AccessSettings;
  /** The title of the session's leaf, for the item's message. */
  readonly sessionTitle: (sessionId: SessionId) => string | undefined;
  /** Whether the session's process runs. A session without one takes no session grant and no quiet deny. */
  readonly isLive: (sessionId: SessionId) => boolean;
  /**
   * Whether the target's leaf lies in the current folder of the session. Checked again before every `perform`,
   * besides the owner's own checks; a target outside ends the request `denied` with reason `scope`.
   */
  readonly inScope?: (target: AccessTarget, folderId: string) => boolean;
  /**
   * Whether a request about a session may be performed: the target session is related to the requesting session as the action
   * needs. Checked again before every `perform` of a request whose target is a session, in the place of `inScope`, since the
   * leaf of a session that a swarm agent started can lie outside the folder of the request. Without it no such request is performed.
   */
  readonly related?: AccessRelation;
  /** The current folder of a session, including moves during a wait. */
  readonly folderOf?: ((sessionId: SessionId) => string | undefined) | undefined;
  readonly now?: () => Date;
}

type CallSettle = (value: unknown, state?: AccessCallState) => void;

/** What lives only while the app runs: the calls and waits on a request, its timer and the run of its action. */
interface Live {
  readonly calls: Set<CallSettle>;
  readonly watchers: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  deciding: boolean;
  settlementRequested?: boolean;
  /** The action of an allow that came in time runs; the clock does not end the request meanwhile. */
  acting: boolean;
  /** The action of an allow ran. While the request is still open, its outcome could not be stored: the next end of the request, whatever it is, stores the allow. */
  ran: boolean;
  /** The run of an allowed read after the call ended; concurrent results wait for it. */
  performing: Promise<void> | undefined;
  result: unknown;
  /** The `access_request_result` calls that run now. */
  readers: number;
  /** The item was resolved by another path while a decision ran; applied when the decision leaves the request pending. */
  itemClosed: Resolution | undefined;
}

const HOUR_MS = 3_600_000;
const CLOSED_WITHOUT_DECISION = 'The request was closed without a decision.';

/**
 * The access broker of 0043 section 4.10 over the `access_requests` table: a request is the inbox item that announces it,
 * and the record survives a restart. The calls that wait, the session grants and the quiet denies live in memory and end
 * with the app. At start the calls of open requests count as closed, a read or removal whose session has no process
 * expires, every other open request keeps its expiry, and the ends that no session has heard of wait in the planner again.
 */
export class SqliteAccessBroker implements AccessBroker {
  private readonly store: AccessRequestStore;
  private readonly grantStore = new AccessGrants();
  private readonly handlers = new Map<AccessAction, AccessActionHandler>();
  private readonly lives = new Map<string, Live>();
  /** Requests that ended while no owner of their action was registered; the owner hears of them when it registers. */
  private readonly endedUnheard: AccessRequestRecord[] = [];
  private readonly listeners = new Set<(record: AccessRequestRecord) => void>();
  private readonly now: () => Date;
  private readonly off: Unsubscribe;
  private disposed = false;

  constructor(private readonly options: SqliteAccessBrokerOptions) {
    this.now = options.now ?? (() => new Date());
    this.store = new AccessRequestStore(options.db);
    this.off = options.inbox.subscribe((event) => {
      if (event.type !== 'inbox.item_changed' || event.change !== 'resolved' || event.item.origin !== ACCESS_ITEM_ORIGIN) return;
      const record = this.store.get(event.item.id);
      if (record?.state !== 'pending') return;
      const resolution = event.item.resolution;
      if (resolution === undefined) return;
      const live = this.lives.get(record.requestId);
      if (live?.deciding) live.itemClosed = resolution;
      else this.itemClosed(record, resolution);
    });
    this.restore();
  }

  /** No decision takes effect afterwards. An action that runs already ends on its own, and its outcome is recorded without a standing answer. */
  dispose(): void {
    this.disposed = true;
    this.off();
    for (const live of this.lives.values()) if (live.timer) clearTimeout(live.timer);
  }

  register(handler: AccessActionHandler): Unsubscribe {
    if (this.handlers.has(handler.action)) throw new Error(`access action ${handler.action} has a handler already`);
    this.handlers.set(handler.action, handler);
    for (let index = this.endedUnheard.length - 1; index >= 0; index -= 1) {
      const record = this.endedUnheard[index];
      if (record?.action !== handler.action) continue;
      this.endedUnheard.splice(index, 1);
      handler.ended?.(record);
    }
    return () => {
      if (this.handlers.get(handler.action) === handler) this.handlers.delete(handler.action);
    };
  }

  check(sessionId: SessionId, action: AccessAction, target: AccessTarget): AccessCheck {
    const grant = this.grantStore.find(sessionId, action, target.id, accessPathOf(target));
    if (grant === undefined) return 'ask';
    return grant.effect === 'allow' ? 'allow' : 'quiet_deny';
  }

  async request<R>(caller: Caller & { kind: 'mcp' }, action: AccessAction, target: AccessTarget, input: Record<string, unknown>, signal: AbortSignal): Promise<R | AccessCallResult> {
    const handler = this.handlers.get(action);
    if (!handler) throw new AccessError('invalid', `no owner handles ${action}`);
    const damaged = this.store.unreadable(caller.sessionId, action, target.id, accessPathOf(target)).find((id) => this.hasOpenItem(id));
    if (damaged !== undefined) throw new AccessError('refused', unreadableRequestText(damaged));
    const open = this.fresh(this.store.findOpen(caller.sessionId, action, target.id, accessPathOf(target), (record) => !this.lives.get(record.requestId)?.deciding || joinsRunningDecision(record, input)));
    if (open !== undefined && (target.kind === 'mount' || target.kind === 'session') && !sameStoredInput(open.input, input)) {
      throw new AccessError('refused', anotherInputText(target.kind, open.requestId));
    }
    const record = open ?? this.open(caller, handler, target, input);
    handler.asked?.(record, input);
    return this.wait<R>(record, signal);
  }

  private scopeOffered(handler: AccessActionHandler, target: AccessTarget, sessionId: string, scope: AccessScope): boolean {
    return handler.offered(target, sessionId).includes(scope);
  }

  async settle(requestId: string): Promise<void> {
    this.refuseAfterDispose();
    const record = this.fresh(this.require(requestId)) ?? this.require(requestId);
    const live = this.live(requestId);
    if (record.state !== 'pending') throw new AccessError('invalid_state', 'The request is decided already');
    if (live.deciding) { live.settlementRequested = true; return; }
    live.deciding = true;
    try {
      const outcome = this.handlerOf(record).settled?.(record);
      if (!outcome) throw new AccessError('refused', 'The request has unfinished proposals');
      if (outcome.decision === 'deny') {
        if (!this.finish(record, { state: 'denied', reason: outcome.reason ?? 'user', ...(outcome.message === undefined ? {} : { message: outcome.message }) })) return;
        this.resolveItem(requestId, 'denied');
        this.tellEnded(this.require(requestId));
        this.announce(requestId, () => this.deniedAnswer(requestId));
        return;
      }
      live.result = outcome.result;
      live.ran = true;
      if (!this.finish(record, { state: 'allowed', scope: 'once', performed: true })) return;
      this.showAllowed(requestId);
      this.announce(requestId, () => live.result);
    } finally {
      live.deciding = false;
      this.prune(requestId);
    }
  }

  async decide(requestId: string, decision: AccessDecision, expected?: AccessExpected): Promise<AccessRequestRecord> {
    this.refuseAfterDispose();
    const found = this.require(requestId);
    // The answer to a request whose action ran stores its own scope.
    const record = this.lives.get(requestId)?.ran ? found : (this.fresh(found) ?? this.require(requestId));
    if (record.state !== 'pending' || this.lives.get(requestId)?.deciding) throw new AccessError('invalid_state', 'the request is decided already');
    const live = this.live(requestId);
    if ('deny' in decision) {
      if (decision.message !== undefined && [...decision.message].length > ACCESS_MESSAGE_MAX_CHARS) throw new AccessError('invalid', `a message has at most ${ACCESS_MESSAGE_MAX_CHARS} characters`);
      this.deny(record, 'user', decision.message);
      return this.require(requestId);
    }
    const handler = this.handlerOf(record);
    const scope = decision.allow;
    if (!record.offered.includes(scope) || !this.scopeOffered(handler, record.target, record.sessionId, scope)) throw new AccessError('invalid', `${scope} is not offered for ${record.action}`);
    if (scope === 'session' && !this.options.isLive(record.sessionId)) throw new AccessError('refused', 'a session without a running process takes no session grant');
    live.deciding = true;
    try {
      if (live.ran) {
        this.allow(record, scope, true);
        return this.require(requestId);
      }
      handler.validate?.(record);
      if (expected !== undefined) await this.checkExpected(record, handler, expected);
      // While the check of the card waits, the app can close, the owner of the action can go and the request can end.
      this.refuseAfterDispose();
      this.handlerOf(record);
      this.fresh(this.require(requestId));
      const checked = this.require(requestId);
      if (checked.state !== 'pending') return checked;
      if (!this.scopeOffered(handler, record.target, record.sessionId, scope)) throw new AccessError('refused', 'This scope is not offered for the current target');
      const atDecision = PERFORM_AT_DECISION.includes(record.action);
      const performNow = live.calls.size > 0 || atDecision;
      live.acting = performNow;
      if (!(performNow ? await this.perform(record, handler, expected ?? {}) : this.passesScope(record))) return this.require(requestId);
      const taken = live.calls.size > 0;
      if (atDecision) live.ran = true;
      // No call takes the content of this read, so it goes: the agent's result reads anew, with the checks of that moment.
      else if (!taken) live.result = undefined;
      this.allow(record, scope, atDecision || taken);
      return this.require(requestId);
    } catch (error) {
      if (error instanceof AccessRefusal && !live.ran) { this.deny(record, error.reason, error.message); return this.require(requestId); }
      if (!live.ran || this.store.get(requestId)?.state !== 'pending') throw error;
      this.emit(requestId);
      throw new AccessError('invalid_state', accessUnstoredText(error instanceof Error ? error.message : String(error)));
    } finally {
      live.deciding = live.acting = false;
      const settle = live.settlementRequested;
      live.settlementRequested = false;
      if (settle && !this.disposed && this.store.get(requestId)?.state === 'pending') {
        void this.settle(requestId).catch(() => undefined);
      }
      const closed = live.itemClosed;
      live.itemClosed = undefined;
      const current = closed === undefined ? undefined : this.store.get(requestId);
      if (closed !== undefined && current?.state === 'pending') this.itemClosed(current, closed);
      // The timer can have passed while the action ran, so a request that is still open gets a new one.
      const open = this.disposed ? undefined : this.store.get(requestId);
      if (open?.state === 'pending') this.armExpiry(open);
      if (!this.disposed) this.prune(requestId);
    }
  }

  /** The quit of the app can overtake a decision: the request then stays open for the user. */
  private refuseAfterDispose(): void {
    if (this.disposed) throw new AccessError('invalid_state', 'the app is closing; the request stays open');
  }

  async result(caller: Caller & { kind: 'mcp' }, requestId: string, waitSeconds: number, signal: AbortSignal): Promise<AccessResultValue> {
    const found = this.store.get(requestId);
    if (!found || found.sessionId !== caller.sessionId) throw new AccessError('not_found', `no access request ${requestId}`);
    const live = this.live(requestId);
    live.readers += 1;
    try {
      const record = this.fresh(found) ?? this.require(requestId);
      if (record.state === 'pending' && waitSeconds > 0) await this.untilDecided(requestId, waitSeconds * 1000, signal);
      const decided = this.require(requestId);
      if (decided.state === 'allowed' && !decided.performed) await this.performOnce(decided, caller.folderId);
      return this.valueOf(requestId);
    } finally {
      live.readers -= 1;
      this.prune(requestId);
    }
  }

  detail(requestId: string): Promise<AccessDetail> {
    const record = this.require(requestId);
    return this.handlerOf(record).detail(record);
  }

  grants(sessionId?: SessionId): readonly AccessGrant[] {
    return this.grantStore.all(sessionId);
  }

  revoke(grant: { sessionId: SessionId; action: AccessAction; targetId: string; path?: string }): void {
    const removed = this.grantStore.all(grant.sessionId).filter((entry) => entry.effect === 'allow' && entry.action === grant.action && entry.target.id === grant.targetId && (grant.path === undefined || accessPathOf(entry.target) === grant.path));
    this.grantStore.revoke(grant.sessionId, grant.action, grant.targetId, grant.path);
    this.endUnread((row) => row.scope === 'session' && !this.handlerOf(row).readAvailable?.(row.target) && removed.some((entry) => entry.sessionId === row.sessionId && entry.action === row.action && entry.target.id === row.target.id && accessPathOf(entry.target) === accessPathOf(row.target)));
  }

  invalidateReads(targetId: string): void {
    this.endUnread((row) => row.target.id === targetId);
  }

  private endUnread(match: (row: AccessRequestRecord) => boolean): void {
    for (const row of this.store.unread()) {
      if (row.state === 'allowed' && !row.performed && (row.action === 'note.read' || row.action === 'mount.read') && !this.lives.get(row.requestId)?.performing && match(row)) this.deny(row, 'stale', 'The user took the access back.');
    }
  }

  refresh(requestId: string): void {
    this.emit(requestId);
  }

  withdrawTarget(targetId: string): void {
    for (const record of this.store.pending({ targetId })) {
      this.end(record, 'withdrawn', 'superseded', { access: 'denied', requestId: record.requestId, reason: 'stale', message: 'The target was removed.' });
    }
    this.grantStore.endTarget(targetId);
  }

  withdrawAction(action: AccessAction): void {
    for (const record of this.store.pending({ action })) {
      this.end(record, 'withdrawn', 'superseded', { access: 'denied', requestId: record.requestId, reason: 'stale', message: ACCESS_WITHDRAWN_TEXT });
    }
  }

  /** The session's process ended: its grants and quiet denies go, its pending reads and removals expire, its calls close. */
  sessionEnded(sessionId: SessionId): void {
    this.grantStore.endSession(sessionId);
    for (const record of this.store.pending({ sessionId })) {
      if (OPEN_AFTER_SESSION_EXIT.includes(record.action)) this.closeCalls(record.requestId, this.pendingAnswer(record.requestId));
      else this.end(record, 'expired', 'superseded', this.pendingAnswer(record.requestId));
    }
  }

  /**
   * The session was closed: it never runs again. Besides what its exit does, its open changes and writes stay for the user
   * with the delivery `failed`, so a later decision queues no notice and the card says that no agent hears of it, and the
   * queued notices of its decided requests are cancelled.
   */
  sessionClosed(sessionId: SessionId): void {
    this.sessionEnded(sessionId);
    for (const record of [...this.store.pending({ sessionId }), ...this.store.undelivered(sessionId), ...this.store.unread().filter((record) => record.sessionId === sessionId)]) {
      this.options.delivery.cancel(record.requestId);
      this.store.setDelivery(record.requestId, 'failed');
      this.emit(record.requestId);
    }
  }

  get(requestId: string): AccessRequestRecord | undefined {
    return this.store.get(requestId);
  }

  openRequestId(sessionId: SessionId, action: AccessAction, targetId: string): string | undefined {
    return this.fresh(this.store.findOpen(sessionId, action, targetId, ''))?.requestId;
  }

  subscribe(listener: (record: AccessRequestRecord) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeGrants(listener: (sessionId: SessionId) => void): Unsubscribe {
    return this.grantStore.subscribe(listener);
  }

  /** The requests whose calls, waits, timer or unread result the broker holds in memory; for the tests of its cleanup. */
  heldInMemory(): number {
    return this.lives.size;
  }

  /**
   * At start no call waits; reads and removals of sessions without a process expire; the rest keep their expiry. The planner takes
   * the end of every request that its session has not heard of and gives it to the session once that runs again. A session that ended
   * the request by its own exit is told nothing, and a closed session has the delivery `failed`.
   */
  private restore(): void {
    this.options.inbox.atomically(() => {
      const orphans = this.options.db.prepare("SELECT id FROM inbox_items WHERE origin = ? AND state <> 'done' AND id NOT IN (SELECT item_id FROM access_requests)").all(ACCESS_ITEM_ORIGIN) as { id: string }[];
      for (const { id } of orphans) this.options.inbox.resolve(id, 'superseded');
    });
    this.store.recoverCalls();
    for (const record of this.store.undelivered()) {
      if (record.state !== 'expired' || this.options.inbox.get(record.requestId)?.resolution === 'expired') this.notify(record);
    }
    for (const record of this.store.pending()) {
      if (record.callState === 'waiting') this.store.setCallState(record.requestId, 'closed');
      const current = this.require(record.requestId);
      if (this.fresh(current) === undefined) continue;
      if (!OPEN_AFTER_SESSION_EXIT.includes(record.action) && !this.options.isLive(record.sessionId)) this.end(current, 'expired', 'superseded');
      else this.armExpiry(current);
    }
  }

  /**
   * The record, or `undefined` after it ended here: its time had passed while no timer ran (sleep, a restart), or its action ran
   * and the allow was not stored yet, so no further call joins it.
   */
  private fresh(record: AccessRequestRecord | undefined): AccessRequestRecord | undefined {
    if (record === undefined || record.state !== 'pending') return record;
    if (this.storesRun(record)) return undefined;
    if (this.lives.get(record.requestId)?.acting || Date.parse(record.expiresAt) > this.now().getTime()) return record;
    this.end(record, 'expired', 'expired');
    return undefined;
  }

  private open(caller: Caller & { kind: 'mcp' }, handler: AccessActionHandler, target: AccessTarget, input: Record<string, unknown>): AccessRequestRecord {
    const { sessionId } = caller;
    if (this.store.countOpen(sessionId) >= ACCESS_OPEN_PER_SESSION) throw new AccessError('limit_reached', accessOpenLimitText(handler.action));
    const created = this.now();
    const since = new Date(created.getTime() - ACCESS_WINDOW_MS).toISOString();
    if (this.store.countSince(sessionId, since) >= ACCESS_REQUESTS_PER_WINDOW) throw new AccessError('limit_reached', 'too many access requests in a short time');

    const record = this.options.inbox.atomically(() => {
      const itemId = this.postItem(caller, handler, target, input);
      const record: AccessRequestRecord = {
        requestId: itemId,
        sessionId,
        action: handler.action,
        target,
        input,
        offered: handler.offered(target, sessionId),
        state: 'pending',
        performed: false,
        callState: 'waiting',
        delivery: 'none',
        createdAt: created.toISOString(),
        expiresAt: new Date(created.getTime() + this.options.settings().requestHours * HOUR_MS).toISOString(),
      };
      this.store.insert(record);
      return record;
    });
    this.armExpiry(record);
    return record;
  }

  /**
   * Posts the approval item. A request whose decision runs holds the dedupe key of its target, so one opened meanwhile gets a key
   * of its own. An open item with the key that belongs to an ended request is superseded.
   */
  private postItem(caller: Caller & { kind: 'mcp' }, handler: AccessActionHandler, target: AccessTarget, input: Record<string, unknown>): string {
    const { action } = handler;
    const text = handler.itemText?.(input) ?? ACCESS_ITEM_TEXT[action];
    const title = cleanLine(this.options.sessionTitle(caller.sessionId) ?? 'A session');
    const key = accessDedupeKey(caller.sessionId, action, target);
    const dedupeKey = this.store.findOpen(caller.sessionId, action, target.id, accessPathOf(target)) === undefined ? key : `${key}:${randomUUID()}`;
    const post = () => this.options.inbox.post({
      folderId: caller.folderId,
      kind: 'approval',
      urgency: 'high',
      source: 'app',
      origin: ACCESS_ITEM_ORIGIN,
      sessionId: caller.sessionId,
      linkNodeId: target.nodeId,
      message: `${cutAtCharacter(title, Math.max(1, MESSAGE_MAX - text.length - 1))} ${text}`,
      textAuthor: 'app',
      payload: { action, targetKind: target.kind, targetId: target.id },
      dedupeKey,
    });
    const first = post();
    if (!first.coalesced || this.store.get(first.item.id) === undefined) return first.item.id;
    this.resolveItem(first.item.id, 'superseded');
    return post().item.id;
  }

  private wait<R>(record: AccessRequestRecord, signal: AbortSignal): Promise<R | AccessCallResult> {
    const { requestId } = record;
    const live = this.live(requestId);
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const leave = (value: unknown, state: AccessCallState): void => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        live.calls.delete(settle);
        if (live.calls.size === 0 && this.store.get(requestId)?.callState === 'waiting') this.store.setCallState(requestId, state);
        this.emit(requestId);
        this.prune(requestId);
        resolve(value as R | AccessCallResult);
      };
      const settle: CallSettle = (value, state = 'returned') => leave(value, state);
      const onAbort = (): void => leave(this.pendingAnswer(requestId), 'closed');
      live.calls.add(settle);
      this.store.setCallState(requestId, 'waiting');
      this.emit(requestId);
      const waitMs = this.options.settings().waitSeconds * 1000;
      if (signal.aborted) onAbort();
      else if (waitMs <= 0) leave(this.pendingAnswer(requestId), 'returned');
      else {
        timer = setTimeout(() => leave(this.pendingAnswer(requestId), 'returned'), waitMs);
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private untilDecided(requestId: string, ms: number, signal: AbortSignal): Promise<void> {
    const live = this.live(requestId);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        live.watchers.delete(done);
        this.prune(requestId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      live.watchers.add(done);
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, { once: true });
    });
  }

  private async checkExpected(record: AccessRequestRecord, handler: AccessActionHandler, expected: AccessExpected): Promise<void> {
    const detail = await handler.detail(record);
    handler.validate?.(record);
    const moved =
      (expected.revision !== undefined && detail.diff?.revision !== expected.revision) ||
      (expected.sha256 !== undefined && detail.diff?.sha256 !== expected.sha256) ||
      (expected.digest !== undefined && detail.digest !== expected.digest);
    if (moved) throw new AccessError('refused', 'the target changed after the card showed it; decide on the new card');
  }

  /** Runs an allowed read once; a second `result` while it runs waits for the same run. */
  private performOnce(record: AccessRequestRecord, folderId: string): Promise<void> {
    if (this.options.folderOf) {
      const current = this.options.folderOf(record.sessionId);
      if (current === undefined) { this.deny(record, 'scope', 'the session has no folder'); return Promise.resolve(); }
      folderId = current;
    }
    const live = this.live(record.requestId);
    live.performing ??= this.perform(record, this.handlerOf(record), {}, folderId)
      .then((performed) => {
        if (performed) this.store.setPerformed(record.requestId, true);
      })
      .finally(() => {
        live.performing = undefined;
      });
    return live.performing;
  }

  /**
   * Runs the action after the scope check of the broker, in the folder of the item when none is given. Returns false when it refused: the
   * request then ended `denied`. An action that changes something is stored as started before it runs: a store that takes no write then
   * stops it, and after an end of the app meanwhile the card says that the outcome is unknown. A run that breaks off leaves the mark as it
   * found it, since the outcome of an earlier run stays unknown.
   */
  private async perform(record: AccessRequestRecord, handler: AccessActionHandler, expected: AccessExpected, folderId = this.options.inbox.get(record.requestId)?.folderId ?? undefined): Promise<boolean> {
    const live = this.live(record.requestId);
    const atDecision = PERFORM_AT_DECISION.includes(record.action);
    if (atDecision) this.store.setPerformed(record.requestId, true);
    try {
      this.checkScope(record, folderId);
      live.result = await handler.perform(record, expected, folderId);
    } catch (error) {
      live.acting = false;
      if (atDecision) this.store.setPerformed(record.requestId, record.performed);
      this.refuseAfterDispose();
      this.fresh(this.require(record.requestId));
      if (error instanceof AccessError && error.code === 'refused') throw error;
      const reason = error instanceof AccessRefusal ? error.reason : 'failed';
      this.deny(record, reason, error instanceof AccessRefusal ? error.message : undefined);
      return false;
    }
    return true;
  }

  /** Ends the request allowed and tells the session. An "Always" that the owner cannot set fails the decision, and the allow stands. */
  private allow(record: AccessRequestRecord, scope: AccessScope, performed: boolean): void {
    if (!this.finish(record, { state: 'allowed', scope, performed })) return;
    try {
      if (!this.disposed && this.scopeOffered(this.handlerOf(record), record.target, record.sessionId, scope)) {
        if (scope === 'always') this.handlerOf(record).applyAlways?.(record.target);
        if (scope === 'session') this.grant(record, 'allow');
      }
    } finally {
      this.showAllowed(record.requestId);
      this.announce(record.requestId, () => this.lives.get(record.requestId)?.result);
    }
  }

  /** Whether the request is open although its action ran: the outcome could not be stored, so this end of the request stores the allow. */
  private storesRun(record: AccessRequestRecord): boolean {
    if (record.state !== 'pending' || this.lives.get(record.requestId)?.ran !== true) return false;
    this.allow(record, 'once', true);
    this.prune(record.requestId);
    return true;
  }

  /**
   * The scope check of an allow whose action runs at the agent's `result`: "always" and a session grant take effect at the
   * decision. Returns false when the target lies outside: the request then ended `denied`.
   */
  private passesScope(record: AccessRequestRecord): boolean {
    try {
      this.checkScope(record);
      return true;
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      this.deny(record, error.reason, error.message);
      return false;
    }
  }

  /**
   * `currentFolderId` is the folder of the session that asks for the result. Without it the folder of the item counts: an open
   * item follows the leaf of its session, and the item of a decided request does not.
   */
  private checkScope(record: AccessRequestRecord, currentFolderId?: string): void {
    if (record.target.kind === 'session') {
      requireRelatedSession(this.options.related, record);
      return;
    }
    const { inScope } = this.options;
    if (inScope === undefined) return;
    const folderId = currentFolderId ?? this.options.inbox.get(record.requestId)?.folderId;
    if (folderId === undefined || folderId === null || !inScope(record.target, folderId)) throw new AccessRefusal('scope', 'the target is outside the folder of the session');
  }

  /** Ends the request denied: a decision of the user, or a refusal of the action (also of a read allowed before). */
  private deny(record: AccessRequestRecord, reason: AccessDenyReason, message: string | undefined): void {
    if (this.storesRun(record)) return;
    const from = record.state === 'allowed' ? 'allowed' : 'pending';
    if (!this.finish(record, { state: 'denied', reason, ...(message === undefined ? {} : { message }) }, from)) return;
    this.resolveItem(record.requestId, 'denied');
    this.tellEnded(this.require(record.requestId));
    this.announce(record.requestId, () => this.deniedAnswer(record.requestId));
    if (reason === 'user' && QUIET_DENY_ACTIONS.includes(record.action)) this.grant(record, 'deny');
    this.prune(record.requestId);
  }

  /**
   * The item of a pending request was resolved by the user or by another path, never by the broker, which resolves an item
   * only after the request ended: a dismissal is the user's deny; any other resolution withdraws the request and allows nothing.
   */
  private itemClosed(record: AccessRequestRecord, resolution: Resolution): void {
    if (resolution === 'dismissed') this.deny(record, 'user', undefined);
    else this.end(record, 'withdrawn', resolution, { access: 'denied', requestId: record.requestId, reason: 'failed', message: CLOSED_WITHOUT_DECISION });
  }

  /**
   * The request leaves `pending` without a decision of the user: expiry, a removed target, a withdrawn action, the end of its session.
   * The session is told as of a decision, and the calls that wait get `answer`. A session that ended the request by its own exit is told nothing.
   */
  private end(record: AccessRequestRecord, state: 'expired' | 'withdrawn', resolution: Resolution, answer?: unknown): void {
    if (this.storesRun(record)) return;
    if (!this.finish(record, { state })) return;
    this.resolveItem(record.requestId, resolution);
    this.tellEnded(this.require(record.requestId));
    if (state === 'withdrawn' || resolution === 'expired') this.announce(record.requestId, () => answer ?? this.expiredAnswer(record.requestId));
    else this.closeCalls(record.requestId, answer);
    this.prune(record.requestId);
  }

  private finish(record: AccessRequestRecord, fields: { state: 'allowed' | 'denied' | 'expired' | 'withdrawn'; scope?: AccessScope; performed?: boolean; reason?: AccessDenyReason; message?: string }, from: 'pending' | 'allowed' = 'pending'): boolean {
    const changed = this.store.finish(record.requestId, { ...fields, decidedAt: this.now().toISOString() }, from);
    if (!changed) return false;
    const live = this.lives.get(record.requestId);
    if (live === undefined) return true;
    if (live.timer) clearTimeout(live.timer);
    live.timer = undefined;
    for (const watcher of [...live.watchers]) watcher();
    return true;
  }

  /** Adds a session grant or a quiet deny, never for a session whose process is gone. */
  private grant(record: AccessRequestRecord, effect: 'allow' | 'deny'): void {
    if (!this.options.isLive(record.sessionId)) return;
    this.grantStore.add({ sessionId: record.sessionId, action: record.action, target: record.target, effect, requestId: record.requestId, createdAt: this.now().toISOString() });
  }

  /** Tells the end of the request to the waiting calls, or to the session through the notice planner when no call waits. */
  private announce(requestId: string, answer: () => unknown): void {
    const live = this.live(requestId);
    if (live.calls.size > 0) {
      this.store.setDelivery(requestId, 'in_call');
      const value = answer();
      for (const settle of [...live.calls]) settle(value);
      return;
    }
    // An allowed read that ends denied has told its allow already; this end is told anew, also after a restart.
    if (this.require(requestId).delivery !== 'failed') this.store.setDelivery(requestId, 'none');
    this.emit(requestId);
    this.notify(this.require(requestId));
  }

  /** Queues the notice of the end of a request, for its session's next idle or prompt. A closed session takes none. */
  private notify(record: AccessRequestRecord): void {
    const { requestId } = record;
    if (record.delivery === 'failed') return;
    this.options.delivery.enqueue({
      recordId: requestId,
      source: 'access',
      sessionId: record.sessionId,
      ...accessEndLines(record),
      onDelivered: (delivery: NoticeDeliveryKind) => {
        if (this.store.get(requestId)?.delivery === 'read') return;
        this.store.setDelivery(requestId, delivery);
        this.emit(requestId);
      },
    });
  }

  private closeCalls(requestId: string, answer: unknown): void {
    for (const settle of [...(this.lives.get(requestId)?.calls ?? [])]) settle(answer, 'closed');
    this.emit(requestId);
  }

  private armExpiry(record: AccessRequestRecord): void {
    const live = this.live(record.requestId);
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(() => {
      const current = this.store.get(record.requestId);
      if (current?.state === 'pending' && !live.acting) this.end(current, 'expired', 'expired');
    }, Math.max(0, Date.parse(record.expiresAt) - this.now().getTime()));
    (live.timer as { unref?: () => void }).unref?.();
  }

  /** Resolves the item `approved`; an item dismissed while the allow ran is reopened first, so it shows the allow that won. */
  private showAllowed(requestId: string): void {
    const item = this.options.inbox.get(requestId);
    if (item?.state === 'done' && item.resolution !== 'approved') {
      try {
        this.options.inbox.reopen(requestId);
      } catch (error) {
        if (!(error instanceof InboxError)) throw error;
      }
    }
    this.resolveItem(requestId, 'approved');
  }

  /** An item the user dismissed or another path resolved is done already; the request does not fail on that. */
  private resolveItem(requestId: string, resolution: Resolution): void {
    try {
      this.options.inbox.resolve(requestId, resolution);
    } catch (error) {
      if (!(error instanceof InboxError)) throw error;
    }
  }

  private hasOpenItem(requestId: string): boolean {
    const item = this.options.inbox.get(requestId);
    return item !== undefined && item.state !== 'done';
  }

  private tellEnded(record: AccessRequestRecord): void {
    const handler = this.handlers.get(record.action);
    if (handler) handler.ended?.(record);
    else this.endedUnheard.push(record);
  }

  private deniedAnswer(requestId: string): AccessCallResult {
    const record = this.require(requestId);
    return { access: 'denied', requestId, reason: record.reason ?? 'user', ...(record.message === undefined ? {} : { message: record.message }) };
  }

  private expiredAnswer(requestId: string): AccessCallResult {
    return { access: 'denied', requestId, reason: 'stale', message: ACCESS_EXPIRED_TEXT };
  }

  private pendingAnswer(requestId: string): AccessCallResult {
    return { access: 'pending', requestId, note: ACCESS_PENDING_NOTE };
  }

  private valueOf(requestId: string): AccessResultValue {
    const record = this.require(requestId);
    if (record.state !== 'pending') {
      this.options.delivery.cancel(requestId);
      this.store.setDelivery(requestId, 'read');
      this.emit(requestId);
    }
    if (record.state === 'allowed') {
      const result = this.lives.get(requestId)?.result;
      return { requestId, state: 'allowed', scope: record.scope ?? 'once', ...(result === undefined ? {} : { result }) };
    }
    if (record.state === 'denied') return { requestId, state: 'denied', reason: record.reason ?? 'user', ...(record.message === undefined ? {} : { message: record.message }) };
    return { requestId, state: record.state };
  }

  private handlerOf(record: AccessRequestRecord): AccessActionHandler {
    const handler = this.handlers.get(record.action);
    if (!handler) throw new AccessError('invalid', `no owner handles ${record.action}`);
    return handler;
  }

  private require(requestId: string): AccessRequestRecord {
    const record = this.store.get(requestId);
    if (!record) throw new AccessError('not_found', `no access request ${requestId}`);
    return record;
  }

  private live(requestId: string): Live {
    let live = this.lives.get(requestId);
    if (live === undefined) {
      live = { calls: new Set(), watchers: new Set(), timer: undefined, deciding: false, acting: false, ran: false, performing: undefined, result: undefined, readers: 0, itemClosed: undefined };
      this.lives.set(requestId, live);
    }
    return live;
  }

  /**
   * Drops what the broker holds in memory of a request once it ended and nothing waits on it: no call, no wait of a result,
   * no decision or run of its action. The result of an allowed action stays until the agent read it or got it in the call.
   */
  private prune(requestId: string): void {
    const live = this.lives.get(requestId);
    if (live === undefined || live.calls.size > 0 || live.watchers.size > 0 || live.readers > 0 || live.deciding || live.performing !== undefined) return;
    const record = this.store.get(requestId);
    if (record?.state === 'pending') return;
    if (record?.state === 'allowed' && live.result !== undefined && record.delivery !== 'read' && record.delivery !== 'in_call') return;
    if (live.timer) clearTimeout(live.timer);
    this.lives.delete(requestId);
  }

  private emit(requestId: string): void {
    const record = this.store.get(requestId);
    if (record === undefined) return;
    for (const listener of [...this.listeners]) listener(record);
  }
}
