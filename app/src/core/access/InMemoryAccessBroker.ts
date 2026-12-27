import { randomUUID } from 'node:crypto';
import type { Caller } from '../commands/types';
import type { Unsubscribe } from '../events/EventBus';
import { cleanLine, cutAtCharacter } from '../inbox/text';
import type { NoticeDelivery, NoticeDeliveryKind } from '../inbox/delivery/types';
import { InboxError, MESSAGE_MAX, type InboxService } from '../inbox/types';
import type { SessionId } from '../session/types';
import { AccessGrants } from './AccessGrants';
import { accessDedupeKey, anotherInputText, joinsRunningDecision, sameStoredInput } from './accessKey';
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
  keyedTarget,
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
  type AccessDelivery,
  type AccessDenyReason,
  type AccessDetail,
  type AccessExpected,
  type AccessGrant,
  type AccessRelation,
  type AccessRequestRecord,
  type AccessResultValue,
  type AccessScope,
  type AccessState,
  type AccessTarget,
} from './types';

export interface InMemoryAccessBrokerOptions {
  readonly inbox: InboxService;
  readonly delivery: NoticeDelivery;
  readonly settings: () => AccessSettings;
  /** The title of the session's leaf, for the item's message. */
  readonly sessionTitle: (sessionId: SessionId) => string | undefined;
  /** Whether the session's process runs. A session without one takes no session grant and no quiet deny. */
  readonly isLive: (sessionId: SessionId) => boolean;
  /** Whether a request about a session may be performed; see `SqliteAccessBrokerOptions`. Without it no such request is performed. */
  readonly related?: AccessRelation;
  /** Whether the target is inside the current folder of the session. */
  readonly inScope?: (target: AccessTarget, folderId: string) => boolean;
  /** The current folder of a session, including moves during a wait. */
  readonly folderOf?: ((sessionId: SessionId) => string | undefined) | undefined;
  readonly now?: () => Date;
}

type CallSettle = (value: unknown, state?: AccessCallState) => void;

interface Row {
  readonly requestId: string;
  readonly sessionId: SessionId;
  readonly action: AccessAction;
  readonly target: AccessTarget;
  readonly input: Readonly<Record<string, unknown>>;
  readonly offered: readonly AccessScope[];
  readonly createdAt: string;
  readonly expiresAt: string;
  state: AccessState;
  scope: AccessScope | undefined;
  reason: AccessDenyReason | undefined;
  message: string | undefined;
  performed: boolean;
  deciding: boolean;
  settlementRequested?: boolean;
  /** The action of an allow that came in time runs; the clock does not end the request meanwhile. */
  acting: boolean;
  /** The run of an allowed read after the call ended; concurrent results wait for it. */
  performing: Promise<void> | undefined;
  callState: AccessCallState;
  delivery: AccessDelivery;
  decidedAt: string | undefined;
  result: unknown;
  /** Calls of the agent that wait for the decision. */
  readonly calls: Set<CallSettle>;
  /** Waits of `result` for the decision. */
  readonly watchers: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const unref = (timer: ReturnType<typeof setTimeout>): void => {
  (timer as { unref?: () => void }).unref?.();
};

/**
 * The broker of 0043 section 4.10 in memory. It keeps the join, limit, grant, wait, delivery and expiry rules that
 * `SqliteAccessBroker` of w-access keeps over the table of `accessMigrations`; `accessBrokerContract` holds both to them.
 */
export class InMemoryAccessBroker implements AccessBroker {
  private readonly handlers = new Map<AccessAction, AccessActionHandler>();
  private readonly rows = new Map<string, Row>();
  private readonly grantStore = new AccessGrants();
  private readonly recent = new Map<SessionId, number[]>();
  private readonly listeners = new Set<(record: AccessRequestRecord) => void>();
  private readonly now: () => Date;
  private readonly off: () => void;
  private disposed = false;

  constructor(private readonly options: InMemoryAccessBrokerOptions) {
    this.now = options.now ?? (() => new Date());
    this.off = options.inbox.subscribe((event) => {
      if (event.type !== 'inbox.item_changed' || event.change !== 'resolved' || event.item.origin !== ACCESS_ITEM_ORIGIN) return;
      const row = this.rows.get(event.item.id);
      if (row?.state === 'pending' && !row.deciding && event.item.resolution === 'dismissed') this.deny(row, 'user', undefined);
    });
  }

