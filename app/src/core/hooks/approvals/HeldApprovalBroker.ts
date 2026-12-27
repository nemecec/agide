import { randomUUID } from 'node:crypto';
import { startsWithTaskNotification } from '../../agents/normalise/taskNotification';
import type { Unsubscribe } from '../../events/EventBus';
import { requestHash } from '../../inbox/itemText';
import type { SessionId } from '../../session/types';
import { HOOK_DENY_MESSAGE_MAX, type HookApproval, type HookApprovalBroker, type HookEndpoint, type HookEventName, type HookReply, type HookRequest, type PermissionDecision } from '../types';
import { approvalKey } from './heldItem';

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
  /** The open approval item that the hook mapper posted for this one request, by the key that `pending` gave it. */
  itemFor(sessionId: SessionId, cardKey: string): string | undefined;
  /** Ends the approval item; an item that is done already stays as it is. */
  resolveItem(itemId: string, resolution: 'approved' | 'denied' | 'expired' | 'superseded'): void;
  /** The wait ran out and the decision went back to the terminal dialog: the reminder of 0043 section 4.2. */
  expired(approval: HookApproval, waitMinutes: number): void;
  /** The call of an expired request ran, so its dialog was answered in the terminal, and no other expired request of the session waits there. */
  ran(approval: HookApproval): void;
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
  /** The subagent that asked. */
  readonly agentId: string | undefined;
  /** Equal for equal calls of a session. */
  readonly key: string;
  /** The key of the card, which no other request has. */
  readonly cardKey: string;
  readonly waitMinutes: number;
  settle?: ((reply: HookReply | undefined) => void) | undefined;
  expiry?: ReturnType<typeof setTimeout> | undefined;
  grace?: ReturnType<typeof setTimeout> | undefined;
}

/** What a turn told of one of its calls: that it was announced and did not run yet, or that it asked. */
interface Told {
  readonly sessionId: SessionId;
  /** The subagent of the call or the request. */
  readonly agentId: string | undefined;
  /** Equal for equal calls and their requests. Changes when the run of a call shows that another hook changed its input. */
  key: string;
  /** The `tool_use_id` of an announced call. The app learns nothing of a call that is refused or fails, so such a call stays. */
  readonly callId?: string;
  /** A request that no run was counted for. An answered or closed one stays, since its call can run. */
  readonly request?: Held;
  /** An equal request followed so soon after the close of this one that it can be the same, asked again. */
  repeatable?: boolean;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
const toolOf = (payload: Readonly<Record<string, unknown>>): string => text(payload['tool_name']) ?? 'a tool';
const keyOf = (sessionId: SessionId, hash: string): string => `${sessionId}:${hash}`;

/**
 * Holds the `PermissionRequest` of a PTY session open until the user answers on the card, the CLI closes the request,
 * or the `hooks.approvalWaitMinutes` of the session's launch passes (0043 section 4.2). The first answer wins. The only replies are the user's
 * decision and `{}` at the limit, which hands the decision back to the terminal dialog; the app never allows or
 * denies on its own, and no agent text becomes part of a reply. Each request has a card of its own, also when an equal
 * one waits, so an answer reaches one request.
 * An allow on an app card grants one approval for its revision, handed out once by `takeCardApproval`.
 */
export class HeldApprovalBroker implements HookApprovalBroker {
  readonly id = 'hook-approvals';
  readonly events: readonly HookEventName[] = ['PermissionRequest'];
  private port: ApprovalPort | undefined;
  private disposed = false;
  private readonly byRequest = new WeakMap<HookRequest, Held>();
  /** Requests seen by the listener that wait for their reply. */
  private readonly unreplied = new Set<Held>();
  private readonly byItem = new Map<string, Held>();
  /** In arrival order: the requests that wait, those whose dialog the limit left to the terminal, and those in their grace time. */
  private readonly live = new Set<Held>();
  /**
   * In arrival order. `PermissionRequest` names no call, so only this order tells which calls a request can be of: those
   * that were announced before it with its input and have no request.
   */
  private told: readonly Told[] = [];
  /**
   * The sessions whose CLI names the subagent in a `PermissionRequest`, which is documented and not probed. Equal calls of
   * two agents count apart from the first such request on. Before it, a request can be of any agent.
   */
  private readonly named = new Set<SessionId>();
  /** The key that calls of the turn ask with, by the key that they are announced with, where another hook changes the input between the two. */
  private readonly changed = new Map<string, string>();
  /** The wait of each session's current process: the CLI's entry timeout of `PermissionRequest` was written from it at the launch. */
  private readonly launchWaits = new Map<SessionId, number>();
  /** Approvals no call has taken: one per answered request and revision (0054 section 3.4). */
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
    this.named.delete(sessionId);
    this.turnEnded(sessionId);
    for (const held of this.unreplied) {
      if (held.approval.sessionId !== sessionId) continue;
      held.approval = { ...held.approval, state: 'closed' };
      this.unreplied.delete(held);
    }
  }

