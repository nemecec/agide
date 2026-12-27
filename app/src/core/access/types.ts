import type { Unsubscribe } from '../events/EventBus';
import type { Caller } from '../commands/types';
import type { SessionId } from '../session/types';
import type { NodeId } from '../tree/types';

/**
 * Access requests (0043 section 4.10): an agent's call that a policy the user may lift refuses becomes an approval
 * item with Allow once, for this session, always, or Deny. One broker serves notes and mounts (0044), and requests about
 * a session: a label on its own session and a message to a task session it started.
 */

export const ACCESS_ACTIONS = ['note.read', 'note.change', 'note.remove', 'mount.read', 'mount.write', 'resource.define', 'session.label', 'message.reach'] as const;
export type AccessAction = (typeof ACCESS_ACTIONS)[number];
export type AccessScope = 'once' | 'session' | 'always';
export type AccessDecision = { readonly allow: AccessScope } | { readonly deny: true; readonly message?: string };
export type AccessDenyReason = 'user' | 'stale' | 'conflict' | 'scope' | 'failed';
export type AccessState = 'pending' | 'allowed' | 'denied' | 'expired' | 'withdrawn';
export type AccessCallState = 'waiting' | 'returned' | 'closed';
export type AccessDelivery = 'none' | 'in_call' | 'notice' | 'stdin' | 'context' | 'read' | 'failed';

/** The target kinds the table of requests allows. */
export const ACCESS_TARGET_KINDS = ['note', 'mount', 'resource', 'session'] as const;
export type AccessTargetKind = (typeof ACCESS_TARGET_KINDS)[number];

export interface AccessTarget {
  readonly kind: AccessTargetKind;
  /** The note id, the mount id (never the path) or, for a session, the id of the session the action is about. */
  readonly id: string;
  /** Its leaf: folder scope and the item's link. For a session, the leaf of the target session. */
  readonly nodeId: NodeId;
  /**
   * Mount targets only: the path the request is about, in its lexical form (`mountPathSegments` joined by `/`), with the
   * spelling of each name as the tool had it. `''` is the root of a directory mount and the file of a mount of one file. Each
   * path of a mount has its own request, grant and quiet deny.
   */
  readonly path?: string;
}

/** The path part of a target's key: the lexical path of a mount target, and `''` for a mount target without one and for a note. */
export const accessPathOf = (target: Pick<AccessTarget, 'kind' | 'path'>): string => (target.kind === 'mount' ? (target.path ?? '') : '');

/** The target as the brokers keep it: a mount target always has its path, a target of any other kind never has one. */
export const keyedTarget = (target: AccessTarget): AccessTarget =>
  target.kind === 'mount' ? { kind: 'mount', id: target.id, nodeId: target.nodeId, path: accessPathOf(target) } : { kind: target.kind, id: target.id, nodeId: target.nodeId };

/**
 * Whether the target session of a `session` target is one that the requesting session may act on for the action: its own
 * session for `session.label`, a task session it started for `message.reach`. The module that owns the sessions supplies it.
 */
export type AccessRelation = (action: AccessAction, target: AccessTarget, requesterSessionId: SessionId) => boolean;

/** One note of a removal: the title is data (an agent can set it), the other facts are the app's. */
export interface AccessDetailItem {
  readonly title: string;
  readonly bytes?: number;
  readonly createdBy?: 'user' | 'agent';
  readonly changedAt?: string;
}

/** What the card shows. Everything but the action comes from the agent, a note or a file: plain text only. */
export interface AccessDetail {
  readonly preferences?: { readonly sessionId: string; readonly refusal?: 'conflict' | 'session_ended' };
  readonly targetTitle: string;
  /** A mount path, relative to the root. */
  readonly path?: string;
  /** The notes of a removal. */
  readonly items?: readonly AccessDetailItem[];
  readonly diff?: { readonly before: string; readonly after: string; readonly revision?: number; readonly sha256?: string | null };
  /** A digest of the listed proposals or removal targets that a decision carries back. */
  readonly digest?: string;
  /** For `session.label`: the reference and the relation of the proposed label. `targetTitle` is the title of the session. */
  readonly label?: { readonly ref: string; readonly relation: string };
  /** For `message.reach`: the message that waits for the decision. `targetTitle` is the title of the task session. */
  readonly message?: { readonly fromTitle: string; readonly subject: string; readonly body: string };
}