  /** No decision takes effect afterwards. An action that runs already ends on its own, and its outcome is recorded without a standing answer. */
  dispose(): void {
    this.disposed = true;
    this.off();
    for (const row of this.rows.values()) if (row.timer) clearTimeout(row.timer);
  }

  register(handler: AccessActionHandler): Unsubscribe {
    if (this.handlers.has(handler.action)) throw new Error(`access action ${handler.action} has a handler already`);
    this.handlers.set(handler.action, handler);
    return () => this.handlers.delete(handler.action);
  }

  check(sessionId: SessionId, action: AccessAction, target: AccessTarget): AccessCheck {
    const grant = this.grantStore.find(sessionId, action, target.id, accessPathOf(target));
    if (grant === undefined) return 'ask';
    return grant.effect === 'allow' ? 'allow' : 'quiet_deny';
  }

  async request<R>(caller: Caller & { kind: 'mcp' }, action: AccessAction, target: AccessTarget, input: Record<string, unknown>, signal: AbortSignal): Promise<R | AccessCallResult> {
    const handler = this.handlers.get(action);
    if (!handler) throw new AccessError('invalid', `no owner handles ${action}`);
    const keyed = keyedTarget(target);
    const held = this.fresh(this.findOpen(caller.sessionId, action, keyed.id, accessPathOf(keyed), (row) => !row.deciding || joinsRunningDecision(row, input)));
    if (held !== undefined && (keyed.kind === 'mount' || keyed.kind === 'session') && !sameStoredInput(held.input, input)) {
      throw new AccessError('refused', anotherInputText(keyed.kind, held.requestId));
    }
    const row = held ?? this.open(caller, handler, keyed, input);
    handler.asked?.(this.record(row), input);
    return this.wait<R>(row, signal);
  }

  private scopeOffered(handler: AccessActionHandler, target: AccessTarget, sessionId: string, scope: AccessScope): boolean {
    return handler.offered(target, sessionId).includes(scope);
  }

  async settle(requestId: string): Promise<void> {
    this.refuseAfterDispose();
    const row = this.require(requestId);
    this.expireIfDue(row);
    if (row.state !== 'pending') throw new AccessError('invalid_state', 'The request is decided already');
    if (row.deciding) { row.settlementRequested = true; return; }
    row.deciding = true;
    try {
      const outcome = this.handlerOf(row).settled?.(this.record(row));
      if (!outcome) throw new AccessError('refused', 'The request has unfinished proposals');
      if (outcome.decision === 'deny') {
        this.finishDenied(row, outcome.reason ?? 'user', outcome.message);
        return;
      }
      row.result = outcome.result;
      row.performed = true;
      this.finish(row, 'allowed', { scope: 'once' });
      this.resolveItem(row, 'approved');
      this.announce(row, () => row.result);
    } finally { row.deciding = false; }
  }

  async decide(requestId: string, decision: AccessDecision, expected?: AccessExpected): Promise<AccessRequestRecord> {
    this.refuseAfterDispose();
    const row = this.require(requestId);
    this.expireIfDue(row);
    if (row.state !== 'pending' || row.deciding) throw new AccessError('invalid_state', 'the request is decided already');
    if ('deny' in decision) {
      if (decision.message !== undefined && decision.message.length > ACCESS_MESSAGE_MAX_CHARS) throw new AccessError('invalid', `a message has at most ${ACCESS_MESSAGE_MAX_CHARS} characters`);
      this.deny(row, 'user', decision.message);
      return this.record(row);
    }
    const handler = this.handlerOf(row);
    const scope = decision.allow;
    if (!row.offered.includes(scope) || !this.scopeOffered(handler, row.target, row.sessionId, scope)) throw new AccessError('invalid', `${scope} is not offered for ${row.action}`);
    if (scope === 'session' && !this.options.isLive(row.sessionId)) throw new AccessError('refused', 'a session without a running process takes no session grant');
    row.deciding = true;
    try {
      handler.validate?.(this.record(row));
      if (expected !== undefined) await this.checkExpected(row, handler, expected);
      // While the check of the card waits, the app can close, the owner of the action can go and the request can end.
      this.refuseAfterDispose();
      this.handlerOf(row);
      this.expireIfDue(row);
      if (row.state !== 'pending') return this.record(row);
      if (!this.scopeOffered(handler, row.target, row.sessionId, scope)) throw new AccessError('refused', 'This scope is not offered for the current target');
      const atDecision = PERFORM_AT_DECISION.includes(row.action);
      const performNow = row.calls.size > 0 || atDecision;
      row.acting = performNow;
      if (!(performNow ? await this.perform(row, handler, expected ?? {}) : this.passesScope(row))) return this.record(row);
      if (row.state !== 'pending') return this.record(row);
      if (!atDecision && row.calls.size === 0) {
        // No call takes the content of this read, so it goes: the agent's result reads anew, with the checks of that moment.
        row.performed = false;
        row.result = undefined;
      }
      this.finish(row, 'allowed', { scope });
      try {
        if (!this.disposed && this.scopeOffered(handler, row.target, row.sessionId, scope)) {
          if (scope === 'always') handler.applyAlways?.(row.target);
          if (scope === 'session' && this.options.isLive(row.sessionId)) this.addGrant(row, 'allow');
        }
      } finally {
        // An "Always" that the owner cannot set fails the decision, and the allow stands.
        this.resolveItem(row, 'approved');
        this.announce(row, () => row.result);
      }
      return this.record(row);
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      this.deny(row, error.reason, error.message);
      return this.record(row);
    } finally {
      row.deciding = row.acting = false;
      const settle = row.settlementRequested;
      row.settlementRequested = false;
      if (settle && !this.disposed && row.state === 'pending') {
        void this.settle(requestId).catch(() => undefined);
      }
      // The timer can have passed while the action ran, so a request that is still open gets a new one.
      if (!this.disposed && row.state === 'pending') this.armExpiry(row);
    }
  }