  /** The hold of the latest request that the listener saw and whose reply has not started, for the mapper's approval item; `cardKey` is the key of that item. */
  pending(sessionId: SessionId, toolName: string, input: unknown, agentId?: string): (Pick<HookApproval, 'openedAt' | 'expiresAt'> & { readonly cardKey: string }) | undefined {
    const key = keyOf(sessionId, requestHash(toolName, input));
    const held = [...this.unreplied].findLast((other) => other.key === key && other.agentId === agentId);
    return held === undefined ? undefined : { cardKey: held.cardKey, openedAt: held.approval.openedAt, expiresAt: held.approval.expiresAt };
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
    this.unreplied.delete(held);
    const itemId = this.port?.itemFor(held.approval.sessionId, held.cardKey);
    if (itemId === undefined) return undefined;
    held.approval = { ...held.approval, itemId };
    this.byItem.set(itemId, held);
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
    const held = this.byItem.get(itemId);
    if (held === undefined) throw new ApprovalError('not_found', `no held permission request for item ${itemId}`);
    if (Date.parse(held.approval.expiresAt) <= this.now().getTime()) this.expire(held);
    if (held.approval.state !== 'waiting') throw new ApprovalError('not_waiting', `the permission request is ${held.approval.state}, not waiting`);
    if (decision.behavior === 'deny' && decision.message !== undefined && decision.message.length > HOOK_DENY_MESSAGE_MAX) {
      throw new ApprovalError('invalid', `a deny message holds at most ${HOOK_DENY_MESSAGE_MAX} characters`);
    }
    const shown = decision.behavior === 'allow' ? this.port?.revisionOf(itemId) : undefined;
    if (decision.behavior === 'allow' && shown !== revision) throw new ApprovalError('superseded', 'The card changed after it was shown. Read it again before you allow it.');
    // Built from the user's choice alone, so nothing of the request goes back to the CLI.
    const answer: PermissionDecision = decision.behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', ...(decision.message === undefined ? {} : { message: decision.message }) };
    if (shown !== undefined) this.cardApprovals = [...this.cardApprovals, this.approvalOf(held, shown)];
    this.end(held, 'answered', { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: answer } });
    this.goesOn(held.approval.sessionId);
    this.port?.resolveItem(itemId, answer.behavior === 'allow' ? 'approved' : 'denied');
    return held.approval;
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
    return this.byItem.get(itemId)?.approval;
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
    this.unreplied.clear();
    this.told = [];
    this.changed.clear();
    this.offEndpoint();
    this.launchWaits.clear();
    this.named.clear();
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
        // The result of a background agent comes as a prompt too, and ends nothing.
        if (startsWithTaskNotification(text(payload['prompt']) ?? '')) return;
        this.dropCardApprovals(sessionId);
        return this.turnBegan(sessionId);
      case 'PermissionRequest':
        return this.open(request);
      case 'PreToolUse':
      case 'PostToolUse': {
        const key = keyOf(sessionId, requestHash(toolOf(payload), payload['tool_input']));
        const callId = text(payload['tool_use_id']);
        const agentId = text(payload['agent_id']);
        if (request.event === 'PostToolUse') this.ran(sessionId, key, callId, agentId);
        else if (callId !== undefined && this.announced(sessionId, callId) === undefined) this.told = [...this.told, { sessionId, agentId, key: this.changed.get(key) ?? key, callId }];
        return;
      }
      case 'Stop':
      case 'StopFailure':
        this.dropCardApprovals(sessionId);
        return this.turnEnded(sessionId);
      default:
    }
  }

  private requestWaits(sessionId: SessionId): boolean {
    return [...this.unreplied, ...this.live].some((held) => held.approval.sessionId === sessionId && held.approval.state === 'waiting');
  }

  /** The dialog of the request can wait in the terminal: the app holds the request, or let it go at the limit. */
  private inTerminal(held: Held): boolean {
    return this.live.has(held) && held.approval.state !== 'closed';
  }

  private dialogsOf(sessionId: SessionId): Held[] {
    return [...this.live].filter((held) => held.approval.sessionId === sessionId && this.inTerminal(held));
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
    const key = keyOf(sessionId, hash);
    const agentId = text(payload['agent_id']);
    if (agentId !== undefined) this.named.add(sessionId);
    const held: Held = {
      agentId,
      key,
      cardKey: approvalKey(sessionId, hash, randomUUID()),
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
    this.asked(held, text(payload['tool_use_id']));
    this.goesOn(sessionId);
    this.byRequest.set(request, held);
    this.unreplied.add(held);
  }

  /** Equal for the calls and requests that the terminal and the app cannot tell apart. */
  private groupOf(each: Pick<Told, 'sessionId' | 'agentId' | 'key'>): string {
    return this.named.has(each.sessionId) ? `${each.key}:${each.agentId ?? ''}` : each.key;
  }

  private announced(sessionId: SessionId, callId: string): Told | undefined {
    return this.told.find((each) => each.sessionId === sessionId && each.callId === callId);
  }

  private forgetTold(gone: Told | undefined): void {
    this.told = this.told.filter((each) => each !== gone);
  }

  private asked(held: Held, callId: string | undefined): void {
    const { agentId, approval: { sessionId } } = held;
    if (callId !== undefined) {
      this.forgetTold(this.announced(sessionId, callId));
      const key = `${held.key}:${callId}`;
      this.told = [...this.told, { sessionId, agentId, key, callId }, { sessionId, agentId, key, request: held }];
      return;
    }
    const asks: Told = { sessionId, agentId, key: held.key, request: held };
    for (const each of this.told) if (this.groupOf(each) === this.groupOf(asks) && each.request?.grace !== undefined) each.repeatable = true;
    this.told = [...this.told, asks];
  }

  /** The requests that no announced equal call is left for: their `PreToolUse` did not reach the app, or another hook changed the input after it. */
  private uncalled(group: string): Told[] {
    let calls = 0;
    return this.told.filter((each) => {
      if (this.groupOf(each) !== group) return false;
      if (each.request === undefined) calls += 1;
      else if (calls === 0) return true;
      else calls -= 1;
      return false;
    });
  }

  /**
   * A call ran. When the calls that are left are fewer than the requests, one request is over: one that came after the
   * call was announced and that the other calls do not need. First it is one that was answered or closed, then the
   * oldest, since the terminal shows its dialogs one by one in their order. A request that may still wait keeps its card,
   * so where no event tells which requests have a call, all of them are possible.
   */
  private ran(sessionId: SessionId, key: string, callId: string | undefined, agentId: string | undefined): void {
    const call = callId === undefined ? undefined : this.announced(sessionId, callId);
    if (call !== undefined && call.key !== key) this.askedWith(call, key);
    const equal = this.groupOf(call ?? { sessionId, agentId, key });
    this.forgetRepeated(equal);
    // A run that names no announced call is of a request without one.
    const before = Math.max(0, this.uncalled(equal).length - (call === undefined ? 1 : 0));
    const since = call === undefined ? 0 : this.told.indexOf(call);
    this.forgetTold(call);
    const uncalled = this.uncalled(equal);
    if (uncalled.length === before) return;
    const first = uncalled.find((each) => this.told.indexOf(each) >= since)!;
    // The first one can be of a call that was announced with another input when more such calls than requests came before it.
    const unsure = call === undefined || this.changeable(first).length > uncalled.indexOf(first);
    const last = unsure ? uncalled.at(-1)! : first;
    const possible = this.told.slice(since, this.told.indexOf(last) + 1).filter((each) => this.groupOf(each) === equal && each.request !== undefined);
    const over = possible.find((each) => !this.inTerminal(each.request!)) ?? possible[0]!;
    this.forgetTold(over);
    this.ranOf(over.request!);
  }

  /** The call of the request ran. By the order of the dialogs an answer in the terminal also ends the equal requests before it, whose calls failed or still run. */
  private ranOf(held: Held): void {
    if (held.grace !== undefined) this.answeredThere(held);
    const { sessionId } = held.approval;
    const groupOf = (each: Held): string => this.groupOf({ ...each, sessionId });
    const dialogs = this.dialogsOf(sessionId).filter((other) => groupOf(other) === groupOf(held));
    for (const answered of dialogs.slice(0, dialogs.indexOf(held) + 1)) this.answeredThere(answered);
  }

  /** The CLI can repeat a request that closed just before. Where no call is left for a later request, it did, and the later one takes the place of the closed one. */
  private forgetRepeated(group: string): void {
    for (const each of this.uncalled(group)) {
      const uncalled = this.uncalled(group);
      const earlier = this.told.slice(0, this.told.indexOf(each));
      this.forgetTold(earlier.findLast((other) => this.groupOf(other) === group && other.repeatable && !uncalled.includes(other)));
    }
  }

  /** The calls before the request whose input another hook can have changed to that of the request: those of which none asked with the announced one. */
  private changeable(request: Told): Told[] {
    const earlier = this.told.slice(0, this.told.indexOf(request));
    const asked = new Set(this.told.filter((each) => each.request !== undefined).map((each) => each.key));
    return earlier.filter((each) => each.sessionId === request.sessionId && this.groupOf({ ...each, key: request.key }) === this.groupOf(request) && each.callId !== undefined && each.key !== request.key && !asked.has(each.key));
  }

  /**
   * Another hook changed the input of a call after its `PreToolUse`. Where no request has the announced input, all calls of the turn
   * that are announced with it ask with the changed one. Where fewer requests than calls have it, the hook left other calls alone.
   */
  private askedWith(call: Told, changed: string): void {
    const equal = this.told.filter((each) => each.key === call.key);
    const requests = equal.filter((each) => each.request !== undefined).length;
    if (requests === 0) {
      this.changed.set(call.key, changed);
      for (const each of equal) each.key = changed;
    } else if (equal.length - requests > requests) call.key = changed;
  }

  private forgetChanges(sessionId: SessionId): void {
    for (const key of this.changed.keys()) if (key.startsWith(keyOf(sessionId, ''))) this.changed.delete(key);
  }

  /** The user answered the dialog in the terminal. One reminder stands for all dialogs that the limit left there. */
  private answeredThere(held: Held): void {
    const { state, itemId, sessionId } = held.approval;
    this.release(held);
    if (state !== 'expired') this.port?.resolveItem(itemId, 'superseded');
    else if (!this.dialogsOf(sessionId).some((other) => other.approval.state === 'expired')) this.port?.ran(held.approval);
  }

  /** An Esc ends a turn without a `Stop`, so what the turn before announced, was allowed or left to the terminal does not run. A request that waits keeps its calls. */
  private turnBegan(sessionId: SessionId): void {
    this.goesOn(sessionId);
    this.forgetChanges(sessionId);
    const waiting = this.told.filter((each) => each.request?.approval.state === 'waiting').map((each) => each.key);
    this.told = this.told.filter((each) => each.sessionId !== sessionId || waiting.includes(each.key));
    for (const held of this.live) if (held.approval.sessionId === sessionId && held.approval.state !== 'waiting') this.live.delete(held);
  }

  /** The turn or the process ended: no request of the session waits and none of its calls runs. */
  private turnEnded(sessionId: SessionId): void {
    this.told = this.told.filter((each) => each.sessionId !== sessionId);
    this.forgetChanges(sessionId);
    for (const held of [...this.live]) if (held.approval.sessionId === sessionId) this.release(held);
  }

  /** Ends the wait of a request without a decision. A close that came before it was no refusal. */
  private release(held: Held): void {
    clearTimeout(held.grace);
    held.grace = undefined;
    if (held.approval.state === 'waiting') this.end(held, 'closed', undefined);
    this.live.delete(held);
  }

  /** The session asks again, or a request of it got its answer: a close just before it was not the end of the turn, so only its card ends. */
  private goesOn(sessionId: SessionId): void {
    for (const held of [...this.live]) {
      if (held.grace === undefined || held.approval.sessionId !== sessionId) continue;
      this.release(held);
      this.port?.resolveItem(held.approval.itemId, 'superseded');
    }
  }

  private closed(held: Held): void {
    if (held.approval.state !== 'waiting') return;
    this.end(held, 'closed', undefined, true);
    held.grace = setTimeout(() => {
      held.grace = undefined;
      this.live.delete(held);
      // The close signal ends the wait of the whole session, so while another of its dialogs waits only this card ends.
      if (this.dialogsOf(held.approval.sessionId).length > 0) return this.port?.resolveItem(held.approval.itemId, 'superseded');
      for (const listener of [...this.dismissedListeners]) listener(held.approval);
    }, this.closeGraceMs);
  }

  private expire(held: Held): void {
    if (held.approval.state !== 'waiting') return;
    this.end(held, 'expired', {}, true);
    this.port?.resolveItem(held.approval.itemId, 'expired');
    this.port?.expired(held.approval, held.waitMinutes);
  }

  private end(held: Held, state: HookApproval['state'], reply: HookReply | undefined, keepLive = false): void {
    clearTimeout(held.expiry);
    held.approval = { ...held.approval, state };
    if (!keepLive) this.live.delete(held);
    const settle = held.settle;
    held.settle = undefined;
    settle?.(reply);
    this.emit(held);
    this.prune();
  }

  private emit(held: Held): void {
    for (const listener of [...this.listeners]) listener(held.approval);
  }

  private prune(): void {
    if (this.byItem.size <= ENDED_KEPT) return;
    for (const [itemId, held] of this.byItem) {
      if (this.byItem.size <= ENDED_KEPT) return;
      if (!this.live.has(held)) this.byItem.delete(itemId);
    }
  }
}
