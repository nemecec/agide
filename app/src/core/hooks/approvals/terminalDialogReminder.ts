import { folderOf } from '../../commands/presentCaller';
import { TERMINAL_DIALOG_ORIGIN } from '../../inbox/InboxNotifier';
import { messageFrom, requestHash } from '../../inbox/itemText';
import type { InboxItem, InboxService } from '../../inbox/types';
import { MESSAGE_MAX } from '../../inbox/types';
import type { SessionId, SessionInfo } from '../../session/types';
import type { TreeNode, TreeService } from '../../tree/types';
import type { HookApproval } from '../types';
import { heldClassId } from './heldItem';

export { TERMINAL_DIALOG_ORIGIN };
export const terminalDialogKey = (sessionId: SessionId): string => `hooks:terminal_dialog:${sessionId}`;

const SESSION_SURFACE = 'claude-session';
const SUFFIX = ': a permission dialog waits in its terminal';
const OPEN = ['new', 'seen', 'snoozed'] as const;
/** A tool name of the CLI or of an MCP server; anything else is not shown. */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;

export interface TerminalDialogPayload {
  readonly sessionId: SessionId;
  readonly toolName: string;
  readonly requestHash: string;
  readonly approvalItemId: string;
  readonly focusLink: true;
}

export interface TerminalDialogDeps {
  readonly inbox: InboxService;
  readonly tree: TreeService;
  readonly sessions: { get(id: SessionId): SessionInfo | undefined };
}

/**
 * The reminder that a permission dialog waits in a session's terminal after the app stopped holding its request
 * (0043 section 4.2): one open `input` item per session, made of app text and the session title (data), which opens
 * the terminal. It resolves when the session goes on.
 */
export class TerminalDialogReminders {
  constructor(private readonly deps: TerminalDialogDeps) {}

  /** Posts the reminder for an expired approval, or updates the open one of the session. */
  post(approval: HookApproval, waitMinutes: number): InboxItem | undefined {
    const { inbox } = this.deps;
    const leaf = this.leafOf(approval.sessionId);
    const info = this.deps.sessions.get(approval.sessionId);
    const title = leaf?.title ?? info?.title ?? 'A session';
    const tool = TOOL_NAME.test(approval.toolName) ? approval.toolName : 'A tool';
    const minutes = waitMinutes === 1 ? '1 minute' : `${waitMinutes} minutes`;
    const payload: TerminalDialogPayload = { sessionId: approval.sessionId, toolName: tool, requestHash: approval.requestHash, approvalItemId: approval.itemId, focusLink: true };
    return inbox.post({
      kind: 'input',
      urgency: 'high',
      source: 'app',
      origin: TERMINAL_DIALOG_ORIGIN,
      sessionId: approval.sessionId,
      folderId: folderOf(this.deps.tree, approval.sessionId) ?? null,
      ...(leaf === undefined ? {} : { linkNodeId: leaf.id }),
      textAuthor: 'app',
      message: `${messageFrom(title, MESSAGE_MAX - SUFFIX.length)}${SUFFIX}`,
      details: heldClassId(inbox.get(approval.itemId)?.payload) === 'assistant.launch'
        ? `${tool}, class assistant.launch. Agide stopped waiting after ${minutes}. Deny the dialog in the assistant's terminal and ask again; a launch starts only from its card.`
        : `${tool}, ${this.classLabel(approval.itemId)}. Agide stopped waiting after ${minutes}; answer the dialog in the session's terminal.`,
      payload,
      dedupeKey: terminalDialogKey(approval.sessionId),
    }).item;
  }

  /** Resolves the open reminder of the session on the events that show the dialog is gone. */
  handle(sessionId: SessionId, hookEvent: string, payload: Readonly<Record<string, unknown>>): void {
    const reminder = this.open(sessionId);
    if (reminder === undefined) return;
    if (!this.goesOn(hookEvent, payload, reminder)) return;
    this.deps.inbox.resolve(reminder.id, 'superseded');
  }

  /** The session's process ended: no dialog is left. */
  sessionExited(sessionId: SessionId): void {
    const reminder = this.open(sessionId);
    if (reminder !== undefined) this.deps.inbox.resolve(reminder.id, 'superseded');
  }

  private goesOn(hookEvent: string, payload: Readonly<Record<string, unknown>>, reminder: InboxItem): boolean {
    switch (hookEvent) {
      case 'PostToolUse': {
        const tool = typeof payload['tool_name'] === 'string' ? payload['tool_name'] : 'a tool';
        return requestHash(tool, payload['tool_input']) === (reminder.payload as Partial<TerminalDialogPayload> | undefined)?.requestHash;
      }
      case 'PreToolUse':
      case 'PermissionRequest':
      case 'UserPromptSubmit':
      case 'Stop':
      case 'StopFailure':
      case 'SessionEnd':
        return true;
      case 'Notification':
        return payload['notification_type'] === 'idle_prompt';
      default:
        return false;
    }
  }

  private open(sessionId: SessionId): InboxItem | undefined {
    return this.deps.inbox.list({ sessionId, states: OPEN, kinds: ['input'] }).find((item) => item.origin === TERMINAL_DIALOG_ORIGIN && item.dedupeKey === terminalDialogKey(sessionId));
  }

  /** The class of the call from the app's own record on the approval item (the mapper writes it); never agent text. */
  private classLabel(itemId: string): string {
    const classId = heldClassId(this.deps.inbox.get(itemId)?.payload);
    return classId === undefined ? 'no action class recorded' : `class ${classId}`;
  }


  private leafOf(sessionId: SessionId): (TreeNode & { kind: 'leaf' }) | undefined {
    return this.deps.tree.list().find((node): node is TreeNode & { kind: 'leaf' } => node.kind === 'leaf' && node.surfaceType === SESSION_SURFACE && node.surfaceId === sessionId);
  }
}
