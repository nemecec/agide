import type { Unsubscribe } from '../../events/EventBus';
import { requestHash } from '../../inbox/itemText';
import type { SessionId } from '../../session/types';
import { HOOK_DENY_MESSAGE_MAX, type HookApproval, type HookApprovalBroker, type HookEndpoint, type HookEventName, type HookReply, type HookRequest, type PermissionDecision } from '../types';

/** A close of the held request that no `PostToolUse` or `Stop` follows within this time was a refusal in the terminal (an Esc). */
export const CLOSE_GRACE_MS = 2000;
/** Ended approvals the broker remembers, so that a late answer is refused as not waiting and not as unknown. */
const ENDED_KEPT = 500;

export type ApprovalErrorCode = 'not_found' | 'not_waiting' | 'invalid' | 'superseded';

export class ApprovalError extends Error {
  constructor(
    readonly code: ApprovalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalError';
  }
}

/** What the broker needs from the inbox side; the inbox module connects it once the item store exists. */
export interface ApprovalPort {
  /** The revision of what the app wrote on the card, as the open item holds it; undefined for a card with the agent's text. */
  revisionOf(itemId: string): string | undefined;

  /** The app holds the permission requests of PTY sessions only; stream-json sessions answer through `can_use_tool` (0037). */
  isPty(sessionId: SessionId): boolean;
  /** The open approval item that the hook mapper posted for this request, if there is one. */
  itemFor(sessionId: SessionId, toolName: string, input: unknown, agentId?: string): string | undefined;
  /** Ends the approval item; an item that is done already stays as it is. */
  resolveItem(itemId: string, resolution: 'approved' | 'denied' | 'expired' | 'superseded'): void;
  /** The wait ran out and the decision went back to the terminal dialog: the reminder of 0043 section 4.2. */
  expired(approval: HookApproval, waitMinutes: number): void;
  /** Whether an open approval item of the hooks or an open terminal-dialog reminder shows a dialog of the session. */
  dialogOpen(sessionId: SessionId): boolean;
}

export interface HeldApprovalBrokerOptions {
  readonly endpoint: Pick<HookEndpoint, 'subscribe'>;
  /** `hooks.approvalWaitMinutes` of the profile now; `launched` keeps the value a session's launch wrote. */
  readonly waitMinutes: () => number;
  readonly now?: () => Date;
  readonly closeGraceMs?: number;
}

interface Held {
  approval: HookApproval;
  readonly agentId: string | undefined;
  readonly key: string;
  readonly waitMinutes: number;
  settle?: ((reply: HookReply | undefined) => void) | undefined;
  expiry?: ReturnType<typeof setTimeout> | undefined;
  grace?: ReturnType<typeof setTimeout> | undefined;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
const toolOf = (payload: Readonly<Record<string, unknown>>): string => text(payload['tool_name']) ?? 'a tool';
const keyOf = (sessionId: SessionId, hash: string): string => `${sessionId}:${hash}`;

/**
 * Holds the `PermissionRequest` of a PTY session open until the user answers on the card, the CLI closes the request,
 * or the `hooks.approvalWaitMinutes` of the session's launch passes (0043 section 4.2). The first answer wins. The only replies are the user's
 * decision and `{}` at the limit, which hands the decision back to the terminal dialog; the app never allows or
 * denies on its own, and no agent text becomes part of a reply.
 * An allow on an app card grants one approval for its revision, handed out once by `takeCardApproval`.
 */
export class HeldApprovalBroker implements HookApprovalBroker {
  readonly id = 'hook-approvals';
  readonly events: readonly HookEventName[] = ['PermissionRequest'];
  private port: ApprovalPort | undefined;
  private disposed = false;
  private readonly byRequest = new WeakMap<HookRequest, Held>();
  /** Requests seen by the listener that wait for their reply, by session and request hash. */
  private readonly pendingByKey = new Map<string, Held>();
  private readonly byItem = new Map<string, Held[]>();
  private readonly live = new Set<Held>();
  /** The wait of each session's current process: the CLI's entry timeout of `PermissionRequest` was written from it at the launch. */
  private readonly launchWaits = new Map<SessionId, number>();
  /** Approvals no call has taken: one per answered item and revision (0054 section 3.4). */
  private cardApprovals: readonly { readonly sessionId: SessionId; readonly key: string; readonly revision: string; readonly until: number }[] = [];
  private readonly listeners = new Set<(approval: HookApproval) => void>();
  private readonly dismissedListeners = new Set<(approval: HookApproval) => void>();
  private readonly now: () => Date;
  private readonly closeGraceMs: number;
  private readonly offEndpoint: Unsubscribe;

