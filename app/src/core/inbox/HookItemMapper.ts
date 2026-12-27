import { startsWithTaskNotification } from '../agents/normalise/taskNotification';
import { folderOf } from '../commands/presentCaller';
import type { AppLine } from './types';
import { approvalKey, HOOK_APPROVAL_ORIGIN, isHeld } from '../hooks/approvals/heldItem';
import { decideMode } from '../hooks/mode/modeRule';
import type { GateRecorder } from '../hooks/types';
import { PERMISSION_REQUEST_CLOSED } from '../session/status';
import type { PermissionMode, SessionId, SessionInfo } from '../session/types';
import type { TreeService } from '../tree/types';
import { cardRevision, detailsFrom, firstSentence, inputHeadline, messageFrom, requestHash } from './itemText';
import type { InboxItem, InboxService, NewItem } from './types';

const SURFACE_TYPE = 'claude-session';
export const PERMISSION_ORIGINS = ['hook:PermissionRequest', 'hook:Notification:permission_prompt'];
/** Items the user's return to the session resolves: hook-made status and input items. */
const VIEW_ORIGINS = ['hook:Stop', 'hook:Notification:idle_prompt', 'hook:Notification:elicitation_dialog'];
const OPEN = ['new', 'seen', 'snoozed'] as const;
export const DEFAULT_STOP_MIN_TURN_MS = 20_000;
/** `SessionEnd` reasons of an ordinary end (0021 section 3); any other reason is a failure when the app did not end the process. */
const ORDINARY_END_REASONS = new Set(['prompt_input_exit', 'clear', 'resume', 'logout']);
/** Exit codes of a CLI that ended on the app's SIGTERM or SIGKILL (the CLI runs `SessionEnd` and exits 143 on SIGTERM). */
const SIGNAL_EXIT_CODES = new Set([143, 137]);
/** The form of the CLI's `SessionEnd` reasons; the failure item shows another reason as `other`, since it is app text and a payload file can carry any text. */
const END_REASON = /^[a-z_]{1,40}$/;

/** The broker's view of a permission request it holds for the card (0043 section 4.2). */
export interface HeldApprovals {
  pending(sessionId: SessionId, toolName: string, input: unknown, agentId?: string): { readonly cardKey: string; readonly expiresAt: string } | undefined;
}

/** The terminal-dialog reminders of 0043 section 4.2, which resolve on the session's next events. */
export interface ReminderEvents {
  handle(sessionId: SessionId, hookEvent: string, payload: Readonly<Record<string, unknown>>): void;
  sessionExited(sessionId: SessionId): void;
}

export interface HookItemMapperDeps {
  /** The app's own text for the card of a permission request; undefined leaves the card with the agent's text (0054 section 3.4). */
  readonly appLine?: (sessionId: SessionId, toolName: string, input: unknown) => AppLine | undefined;

  readonly inbox: InboxService;
  readonly tree: TreeService;
  readonly sessions: { get(id: SessionId): SessionInfo | undefined };
  readonly now: () => Date;
  /** The session is open in a focused window or its peek is shown. */
  readonly isInView: (sessionId: SessionId) => boolean;
  /** Asks for a notification of an item that waited for a later signal (the permission or idle prompt). */
  readonly notifyNow: (item: InboxItem) => void;
  /** Size of the transcript file in bytes, for the item's anchor. */
  readonly transcriptSize?: (path: string) => number | undefined;
  readonly stopMinTurnMs?: number;
  /** Permission requests the app holds for the card: their items carry the hold and the class of the call. */
  readonly approvals?: HeldApprovals;
  /** The app's own inspector record (0043 section 4.1), for the class of a held request that the inspector did not ask about. */
  readonly gates?: GateRecorder;
  readonly reminders?: ReminderEvents;
  /**
   * Policy: `SubagentStop` items for every session. Off by default; the subagents of app-started agents (stream-json
   * sessions, such as swarm agents) always report.
   */
  readonly subagentItems?: boolean;
  /** Policy: `Notification` types without a rule of their own make a low status item. Off by default (0021 section 3). */
  readonly otherNotifications?: boolean;
}

type Payload = Record<string, unknown>;

/** What the inspector said about a call that asks. */
interface GateInfo {
  readonly classId: string;
  readonly mode?: string;
  readonly audience?: string;
}
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

