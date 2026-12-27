import { cardRevisionOf } from './heldItem';
import { PERMISSION_ORIGINS } from '../../inbox/HookItemMapper';
import { TERMINAL_DIALOG_ORIGIN } from '../../inbox/InboxNotifier';
import { requestHash } from '../../inbox/itemText';
import type { InboxService } from '../../inbox/types';
import type { SessionId, SessionInfo } from '../../session/types';
import type { ApprovalPort } from './HeldApprovalBroker';
import type { TerminalDialogReminders } from './terminalDialogReminder';

const OPEN = ['new', 'seen', 'snoozed'] as const;
const DIALOG_ORIGINS: ReadonlySet<string> = new Set([...PERMISSION_ORIGINS, TERMINAL_DIALOG_ORIGIN]);

/** The broker's port to the inbox: the mapper's approval items of held requests, their resolution and the reminder at the limit. */
export function approvalPort(deps: { inbox: InboxService; sessions: { get(id: SessionId): SessionInfo | undefined }; reminders: TerminalDialogReminders }): ApprovalPort {
  const { inbox } = deps;
  return {
    isPty: (sessionId) => deps.sessions.get(sessionId)?.launchPath === 'pty',
    itemFor: (sessionId, toolName, input, agentId) => {
      const key = `perm:${sessionId}:${requestHash(toolName, input)}${agentId === undefined ? '' : `:${agentId}`}`;
      return inbox.list({ sessionId, states: OPEN, kinds: ['approval'] }).find((item) => item.origin === 'hook:PermissionRequest' && item.dedupeKey === key)?.id;
    },
    revisionOf: (itemId) => cardRevisionOf(inbox.get(itemId)?.payload),
    resolveItem: (itemId, resolution) => {
      if (inbox.get(itemId)?.state === 'done') return;
      inbox.resolve(itemId, resolution);
    },
    expired: (approval, waitMinutes) => void deps.reminders.post(approval, waitMinutes),
    dialogOpen: (sessionId) => inbox.list({ sessionId, states: OPEN, kinds: ['approval', 'input'] }).some((item) => DIALOG_ORIGINS.has(item.origin)),
  };
}