  constructor(private readonly options: HeldApprovalBrokerOptions) {
    this.now = options.now ?? (() => new Date());
    this.closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;
    this.offEndpoint = options.endpoint.subscribe((request) => this.observe(request));
  }

  /** Connects the inbox side. Until then, and after the returned call, no request is held: the terminal dialog decides. */
  connect(port: ApprovalPort): Unsubscribe {
    this.port = port;
    return () => {
      if (this.port === port) this.port = undefined;
    };
  }

  /**
   * The session launches with the current wait in its hook settings: its CLI closes a `PermissionRequest` at that wait
   * and a minute (`approvalEntryTimeoutSeconds`). The broker holds the session's requests for that wait until the next
   * launch, so that a later, longer setting cannot outlast the entry timeout and turn the CLI's close into a refusal.
   */
  launched(sessionId: SessionId): void {
    this.dropCardApprovals(sessionId);
    this.launchWaits.set(sessionId, this.options.waitMinutes());
  }

  /** The session's hook token is revoked: its process is gone or never started, so its requests end without a decision. */
  forget(sessionId: SessionId): void {
    this.dropCardApprovals(sessionId);
    this.launchWaits.delete(sessionId);
    this.goneOn(sessionId, () => true);
    for (const [key, held] of this.pendingByKey) {
      if (held.approval.sessionId !== sessionId) continue;
      held.approval = { ...held.approval, state: 'closed' };
      this.pendingByKey.delete(key);
    }
  }

  /** The hold of a request that the listener saw and whose reply has not started, for the mapper's approval item. */
  pending(sessionId: SessionId, toolName: string, input: unknown): Pick<HookApproval, 'openedAt' | 'expiresAt'> | undefined {
    const held = this.pendingByKey.get(keyOf(sessionId, requestHash(toolName, input)));
    return held === undefined ? undefined : { openedAt: held.approval.openedAt, expiresAt: held.approval.expiresAt };
  }

  /**
   * Whether a permission dialog of the session may show: a request seen or held for the user, or an item of the inbox
   * side for one (a request the broker does not hold, or the reminder after the limit). Agents type nothing then (0043 section 16).
   */
  holdsDialog(sessionId: SessionId): boolean {
    if (this.requestWaits(sessionId)) return true;
    return this.port?.dialogOpen(sessionId) ?? false;
  }

  reply(request: HookRequest): Promise<HookReply | undefined> | undefined {
    if (this.disposed) return undefined;
    const held = this.byRequest.get(request);
    if (held === undefined) return undefined;
    if (held.approval.state !== 'waiting') return undefined;
    this.pendingByKey.delete(held.key);
    const itemId = this.port?.itemFor(held.approval.sessionId, held.approval.toolName, request.payload['tool_input'], typeof request.payload['agent_id'] === 'string' && request.payload['agent_id'] !== '' ? request.payload['agent_id'] : undefined);
    if (itemId === undefined) return undefined;
    held.approval = { ...held.approval, itemId };
    this.byItem.set(itemId, [...(this.byItem.get(itemId) ?? []), held]);
    this.live.add(held);
    if (request.signal.aborted) {
      this.closed(held);
      return undefined;
    }
    return new Promise<HookReply | undefined>((resolve) => {
      held.settle = resolve;
      const left = Math.max(0, Date.parse(held.approval.expiresAt) - this.now().getTime());
      held.expiry = setTimeout(() => this.expire(held), left);
      request.signal.addEventListener('abort', () => this.closed(held), { once: true });
      this.emit(held);
    });
  }