const agentPart = (id: string | undefined): string => (id === undefined ? '' : `:${id.length <= 100 ? id : `hash:${requestHash('agent', id)}`}`);
const agentKey = (payload: Payload): string => agentPart(text(payload['agent_id']));
const callKey = (sessionId: SessionId, tool: string, input: unknown): string => `${sessionId}:${requestHash(tool, input)}`;

/**
 * Turns the hook payloads of a session into inbox items (0021 section 3). Agent-written text is cleaned at the
 * store; the mapper only shortens it. Hooks of sessions the app does not know still make items at the top level.
 */
export { isHeld };

export class HookItemMapper {
  private readonly turnStart = new Map<SessionId, number>();
  private readonly lastMessage = new Map<SessionId, string>();
  /** What the permission inspector decided for calls that ask, by request key, until the dialog shows up. */
  private readonly gateAsks = new Map<string, GateInfo>();
  /** Subagents seen at `SubagentStart`, by session and agent id; others (the CLI's internal agents) never report. */
  private readonly subagents = new Set<string>();
  /** A `SessionEnd` reason waiting for the exit of its process, or an exit waiting for its `SessionEnd`; either order arrives. */
  private readonly ends = new Map<SessionId, { readonly reason?: string; readonly appEnded?: boolean }>();

  constructor(private readonly deps: HookItemMapperDeps) {}

  handle(sessionId: SessionId, hookEvent: string, rawPayload: unknown): void {
    const payload: Payload = rawPayload !== null && typeof rawPayload === 'object' ? (rawPayload as Payload) : {};
    this.deps.reminders?.handle(sessionId, hookEvent, payload);
    if (this.answersThroughControlChannel(sessionId, hookEvent, payload)) return;
    switch (hookEvent) {
      case 'SessionStart':
        this.ends.delete(sessionId);
        return;
      case 'UserPromptSubmit':
        return this.promptSubmitted(sessionId, payload);
      case 'Stop':
        return this.stopped(sessionId, payload);
      case 'StopFailure':
        return this.stopFailed(sessionId, payload);
      case 'PermissionRequest':
        return this.permissionRequested(sessionId, payload);
      case 'PreToolUse':
        return this.gateDecided(sessionId, payload);
      case 'PostToolUse':
        return this.toolRan(sessionId, payload);
      case 'Notification':
        return this.notified(sessionId, payload);
      case 'SubagentStart':
        return this.subagentStarted(sessionId, payload);
      case 'SubagentStop':
        return this.subagentStopped(sessionId, payload);
      case 'SessionEnd':
        return this.sessionEnded(sessionId, payload);
      case PERMISSION_REQUEST_CLOSED:
        return this.closedInTerminal(sessionId, payload);
      default:
    }
  }

  /**
   * The session's process ended; `signal` or an exit code of a signal means the app (or the system) ended it. Its
   * permission dialogs ended with it, so their items are resolved.
   */
  exited(sessionId: SessionId, exitCode: number | null, signal: string | null): void {
    this.deps.reminders?.sessionExited(sessionId);
    this.resolvePermissions(sessionId);
    const appEnded = signal !== null || (exitCode !== null && SIGNAL_EXIT_CODES.has(exitCode));
    const reason = this.ends.get(sessionId)?.reason;
    if (reason === undefined) {
      this.ends.set(sessionId, { appEnded });
      return;
    }
    this.ends.delete(sessionId);
    if (!appEnded) this.postEnd(sessionId, reason);
  }

  /** A mode the session reported over `http` (0043 section 4.3): a `bypassPermissions` its launch did not have raises a high alert. */
  modeReported(sessionId: SessionId, mode: PermissionMode, launchMode: PermissionMode): void {
    if (!decideMode(mode, launchMode).alert) return;
    this.post(sessionId, {
      kind: 'alert',
      urgency: 'high',
      origin: 'hooks:mode_bypass',
      message: messageFrom(`The session reports the mode bypassPermissions; it was launched with ${launchMode}`),
      details: 'Permission prompts are off in this session. The mode is not stored for its next launch.',
      textAuthor: 'app',
      payload: { mode, launchMode },
      dedupeKey: `mode:bypass:${sessionId}`,
    });
  }