/** The revision, the file hash or the digest of the proposal or removal list that the card's detail was shown against. */
export interface AccessExpected {
  readonly revision?: number;
  readonly sha256?: string | null;
  readonly digest?: string;
}

export interface AccessRequestRecord {
  /** The inbox item id. */
  readonly requestId: string;
  readonly sessionId: SessionId;
  readonly action: AccessAction;
  readonly target: AccessTarget;
  /** The tool input that raised the request; agent text. */
  readonly input: Readonly<Record<string, unknown>>;
  readonly offered: readonly AccessScope[];
  readonly state: AccessState;
  readonly scope?: AccessScope;
  readonly reason?: AccessDenyReason;
  /** The user's text with a deny, at most `ACCESS_MESSAGE_MAX_CHARS` characters. */
  readonly message?: string;
  /** The action of an allow ran. In a pending request it has started, and its outcome is not stored. */
  readonly performed: boolean;
  readonly callState: AccessCallState;
  readonly delivery: AccessDelivery;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedAt?: string;
}

/** A refusal of `perform`: the request ends `denied` with this reason. */
export class AccessRefusal extends Error {
  constructor(
    readonly reason: Exclude<AccessDenyReason, 'user'>,
    message: string,
  ) {
    super(message);
    this.name = 'AccessRefusal';
  }
}

/** For a request whose target is a session, the refusal of `perform` unless the relation accepts the pair; without a relation every such request is refused. */
export function requireRelatedSession(related: AccessRelation | undefined, request: Pick<AccessRequestRecord, 'action' | 'target' | 'sessionId'>): void {
  if (related?.(request.action, request.target, request.sessionId) !== true) throw new AccessRefusal('scope', 'the target session is not one this session may act on');
}

/** Registered once per action by the module that owns the target. */
export interface AccessActionHandler<R = unknown> {
  validate?(request: AccessRequestRecord): void;
  settled?(request: AccessRequestRecord): { readonly decision: 'allow'; readonly result: unknown } | { readonly decision: 'deny'; readonly reason?: AccessDenyReason; readonly message?: string } | undefined;
  readonly action: AccessAction;
  /** The scopes the card offers for this target now. */
  offered(target: AccessTarget, sessionId: SessionId): readonly AccessScope[];
  /** The card's detail; computed at request time and again before an allow is applied. */
  detail(request: AccessRequestRecord): Promise<AccessDetail>;
  /**
   * Runs the action for the requesting session after an allow. Checks the folder scope and every refusal again and
   * throws `AccessRefusal` for `scope`, `stale` and `conflict`. `folderId` is the folder that the broker checked: the present
   * folder of the session for a deferred read, and the folder of the item for an action that runs at the decision.
   * A changed card throws `AccessError('refused')` and keeps the request pending.
   */
  perform(request: AccessRequestRecord, expected: AccessExpected, folderId?: NodeId): Promise<R>;
  /** `always`: changes the target's own setting through the owner's UI command, as the user would. */
  applyAlways?(target: AccessTarget): void;
  /** The app text of the item for this input when it differs from the sentence of the action. It never holds agent text. */
  itemText?(input: Readonly<Record<string, unknown>>): string | undefined;
  /** Whether the target's own setting lets the session read without a grant; a revoked grant then leaves an allowed read as it is. */
  readAvailable?(target: AccessTarget): boolean;
  /** A call opened or joined the request with this input; runs before the request is announced. */
  asked?(request: AccessRequestRecord, input: Readonly<Record<string, unknown>>): void;
  /** A deny, an expiry or a withdrawal; for example rejects the pending proposals. */
  ended?(request: AccessRequestRecord): void;
}

export type AccessCheck = 'allow' | 'quiet_deny' | 'ask';

export interface AccessGrant {
  readonly sessionId: SessionId;
  readonly action: AccessAction;
  readonly target: AccessTarget;
  readonly effect: 'allow' | 'deny';
  readonly requestId: string;
  readonly createdAt: string;
}

/** What a tool returns when its call raised a request. When the action ran, the tool returns its own result. */
export type AccessCallResult =
  | { readonly access: 'pending'; readonly requestId: string; readonly note: string }
  | { readonly access: 'denied'; readonly requestId: string; readonly reason: AccessDenyReason; readonly message?: string };