  answer(itemId: string, decision: PermissionDecision, revision?: string): HookApproval {
    const helds = this.byItem.get(itemId);
    if (helds === undefined || helds.length === 0) throw new ApprovalError('not_found', `no held permission request for item ${itemId}`);
    for (const held of helds) {
      if (Date.parse(held.approval.expiresAt) <= this.now().getTime()) this.expire(held);
    }
    const waiting = helds.filter((held) => held.approval.state === 'waiting');
    if (waiting.length === 0) throw new ApprovalError('not_waiting', `the permission request is ${helds.at(-1)!.approval.state}, not waiting`);
    if (decision.behavior === 'deny' && decision.message !== undefined && decision.message.length > HOOK_DENY_MESSAGE_MAX) {
      throw new ApprovalError('invalid', `a deny message holds at most ${HOOK_DENY_MESSAGE_MAX} characters`);
    }
    const shown = decision.behavior === 'allow' ? this.port?.revisionOf(itemId) : undefined;
    if (decision.behavior === 'allow' && shown !== revision) throw new ApprovalError('superseded', 'The card changed after it was shown. Read it again before you allow it.');
    // Built from the user's choice alone, so nothing of the request goes back to the CLI.
    const answer: PermissionDecision = decision.behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', ...(decision.message === undefined ? {} : { message: decision.message }) };
    if (shown !== undefined) this.cardApprovals = [...this.cardApprovals, this.approvalOf(waiting.at(-1)!, shown)];
    for (const held of waiting) this.end(held, 'answered', { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: answer } });
    this.port?.resolveItem(itemId, answer.behavior === 'allow' ? 'approved' : 'denied');
    return waiting.at(-1)!.approval;
  }

  /** Takes the user's approval of this very request on a card with this revision; each approval is taken once (0054 section 3.4). */
  takeCardApproval(sessionId: SessionId, toolName: string, input: unknown, revision: string): boolean {
    const key = keyOf(sessionId, requestHash(toolName, input));
    const index = this.cardApprovals.findIndex((approval) => approval.key === key && approval.revision === revision && approval.until > this.now().getTime());
    if (index < 0) return false;
    this.cardApprovals = this.cardApprovals.filter((_, position) => position !== index);
    return true;
  }

  get(itemId: string): HookApproval | undefined {
    const helds = this.byItem.get(itemId);
    return (helds?.findLast(held => held.approval.state === 'waiting') ?? helds?.at(-1))?.approval;
  }