  /**
   * Held approvals live in the broker's memory and end with the app, so an open item of one at start answers nothing:
   * the CLI's request closed with the app and its dialog decides.
   */
  dropStaleHolds(): void {
    for (const item of this.deps.inbox.list({ states: OPEN, kinds: ['approval'] })) {
      if (item.origin === HOOK_APPROVAL_ORIGIN && isHeld(item.payload)) this.deps.inbox.resolve(item.id, 'superseded');
    }
  }

  /**
   * A stream-json session gets its approvals from `can_use_tool` (0037 section 7.2), the only source the app can
   * answer, so the hook items that would duplicate them are left out.
   */
  private answersThroughControlChannel(sessionId: SessionId, hookEvent: string, payload: Payload): boolean {
    if (this.deps.sessions.get(sessionId)?.launchPath !== 'stream-json') return false;
    return hookEvent === 'PermissionRequest' || (hookEvent === 'Notification' && text(payload['notification_type']) === 'permission_prompt');
  }

  /** Forgets the per-session memory of a session that was closed. */
  forget(sessionId: SessionId): void {
    this.turnStart.delete(sessionId);
    this.lastMessage.delete(sessionId);
    this.ends.delete(sessionId);
    for (const key of [...this.subagents]) if (key.startsWith(`${sessionId}:`)) this.subagents.delete(key);
    for (const key of [...this.gateAsks.keys()]) if (key.startsWith(`${sessionId}:`)) this.gateAsks.delete(key);
  }

  private promptSubmitted(sessionId: SessionId, payload: Payload): void {
    if (startsWithTaskNotification(text(payload['prompt']) ?? '')) return;
    this.turnStart.set(sessionId, this.deps.now().getTime());
    this.deps.inbox.resolveSessionItems(sessionId, ['status', 'input'], 'viewed', VIEW_ORIGINS);
  }

  private stopped(sessionId: SessionId, payload: Payload): void {
    this.resolvePermissions(sessionId);
    const last = text(payload['last_assistant_message']);
    if (last !== undefined) this.lastMessage.set(sessionId, last);
    const started = this.turnStart.get(sessionId);
    const lasted = started === undefined ? 0 : this.deps.now().getTime() - started;
    const asksQuestion = last !== undefined && /\?\s*$/.test(last.trim());
    if (this.deps.isInView(sessionId)) return;
    if (lasted < (this.deps.stopMinTurnMs ?? DEFAULT_STOP_MIN_TURN_MS) && !asksQuestion) return;
    const background = Array.isArray(payload['background_tasks']) ? payload['background_tasks'].length : 0;
    this.post(sessionId, {
      kind: 'status',
      origin: 'hook:Stop',
      message: last === undefined ? 'Turn finished' : messageFrom(firstSentence(last)) || 'Turn finished',
      ...(last === undefined ? {} : { details: detailsFrom(last) }),
      textAuthor: 'agent',
      dedupeKey: `stop:${sessionId}`,
      ...this.anchor(payload),
      ...(background > 0 ? { payload: { backgroundTasks: background } } : {}),
    });
  }

  private stopFailed(sessionId: SessionId, payload: Payload): void {
    this.resolvePermissions(sessionId);
    const error = text(payload['error']) ?? 'unknown';
    const details = [text(payload['error_details']), text(payload['last_assistant_message'])].filter(Boolean).join('\n\n');
    this.post(sessionId, {
      kind: error === 'rate_limit' ? 'alert' : 'failure',
      origin: 'hook:StopFailure',
      message: messageFrom(`Turn failed: ${error}`),
      ...(details ? { details: detailsFrom(details) } : {}),
      textAuthor: 'app',
      dedupeKey: `stopfail:${sessionId}`,
    });
  }