export type AccessResultValue =
  | { readonly requestId: string; readonly state: 'pending' | 'expired' | 'withdrawn' }
  | { readonly requestId: string; readonly state: 'allowed'; readonly scope: AccessScope; readonly result?: unknown }
  | { readonly requestId: string; readonly state: 'denied'; readonly reason: AccessDenyReason; readonly message?: string };

export type AccessErrorCode = 'not_found' | 'invalid' | 'refused' | 'limit_reached' | 'invalid_state';

export class AccessError extends Error {
  constructor(
    readonly code: AccessErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AccessError';
  }
}

export interface AccessBroker {
  settle(requestId: string): Promise<void>;
  register(handler: AccessActionHandler): Unsubscribe;
  /** A session grant allows; a quiet deny refuses without an item; else the owner raises a request. */
  check(sessionId: SessionId, action: AccessAction, target: AccessTarget): AccessCheck;
  /**
   * Raises or joins a request, posts the item, waits until a decision, `access.waitSeconds` or the call's signal. A call joins
   * the open request of its session, action, target and, for a mount, path. For a mount path and for a session target an open
   * request takes only the same input; another input is refused (`AccessError('refused')`), since it would get the first call's answer.
   */
  request<R>(caller: Caller & { kind: 'mcp' }, action: AccessAction, target: AccessTarget, input: Record<string, unknown>, signal: AbortSignal): Promise<R | AccessCallResult>;
  /**
   * The user's decision (UI only). `expected` is what the card's diff was shown against; when the target moved on,
   * the decision throws `AccessError('refused')` and the request stays pending. A session scope for a session that
   * has no running process is refused.
   */
  decide(requestId: string, decision: AccessDecision, expected?: AccessExpected): Promise<AccessRequestRecord>;
  /** For the asking session only; waits up to `waitSeconds` for a decision. Runs an allowed read once, here. */
  result(caller: Caller & { kind: 'mcp' }, requestId: string, waitSeconds: number, signal: AbortSignal): Promise<AccessResultValue>;
  /** The card's detail, computed now by the owner of the action. */
  detail(requestId: string): Promise<AccessDetail>;
  grants(sessionId?: SessionId): readonly AccessGrant[];
  /** Ends the grant, or the quiet deny, of the session for the action and the target at `path`; without a path, every one of the target. */
  revoke(grant: { sessionId: SessionId; action: AccessAction; targetId: string; path?: string }): void;
  /** The owner calls it when a target is removed: its pending requests end `withdrawn` and its grants go, for every path of a mount. */
  withdrawTarget(targetId: string): void;
  /** Ends allowed reads that have not started when the user turns access off. */
  invalidateReads(targetId: string): void;
  /** Refreshes the detail of a request after its proposals change. */
  refresh(requestId: string): void;
  /** The owner calls it when it stops accepting an action: every pending request of the action ends `withdrawn`. Decided requests and grants stay. */
  withdrawAction(action: AccessAction): void;
  get(requestId: string): AccessRequestRecord | undefined;
  /**
   * The id of the open request of the session for the action and a target that has no path (a note, a resource or a session), or
   * `undefined` when none is open. A caller that must not file a second request for a pair asks here before it requests.
   */
  openRequestId(sessionId: SessionId, action: AccessAction, targetId: string): string | undefined;
  subscribe(listener: (record: AccessRequestRecord) => void): Unsubscribe;
  /** Called with the session id when its grants change. */
  subscribeGrants(listener: (sessionId: SessionId) => void): Unsubscribe;
}

export const ACCESS_OPEN_PER_SESSION = 5;
/** New requests per session in `ACCESS_WINDOW_MS`. */
export const ACCESS_REQUESTS_PER_WINDOW = 20;
export const ACCESS_WINDOW_MS = 10 * 60_000;
export const ACCESS_MESSAGE_MAX_CHARS = 500;
/** Origin of the inbox item of a request. */
export const ACCESS_ITEM_ORIGIN = 'access:request';

/** The app text of the item for each action. It holds no note title and no path: an agent can choose both. */
export const ACCESS_ITEM_TEXT: Readonly<Record<AccessAction, string>> = {
  'note.read': 'asks to read a note',
  'note.change': 'asks to change a note',
  'note.remove': 'asks to remove notes',
  'mount.read': 'asks to read a file in a mount',
  'mount.write': 'asks to write a file in a mount',
  'resource.define': 'asks to share a resource',
  'session.label': 'proposes a label on its own session',
  'message.reach': 'asks to message a task session it started',
};