  subscribe(listener: (approval: HookApproval) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The CLI closed a held request and neither the matching `PostToolUse` nor `Stop` followed within the grace time: a refusal in the terminal. */
  onDismissed(listener: (approval: HookApproval) => void): Unsubscribe {
    this.dismissedListeners.add(listener);
    return () => this.dismissedListeners.delete(listener);
  }

  /** Releases every held request with no decision and stops listening. */
  dispose(): void {
    this.disposed = true;
    this.pendingByKey.clear();
    this.offEndpoint();
    this.launchWaits.clear();
    this.cardApprovals = [];
    for (const held of [...this.live]) {
      clearTimeout(held.expiry);
      clearTimeout(held.grace);
      if (held.approval.state === 'waiting') this.end(held, 'closed', undefined);
    }
    this.live.clear();
  }

  /** The endpoint's listener: it runs for every request before any reply, in arrival order per session. */
  private observe(request: HookRequest): void {
    const { sessionId, payload } = request;
    switch (request.event) {
      case 'UserPromptSubmit':
        return this.dropCardApprovals(sessionId);
      case 'PermissionRequest':
        return this.open(request);
      case 'PostToolUse': {
        const hash = requestHash(toolOf(payload), payload['tool_input']);
        const agentId = text(payload['agent_id']);
        return this.goneOn(sessionId, (held) => held.key === keyOf(sessionId, hash) && (agentId === undefined || held.agentId === undefined || held.agentId === agentId));
      }
      case 'Stop':
      case 'StopFailure':
        this.dropCardApprovals(sessionId);
        return this.goneOn(sessionId, () => true);
      default:
    }
  }

  private requestWaits(sessionId: SessionId): boolean {
    return [...this.pendingByKey.values(), ...this.live].some((held) => held.approval.sessionId === sessionId && held.approval.state === 'waiting');
  }

  private approvalOf(held: Held, revision: string) {
    return { sessionId: held.approval.sessionId, key: held.key, revision, until: this.now().getTime() + held.waitMinutes * 60_000 };
  }

  private dropCardApprovals(sessionId: SessionId): void {
    this.cardApprovals = this.cardApprovals.filter((approval) => approval.sessionId !== sessionId);
  }

  private open(request: HookRequest): void {
    const { sessionId, payload } = request;
    if (this.port === undefined || !this.port.isPty(sessionId)) return;
    const toolName = toolOf(payload);
    const hash = requestHash(toolName, payload['tool_input']);
    const waitMinutes = this.launchWaits.get(sessionId) ?? this.options.waitMinutes();
    const opened = this.now();
    const held: Held = {
      agentId: text(payload['agent_id']),
      key: keyOf(sessionId, hash),
      waitMinutes,
      approval: {
        itemId: '',
        sessionId,
        toolName,
        requestHash: hash,
        state: 'waiting',
        openedAt: opened.toISOString(),
        expiresAt: new Date(opened.getTime() + waitMinutes * 60_000).toISOString(),
      },
    };
    this.byRequest.set(request, held);
    this.pendingByKey.set(held.key, held);
  }

  /** The tool ran or the turn ended: the request is answered in the terminal, and a close that came before it was no refusal. */
  private goneOn(sessionId: SessionId, matches: (held: Held) => boolean): void {
    for (const held of [...this.live]) {
      if (held.approval.sessionId !== sessionId || !matches(held)) continue;
      if (held.approval.state === 'waiting') this.end(held, 'closed', undefined);
      else if (held.grace !== undefined) {
        clearTimeout(held.grace);
        held.grace = undefined;
        this.live.delete(held);
      }
    }
  }

  private closed(held: Held): void {
    if (held.approval.state !== 'waiting') return;
    this.end(held, 'closed', undefined, true);
    held.grace = setTimeout(() => {
      held.grace = undefined;
      this.live.delete(held);
      // An equal request on the same card that waits, was answered or expired decides what the card and the session show.
      if (this.get(held.approval.itemId)?.state !== 'closed') return;
      // The close signal ends the wait of the whole session, so while another of its requests waits only this card ends.
      if (this.requestWaits(held.approval.sessionId)) return this.port?.resolveItem(held.approval.itemId, 'superseded');
      for (const listener of [...this.dismissedListeners]) listener(held.approval);
    }, this.closeGraceMs);
  }

  private expire(held: Held): void {
    if (held.approval.state !== 'waiting') return;
    this.end(held, 'expired', {});
    if (this.get(held.approval.itemId)?.state !== 'waiting') this.port?.resolveItem(held.approval.itemId, 'expired');
    this.port?.expired(held.approval, held.waitMinutes);
  }

  private end(held: Held, state: HookApproval['state'], reply: HookReply | undefined, keepLive = false): void {
    clearTimeout(held.expiry);
    held.approval = { ...held.approval, state };
    const helds = this.byItem.get(held.approval.itemId) ?? [];
    this.byItem.set(held.approval.itemId, [...helds.filter((other) => other !== held), held]);
    if (!keepLive) this.live.delete(held);
    const settle = held.settle;
    held.settle = undefined;
    settle?.(reply);
    this.emit(held);
    this.prune();
  }

  private emit(held: Held): void {
    for (const listener of [...this.listeners]) listener(this.byItem.get(held.approval.itemId)?.findLast(other => other.approval.state === 'waiting')?.approval ?? held.approval);
  }

  private prune(): void {
    if (this.byItem.size <= ENDED_KEPT) return;
    for (const [itemId, helds] of this.byItem) {
      if (this.byItem.size <= ENDED_KEPT) return;
      if (helds.every((held) => held.approval.state !== 'waiting' && !this.live.has(held))) this.byItem.delete(itemId);
    }
  }
}