  /** The inspector's record of a `PreToolUse` call (0028 section 4). */
  private gateDecided(sessionId: SessionId, payload: Payload): void {
    const gate = payload['agide_gate'];
    if (gate === null || typeof gate !== 'object') return;
    const record = gate as Payload;
    const classId = text(record['classId']);
    const tool = text(payload['tool_name']) ?? 'a tool';
    const input = payload['tool_input'];
    const decision = text(record['decision']);
    const audience = text(record['audience']);
    if (decision === 'ask' && classId !== undefined) {
      this.gateAsks.set(`${callKey(sessionId, tool, input)}${agentKey(payload)}`, { classId, ...(text(record['mode']) === undefined ? {} : { mode: text(record['mode'])! }), ...(audience === undefined ? {} : { audience }) });
    } else if (decision === 'deny' && classId !== undefined) {
      const headline = inputHeadline(input);
      this.post(sessionId, {
        kind: 'status',
        origin: 'gate:deny',
        message: messageFrom(headline ? `Blocked ${classId}: ${headline}` : `Blocked ${classId}`),
        ...(text(record['reason']) === undefined ? {} : { details: detailsFrom(text(record['reason'])!) }),
        textAuthor: 'agent',
        payload: { classId, toolName: tool, ...(audience === undefined ? {} : { audience }) },
        dedupeKey: `gate:${sessionId}:${classId}`,
      });
    } else if (decision === 'none' && text(record['mode']) === 'notify' && classId !== undefined) {
      this.post(sessionId, {
        kind: 'status',
        urgency: 'low',
        origin: 'gate:notify',
        message: messageFrom(audience === undefined ? `Ran ${classId}` : `Ran ${classId} for ${audience}`),
        textAuthor: 'agent',
        payload: { classId, toolName: tool },
        dedupeKey: `gate:notify:${sessionId}:${classId}`,
      });
    }
  }

  private permissionRequested(sessionId: SessionId, payload: Payload): void {
    const tool = text(payload['tool_name']) ?? 'a tool';
    const input = payload['tool_input'];
    const line = this.deps.appLine?.(sessionId, tool, input);
    const headline = inputHeadline(input);
    const [key = ''] = this.gateKeys(sessionId, tool, input, payload);
    const gate = this.gateAsks.get(key);
    this.gateAsks.delete(key);
    const gateTitle = gate === undefined ? undefined : `Approve: ${gate.classId}${gate.audience === undefined ? '' : ` to ${gate.audience}`}`;
    const hold = this.deps.approvals?.pending(sessionId, tool, input, text(payload['agent_id']));
    const classId = hold === undefined || gate !== undefined ? undefined : this.classOf(sessionId, payload);
    this.post(sessionId, {
      kind: 'approval',
      origin: 'hook:PermissionRequest',
      message: messageFrom(line?.line ?? gateTitle ?? (headline ? `Wants to run ${tool}: ${headline}` : `Wants to run ${tool}`)),
      ...(line !== undefined || input === undefined ? {} : { details: detailsFrom(JSON.stringify(input, null, 2)) }),
      textAuthor: line === undefined ? 'agent' : 'app',
      payload: {
        toolName: tool,
        ...(text(payload['agent_id']) === undefined ? {} : { agentId: text(payload['agent_id']) }),
        ...(input === undefined ? {} : { toolInput: input }),
        ...(line === undefined ? {} : { appLine: { revision: cardRevision(line), facts: line.facts, quotes: line.quotes } }),
        ...(gate === undefined ? {} : { gate }),
        ...(hold === undefined ? {} : { hold: { expiresAt: hold.expiresAt } }),
        ...(classId === undefined ? {} : { classId }),
      },
      dedupeKey: hold?.cardKey ?? `${approvalKey(sessionId, requestHash(tool, input))}${agentKey(payload)}`,
    });
  }

  /** The class the app's inspector gives the call, from the same record it computes for `PreToolUse`. */
  private classOf(sessionId: SessionId, payload: Payload): string | undefined {
    const record = this.deps.gates?.record(sessionId, { ...payload, hook_event_name: 'PreToolUse' })?.['agide_gate'];
    return record !== null && typeof record === 'object' ? text((record as Payload)['classId']) : undefined;
  }

  /** The CLI closed a held request with no tool run and no end of turn after it: the user refused in the terminal. */
  private closedInTerminal(sessionId: SessionId, payload: Payload): void {
    const closed = payload['agide_approval'];
    const itemId = closed !== null && typeof closed === 'object' ? text((closed as Payload)['itemId']) : undefined;
    const item = itemId === undefined ? undefined : this.deps.inbox.get(itemId);
    if (item === undefined || item.sessionId !== sessionId || item.origin !== 'hook:PermissionRequest' || item.state === 'done') return;
    this.deps.inbox.resolve(item.id, 'superseded');
  }

  private subagentStarted(sessionId: SessionId, payload: Payload): void {
    const agentId = text(payload['agent_id']);
    if (agentId !== undefined) this.subagents.add(`${sessionId}:${agentId}`);
  }