/** The item text of a `mount.read` request that lists a folder. */
export const ACCESS_LIST_ITEM_TEXT = 'asks to list a folder of a mount';

/** The text of `limit_reached` for too many open requests; a mount read is told how to avoid a request per file. */
export const accessOpenLimitText = (action: AccessAction): string =>
  action === 'mount.read'
    ? `At most ${ACCESS_OPEN_PER_SESSION} access requests of a session stay open. Wait with access_request_result, or ask the user to let agents read this mount (Always on a card, or the mount's settings).`
    : `at most ${ACCESS_OPEN_PER_SESSION} access requests of a session stay open`;

/** Actions whose denial refuses later requests of the session for the same target without an item. */
export const QUIET_DENY_ACTIONS: readonly AccessAction[] = ['note.read', 'mount.read', 'note.remove'];

/** Actions whose pending request outlives the process of its session: the user may still take the change. */
export const OPEN_AFTER_SESSION_EXIT: readonly AccessAction[] = ['note.change', 'mount.write'];

/** Actions whose allowed action runs when the decision is made; a read waits for the agent's `access_request_result`. */
export const PERFORM_AT_DECISION: readonly AccessAction[] = ['note.change', 'note.remove', 'mount.write', 'session.label', 'message.reach'];

/** What a call hears when its request is withdrawn together with the other pending requests of its action. */
export const ACCESS_WITHDRAWN_TEXT = 'This request is withdrawn.';

export const ACCESS_QUIET_DENY_TEXT = 'The user denied this request for the rest of the session; ask in the conversation if you need it';
export const ACCESS_PENDING_NOTE = 'The user has not decided yet. You will be told; read the decision with access_request_result.';
/** What a call that waits hears when the time of its request runs out. */
export const ACCESS_EXPIRED_TEXT = 'The time for this request ran out. Ask again if you still need it.';

/** The lines the app types or passes as context after a decision made once the call ended; they hold the request id only. */
export const accessNoticeLine = (requestId: string): string => `Access request ${requestId} was decided. Read it with access_request_result.`;
export const accessContextLine = (requestId: string): string => `Your access request ${requestId} was decided. Read the result with access_request_result.`;

/** The same lines for a request whose time ran out after its call ended. */
export const accessExpiredNoticeLine = (requestId: string): string => `The time for access request ${requestId} ran out. Ask again if you still need it.`;
export const accessExpiredContextLine = (requestId: string): string => `The time for your access request ${requestId} ran out. Ask again if you still need it.`;

/** The same lines for a request that was withdrawn after its call ended. */
export const accessWithdrawnNoticeLine = (requestId: string): string => `Access request ${requestId} was withdrawn. No decision follows.`;
export const accessWithdrawnContextLine = (requestId: string): string => `Your access request ${requestId} was withdrawn. No decision follows.`;

/** Every line that the app types about an access request; the scan of a transcript takes none of them for text of the user. */
export const ACCESS_NOTICE_LINES: readonly ((requestId: string) => string)[] = [accessNoticeLine, accessExpiredNoticeLine, accessWithdrawnNoticeLine];

/** The lines that tell the session of the end of its request. */
export function accessEndLines({ requestId, state }: Pick<AccessRequestRecord, 'requestId' | 'state'>): { readonly noticeLine: string; readonly contextLine: string } {
  if (state === 'expired') return { noticeLine: accessExpiredNoticeLine(requestId), contextLine: accessExpiredContextLine(requestId) };
  if (state === 'withdrawn') return { noticeLine: accessWithdrawnNoticeLine(requestId), contextLine: accessWithdrawnContextLine(requestId) };
  return { noticeLine: accessNoticeLine(requestId), contextLine: accessContextLine(requestId) };
}

/** What the user reads when the action of an allow ran and its outcome could not be stored. */
export const accessUnstoredText = (reason: string): string => `The action ran, but the app could not store that: ${reason}. It does not run again, and any answer stores that it ran.`;

export type AccessEvent =
  | { readonly type: 'access.request_changed'; readonly requestId: string; readonly state: AccessState; readonly callState: AccessCallState; readonly delivery: AccessDelivery }
  | { readonly type: 'access.grants_changed'; readonly sessionId: SessionId };
