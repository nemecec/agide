import { CommandError } from '../../commands/types';
import type { PermissionMode, SessionId, SessionInfo } from '../../session/types';
import type { HookCommandHandlers } from '../hookCommands';
import type { HookApproval, PermissionDecision } from '../types';
import { ApprovalError } from './HeldApprovalBroker';

export interface HookCommandDeps {
  readonly approvals: { answer(itemId: string, decision: PermissionDecision, revision?: string): HookApproval };
  readonly sessions: { get(id: SessionId): SessionInfo | undefined; setPermissionMode(id: SessionId, mode: PermissionMode): void };
  /** The permission module's rule for a mode the user asks for: bypass needs the confirmation and a provider that qualifies (0028). Throws to refuse. */
  readonly resolveMode: (request: { readonly requested: PermissionMode; readonly confirmBypassPermissions?: boolean }) => PermissionMode;
  /** True for a session of the personal assistant, whose mode stays `default` (0054 section 3.2). */
  readonly isAssistantSession: (id: SessionId) => boolean;
}

const CODES = { not_found: 'not_found', not_waiting: 'refused', invalid: 'invalid_input', superseded: 'invalid_input' } as const;

/** The handlers of `hook_approval_answer` and `session_set_mode` (0043 section 4.8), both commands of the user only. */
export function createHookCommandHandlers(deps: HookCommandDeps): HookCommandHandlers {
  return {
    approvalAnswer: ({ itemId, behavior, message, revision }) => {
      const decision: PermissionDecision = behavior === 'allow' ? { behavior } : { behavior, ...(message === undefined ? {} : { message }) };
      try {
        return deps.approvals.answer(itemId, decision, revision);
      } catch (error) {
        if (error instanceof ApprovalError) throw new CommandError(CODES[error.code], error.message);
        throw error;
      }
    },
    setMode: ({ sessionId, mode, confirmBypassPermissions }) => {
      if (deps.sessions.get(sessionId) === undefined) throw new CommandError('not_found', `no session ${sessionId}`);
      if (deps.isAssistantSession(sessionId)) throw new CommandError('refused', 'The assistant runs in the mode "default"; its mode does not change');
      const permissionMode = deps.resolveMode({ requested: mode, ...(confirmBypassPermissions === undefined ? {} : { confirmBypassPermissions }) });
      deps.sessions.setPermissionMode(sessionId, permissionMode);
      return { sessionId, permissionMode };
    },
  };
}