  private subagentStopped(sessionId: SessionId, payload: Payload): void {
    const agentId = text(payload['agent_id']);
    if (agentId === undefined || !this.subagents.delete(`${sessionId}:${agentId}`)) return;
    const appAgent = this.deps.sessions.get(sessionId)?.launchPath === 'stream-json';
    if (!appAgent && this.deps.subagentItems !== true) return;
    const last = text(payload['last_assistant_message']);
    this.post(sessionId, {
      kind: 'status',
      origin: 'hook:SubagentStop',
      message: last === undefined ? 'Subagent finished' : messageFrom(firstSentence(last)) || 'Subagent finished',
      ...(last === undefined ? {} : { details: detailsFrom(last) }),
      textAuthor: 'agent',
      payload: { agentId },
      dedupeKey: `subagent:${sessionId}${agentKey(payload)}`,
    });
  }

  private sessionEnded(sessionId: SessionId, payload: Payload): void {
    const given = text(payload['reason']);
    const reason = given !== undefined && END_REASON.test(given) ? given : 'other';
    if (ORDINARY_END_REASONS.has(reason)) {
      this.ends.delete(sessionId);
      return;
    }
    const appEnded = this.ends.get(sessionId)?.appEnded;
    if (appEnded === undefined) {
      this.ends.set(sessionId, { reason });
      return;
    }
    this.ends.delete(sessionId);
    if (!appEnded) this.postEnd(sessionId, reason);
  }

  private postEnd(sessionId: SessionId, reason: string): void {
    this.post(sessionId, {
      kind: 'failure',
      origin: 'hook:SessionEnd',
      message: messageFrom(`Session ended: ${reason}`),
      textAuthor: 'app',
      dedupeKey: `sessionend:${sessionId}`,
    });
  }

  /** The keys of the gate records of a call, its own first. As for a request, a side without an agent id matches every agent with the same call. */
  private gateKeys(sessionId: SessionId, tool: string, input: unknown, payload: Payload): string[] {
    const call = callKey(sessionId, tool, input);
    const agent = agentKey(payload);
    return [`${call}${agent}`, ...(agent === '' ? [...this.gateAsks.keys()].filter((key) => key.startsWith(`${call}:`)) : [call])].filter((key) => this.gateAsks.has(key));
  }

  private toolRan(sessionId: SessionId, payload: Payload): void {
    const tool = text(payload['tool_name']);
    if (tool === undefined) return;
    for (const key of this.gateKeys(sessionId, tool, payload['tool_input'], payload)) this.gateAsks.delete(key);
    this.sandboxBlocked(sessionId, payload);
    const agentId = text(payload['agent_id']);
    const hash = requestHash(tool, payload['tool_input']);
    for (const item of this.deps.inbox.list({ sessionId, states: OPEN, kinds: ['approval'] })) {
      // The broker ends the card of a request that it holds: it counts the calls of equal ones.
      if (item.origin !== HOOK_APPROVAL_ORIGIN || isHeld(item.payload)) continue;
      const request = item.payload as Payload | undefined;
      if (request === undefined || request['toolName'] !== tool || requestHash(tool, request['toolInput']) !== hash) continue;
      const requester = text(request['agentId']);
      if (agentId !== undefined && requester !== undefined && requester !== agentId) continue;
      this.deps.inbox.resolve(item.id, 'superseded');
    }
  }