  /** The quit of the app can overtake a decision: the request then stays open for the user. */
  private refuseAfterDispose(): void {
    if (this.disposed) throw new AccessError('invalid_state', 'the app is closing; the request stays open');
  }

  async result(caller: Caller & { kind: 'mcp' }, requestId: string, waitSeconds: number, signal: AbortSignal): Promise<AccessResultValue> {
    const row = this.rows.get(requestId);
    if (!row || row.sessionId !== caller.sessionId) throw new AccessError('not_found', `no access request ${requestId}`);
    this.expireIfDue(row);
    if (row.state === 'pending' && waitSeconds > 0) await this.untilDecided(row, waitSeconds * 1000, signal);
    if (row.state === 'allowed' && !row.performed) await this.performOnce(row, caller.folderId);
    return this.valueOf(row);
  }

  detail(requestId: string): Promise<AccessDetail> {
    const row = this.require(requestId);
    return this.handlerOf(row).detail(this.record(row));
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

  private endUnread(match: (row: Row) => boolean): void {
    for (const row of this.rows.values()) {
      if (row.state === 'allowed' && !row.performed && (row.action === 'note.read' || row.action === 'mount.read') && !row.performing && match(row)) this.deny(row, 'stale', 'The user took the access back.');
    }
  }

  refresh(requestId: string): void {
    this.emit(this.require(requestId));
  }

  withdrawTarget(targetId: string): void {
    for (const row of this.rows.values()) {
      if (row.target.id === targetId && row.state === 'pending') this.end(row, 'withdrawn', 'superseded', { access: 'denied', requestId: row.requestId, reason: 'stale', message: 'The target was removed.' });
    }
    this.grantStore.endTarget(targetId);
  }

  withdrawAction(action: AccessAction): void {
    for (const row of this.rows.values()) {
      if (row.action === action && row.state === 'pending') this.end(row, 'withdrawn', 'superseded', { access: 'denied', requestId: row.requestId, reason: 'stale', message: ACCESS_WITHDRAWN_TEXT });
    }
  }

  /** The session's process ended: its grants and quiet denies go, its pending reads and removals expire, its calls close. */
  sessionEnded(sessionId: SessionId): void {
    this.grantStore.endSession(sessionId);
    for (const row of this.rows.values()) {
      if (row.sessionId !== sessionId || row.state !== 'pending') continue;
      if (OPEN_AFTER_SESSION_EXIT.includes(row.action)) this.closeCalls(row);
      else this.end(row, 'expired', 'superseded', this.pending(row));
    }
  }

  get(requestId: string): AccessRequestRecord | undefined {
    const row = this.rows.get(requestId);
    return row ? this.record(row) : undefined;
  }

  openRequestId(sessionId: SessionId, action: AccessAction, targetId: string): string | undefined {
    return this.fresh(this.findOpen(sessionId, action, targetId, ''))?.requestId;
  }

  subscribe(listener: (record: AccessRequestRecord) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeGrants(listener: (sessionId: SessionId) => void): Unsubscribe {
    return this.grantStore.subscribe(listener);
  }

  private findOpen(sessionId: SessionId, action: AccessAction, targetId: string, path: string, canJoin: (row: Row) => boolean = () => true): Row | undefined {
    return [...this.rows.values()].find((row) => row.state === 'pending' && row.sessionId === sessionId && row.action === action && row.target.id === targetId && accessPathOf(row.target) === path && canJoin(row));
  }

  private open(caller: Caller & { kind: 'mcp' }, handler: AccessActionHandler, target: AccessTarget, input: Record<string, unknown>): Row {
    const { sessionId } = caller;
    const openCount = [...this.rows.values()].filter((row) => row.sessionId === sessionId && row.state === 'pending').length;
    if (openCount >= ACCESS_OPEN_PER_SESSION) throw new AccessError('limit_reached', accessOpenLimitText(handler.action));
    const cutoff = this.now().getTime() - ACCESS_WINDOW_MS;
    const recent = (this.recent.get(sessionId) ?? []).filter((time) => time > cutoff);
    if (recent.length >= ACCESS_REQUESTS_PER_WINDOW) throw new AccessError('limit_reached', 'too many access requests in a short time');
    recent.push(this.now().getTime());
    this.recent.set(sessionId, recent);

    // A request whose decision runs holds the dedupe key of its target, so one opened meanwhile gets a key of its own.
    const key = accessDedupeKey(sessionId, handler.action, target);
    const held = [...this.rows.values()].some((row) => row.state === 'pending' && row.sessionId === sessionId && row.action === handler.action && row.target.id === target.id && accessPathOf(row.target) === accessPathOf(target));
    const text = handler.itemText?.(input) ?? ACCESS_ITEM_TEXT[handler.action];
    const title = cleanLine(this.options.sessionTitle(sessionId) ?? 'A session');
    const { item } = this.options.inbox.post({
      folderId: caller.folderId,
      kind: 'approval',
      urgency: 'high',
      source: 'app',
      origin: ACCESS_ITEM_ORIGIN,
      sessionId,
      linkNodeId: target.nodeId,
      message: `${cutAtCharacter(title, Math.max(1, MESSAGE_MAX - text.length - 1))} ${text}`,
      textAuthor: 'app',
      payload: { action: handler.action, targetKind: target.kind, targetId: target.id },
      dedupeKey: held ? `${key}:${randomUUID()}` : key,
    });
    const created = this.now();
    const hours = this.options.settings().requestHours;
    const row: Row = {
      requestId: item.id,
      sessionId,
      action: handler.action,
      target,
      input,
      offered: handler.offered(target, sessionId),
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + hours * 3_600_000).toISOString(),
      state: 'pending',
      scope: undefined,
      reason: undefined,
      message: undefined,
      performed: false,
      deciding: false,
      acting: false,
      performing: undefined,
      callState: 'waiting',
      delivery: 'none',
      decidedAt: undefined,
      result: undefined,
      calls: new Set(),
      watchers: new Set(),
      timer: undefined,
    };
    this.armExpiry(row);
    this.rows.set(row.requestId, row);
    return row;
  }

  private armExpiry(row: Row): void {
    if (row.timer) clearTimeout(row.timer);
    row.timer = setTimeout(() => {
      if (!row.acting) this.end(row, 'expired', 'expired');
    }, Math.max(0, Date.parse(row.expiresAt) - this.now().getTime()));
    unref(row.timer);
  }

  private wait<R>(row: Row, signal: AbortSignal): Promise<R | AccessCallResult> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const leave = (value: unknown, state: AccessCallState): void => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        row.calls.delete(settle);
        if (row.calls.size === 0 && row.callState === 'waiting') row.callState = state;
        this.emit(row);
        resolve(value as R | AccessCallResult);
      };
      const settle: CallSettle = (value, state = 'returned') => leave(value, state);
      const onAbort = (): void => leave(this.pending(row), 'closed');
      row.calls.add(settle);
      row.callState = 'waiting';
      this.emit(row);
      const waitMs = this.options.settings().waitSeconds * 1000;
      if (signal.aborted) onAbort();
      else if (waitMs <= 0) leave(this.pending(row), 'returned');
      else {
        timer = setTimeout(() => leave(this.pending(row), 'returned'), waitMs);
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private untilDecided(row: Row, ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        row.watchers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      row.watchers.add(done);
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, { once: true });
    });
  }

  private async checkExpected(row: Row, handler: AccessActionHandler, expected: AccessExpected): Promise<void> {
    const detail = await handler.detail(this.record(row));
    handler.validate?.(this.record(row));
    const moved =
      (expected.revision !== undefined && detail.diff?.revision !== expected.revision) ||
      (expected.sha256 !== undefined && detail.diff?.sha256 !== expected.sha256) ||
      (expected.digest !== undefined && detail.digest !== expected.digest);
    if (moved) throw new AccessError('refused', 'the target changed after the card showed it; decide on the new card');
  }

  /** Runs an allowed read once; a second `result` while it runs waits for the same run. */
  private performOnce(row: Row, folderId: string): Promise<void> {
    if (this.options.folderOf) {
      const current = this.options.folderOf(row.sessionId);
      if (current === undefined) { this.deny(row, 'scope', 'the session has no folder'); return Promise.resolve(); }
      folderId = current;
    }
    row.performing ??= this.perform(row, this.handlerOf(row), {}, folderId)
      .then(() => undefined)
      .finally(() => {
        row.performing = undefined;
      });
    return row.performing;
  }

  private passesScope(row: Row): boolean {
    try {
      const request = this.record(row);
      if (request.target.kind === 'session') requireRelatedSession(this.options.related, request);
      const folderId = this.options.inbox.get(row.requestId)?.folderId;
      if (request.target.kind !== 'session' && this.options.inScope && (folderId == null || !this.options.inScope(request.target, folderId))) throw new AccessRefusal('scope', 'the target is outside the folder of the session');
      return true;
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      this.deny(row, error.reason, error.message);
      return false;
    }
  }

  /** Runs the action. Returns false when it refused: the request then ended `denied`. */
  private async perform(row: Row, handler: AccessActionHandler, expected: AccessExpected, folderId?: string): Promise<boolean> {
    try {
      const request = this.record(row);
      if (request.target.kind === 'session') requireRelatedSession(this.options.related, request);
      const currentFolder = folderId ?? this.options.inbox.get(row.requestId)?.folderId ?? undefined;
      if (request.target.kind !== 'session' && this.options.inScope && (currentFolder == null || !this.options.inScope(request.target, currentFolder))) throw new AccessRefusal('scope', 'the target is outside the folder of the session');
      row.result = await handler.perform(request, expected, currentFolder);
    } catch (error) {
      row.acting = false;
      this.refuseAfterDispose();
      this.expireIfDue(row);
      if (error instanceof AccessError && error.code === 'refused') throw error;
      const reason = error instanceof AccessRefusal ? error.reason : 'failed';
      const message = error instanceof AccessRefusal ? error.message : undefined;
      this.deny(row, reason, message);
      return false;
    }
    row.performed = true;
    return true;
  }

  /** The open request, or `undefined` after it expired here because its time had passed while no timer ran. */
  private fresh(row: Row | undefined): Row | undefined {
    if (row !== undefined) this.expireIfDue(row);
    return row?.state === 'pending' ? row : undefined;
  }

  /** Ends a pending request whose time has passed while no timer ran, as after a sleep. */
  private expireIfDue(row: Row): void {
    if (row.state === 'pending' && !row.acting && Date.parse(row.expiresAt) <= this.now().getTime()) this.end(row, 'expired', 'expired');
  }

  private deny(row: Row, reason: AccessDenyReason, message: string | undefined): void {
    if (row.state !== 'pending' && row.state !== 'allowed') return;
    this.finishDenied(row, reason, message);
    if (reason === 'user' && QUIET_DENY_ACTIONS.includes(row.action) && this.options.isLive(row.sessionId)) this.addGrant(row, 'deny');
  }

  private finishDenied(row: Row, reason: AccessDenyReason, message: string | undefined): void {
    this.finish(row, 'denied', { reason, ...(message === undefined ? {} : { message }) });
    this.resolveItem(row, 'denied');
    this.handlerOf(row).ended?.(this.record(row));
    this.announce(row, () => this.deniedCall(row));
  }

  /**
   * The row leaves `pending` without a decision of the user: expiry, a removed target, a withdrawn action, the end of its session.
   * The session is told as of a decision, and the calls that wait get `answer`. A session that ended the request by its own exit is told nothing.
   */
  private end(row: Row, state: 'expired' | 'withdrawn', resolution: 'expired' | 'superseded', answer?: unknown): void {
    if (row.state !== 'pending') return;
    this.finish(row, state, {});
    this.resolveItem(row, resolution);
    this.handlerOf(row).ended?.(this.record(row));
    if (state === 'withdrawn' || resolution === 'expired') this.announce(row, () => answer ?? this.expiredCall(row));
    else this.closeCalls(row, answer);
  }

  private finish(row: Row, state: AccessState, fields: { scope?: AccessScope; reason?: AccessDenyReason; message?: string }): void {
    if (row.timer) clearTimeout(row.timer);
    row.timer = undefined;
    row.state = state;
    row.scope = fields.scope;
    row.reason = fields.reason;
    row.message = fields.message;
    row.decidedAt = this.now().toISOString();
    for (const watcher of [...row.watchers]) watcher();
  }

  /** Tells the end of the request to the waiting calls, or to the session through the notice planner when no call waits. */
  private announce(row: Row, answer: () => unknown): void {
    if (row.calls.size > 0) {
      row.delivery = 'in_call';
      const value = answer();
      for (const settle of [...row.calls]) settle(value);
      return;
    }
    row.delivery = 'none';
    this.emit(row);
    this.options.delivery.enqueue({
      recordId: row.requestId,
      source: 'access',
      sessionId: row.sessionId,
      ...accessEndLines(row),
      onDelivered: (delivery: NoticeDeliveryKind) => {
        row.delivery = delivery;
        this.emit(row);
      },
    });
  }

  private closeCalls(row: Row, answer: unknown = this.pending(row)): void {
    for (const settle of [...row.calls]) settle(answer, 'closed');
    this.emit(row);
  }

  /** An item the user dismissed or another path resolved is done already; the request does not fail on that. */
  private resolveItem(row: Row, resolution: 'approved' | 'denied' | 'expired' | 'superseded'): void {
    try {
      this.options.inbox.resolve(row.requestId, resolution);
    } catch (error) {
      if (!(error instanceof InboxError)) throw error;
    }
  }

  private deniedCall(row: Row): AccessCallResult {
    return { access: 'denied', requestId: row.requestId, reason: row.reason ?? 'user', ...(row.message === undefined ? {} : { message: row.message }) };
  }

  private expiredCall(row: Row): AccessCallResult {
    return { access: 'denied', requestId: row.requestId, reason: 'stale', message: ACCESS_EXPIRED_TEXT };
  }

  private pending(row: Row): AccessCallResult {
    return { access: 'pending', requestId: row.requestId, note: ACCESS_PENDING_NOTE };
  }

  private valueOf(row: Row): AccessResultValue {
    if (row.state !== 'pending') {
      this.options.delivery.cancel(row.requestId);
      row.delivery = 'read';
      this.emit(row);
    }
    if (row.state === 'allowed') return { requestId: row.requestId, state: 'allowed', scope: row.scope ?? 'once', ...(row.result === undefined ? {} : { result: row.result }) };
    if (row.state === 'denied') return { requestId: row.requestId, state: 'denied', reason: row.reason ?? 'user', ...(row.message === undefined ? {} : { message: row.message }) };
    return { requestId: row.requestId, state: row.state };
  }

  private addGrant(row: Row, effect: 'allow' | 'deny'): void {
    this.grantStore.add({ sessionId: row.sessionId, action: row.action, target: row.target, effect, requestId: row.requestId, createdAt: this.now().toISOString() });
  }

  private handlerOf(row: Row): AccessActionHandler {
    const handler = this.handlers.get(row.action);
    if (!handler) throw new AccessError('invalid', `no owner handles ${row.action}`);
    return handler;
  }

  private require(requestId: string): Row {
    const row = this.rows.get(requestId);
    if (!row) throw new AccessError('not_found', `no access request ${requestId}`);
    return row;
  }

  private emit(row: Row): void {
    const record = this.record(row);
    for (const listener of [...this.listeners]) listener(record);
  }

  private record(row: Row): AccessRequestRecord {
    return {
      requestId: row.requestId,
      sessionId: row.sessionId,
      action: row.action,
      target: row.target,
      input: row.input,
      offered: row.offered,
      state: row.state,
      ...(row.scope === undefined ? {} : { scope: row.scope }),
      ...(row.reason === undefined ? {} : { reason: row.reason }),
      ...(row.message === undefined ? {} : { message: row.message }),
      performed: row.performed,
      callState: row.callState,
      delivery: row.delivery,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      ...(row.decidedAt === undefined ? {} : { decidedAt: row.decidedAt }),
    };
  }
}