  /** A sandboxed command that reached a host off the allowlist leaves `<sandbox_violations>` in its result. */
  private sandboxBlocked(sessionId: SessionId, payload: Payload): void {
    const response = payload['tool_response'];
    const body = typeof response === 'string' ? response : response === undefined ? '' : JSON.stringify(response);
    const match = /deny network-outbound ([^\s:"\\]+)/.exec(body);
    if (!body.includes('<sandbox_violations>') || match === null) return;
    this.post(sessionId, {
      kind: 'status',
      origin: 'gate:sandbox',
      message: messageFrom(`Sandbox blocked ${match[1]}`),
      textAuthor: 'agent',
      payload: { host: match[1] },
      dedupeKey: `gate:sandbox:${sessionId}:${match[1]}`,
    });
  }

  private notified(sessionId: SessionId, payload: Payload): void {
    const { inbox } = this.deps;
    const type = text(payload['notification_type']);
    const message = text(payload['message']);
    const inView = this.deps.isInView(sessionId);
    const open = (kind: InboxItem['kind'], origin?: string): InboxItem | undefined =>
      inbox.list({ sessionId, states: OPEN, kinds: [kind] }).find((item) => origin === undefined || item.origin === origin);

    switch (type) {
      case 'permission_prompt': {
        if (inView) return;
        const approvals = inbox.list({ sessionId, states: OPEN, kinds: ['approval'] });
        const approval = approvals.find((item) => item.state === 'new') ?? approvals[0];
        if (approval) return this.deps.notifyNow(approval);
        const item = this.post(sessionId, {
          kind: 'approval',
          origin: 'hook:Notification:permission_prompt',
          message: 'Waiting for permission',
          textAuthor: 'app',
          dedupeKey: `permprompt:${sessionId}`,
        });
        if (item) this.deps.notifyNow(item);
        return;
      }
      case 'idle_prompt': {
        if (inView) return;
        const stop = open('status', 'hook:Stop');
        if (stop) return this.deps.notifyNow(stop);
        if (open('input')) return;
        const last = this.lastMessage.get(sessionId);
        this.post(sessionId, {
          kind: 'input',
          urgency: 'low',
          origin: 'hook:Notification:idle_prompt',
          message: 'Waiting for you',
          ...(last === undefined ? {} : { details: detailsFrom(last) }),
          textAuthor: 'app',
          dedupeKey: `idle:${sessionId}`,
        });
        return;
      }
      case 'elicitation_dialog':
      case 'elicitation_url_dialog': {
        if (open('input', 'hook:Notification:elicitation_dialog')) return;
        const item = this.post(sessionId, {
          kind: 'input',
          origin: 'hook:Notification:elicitation_dialog',
          message: message === undefined ? 'Waiting for form input' : messageFrom(firstSentence(message)),
          ...(message === undefined ? {} : { details: detailsFrom(message) }),
          textAuthor: 'agent',
          dedupeKey: `elicit:${sessionId}`,
        });
        if (item && !inView) this.deps.notifyNow(item);
        return;
      }
      case 'elicitation_complete':
      case 'elicitation_response':
        inbox.resolveSessionItems(sessionId, ['input'], 'superseded', ['hook:Notification:elicitation_dialog']);
        return;
      case 'auth_storage_failure':
        this.post(sessionId, {
          kind: 'failure',
          origin: 'hook:Notification:auth_storage_failure',
          message: messageFrom(message ?? 'Credential storage failed'),
          textAuthor: 'app',
          dedupeKey: `authfail:${sessionId}`,
        });
        return;
      case 'auth_success':
        return;
      default:
        if (this.deps.otherNotifications !== true) return;
        this.post(sessionId, {
          kind: 'status',
          urgency: 'low',
          origin: `hook:Notification:${type ?? 'unknown'}`.slice(0, 64),
          message: messageFrom(message ?? type ?? 'Notification'),
          textAuthor: 'agent',
          dedupeKey: `note:${sessionId}:${type ?? 'unknown'}`,
        });
    }
  }

  private resolvePermissions(sessionId: SessionId): void {
    this.deps.inbox.resolveSessionItems(sessionId, ['approval'], 'superseded', PERMISSION_ORIGINS);
  }

  private anchor(payload: Payload): Pick<NewItem, 'linkAnchor'> | Record<string, never> {
    const path = text(payload['transcript_path']);
    const size = path === undefined ? undefined : this.deps.transcriptSize?.(path);
    return path === undefined || size === undefined ? {} : { linkAnchor: { transcriptPath: path, byteOffset: size } };
  }

  private post(sessionId: SessionId, item: Pick<NewItem, 'kind' | 'origin' | 'message' | 'textAuthor'> & Partial<NewItem>): InboxItem | undefined {
    const info = this.deps.sessions.get(sessionId);
    const leaf = info && this.deps.tree.list().find((node) => node.kind === 'leaf' && node.surfaceType === SURFACE_TYPE && node.surfaceId === sessionId);
    return this.deps.inbox.post({
      folderId: folderOf(this.deps.tree, sessionId) ?? null,
      source: 'hook',
      sessionId,
      ...(leaf ? { linkNodeId: leaf.id } : {}),
      ...item,
    }).item;
  }
}
