import { ASSISTANT_COMMANDS, registerAssistantCommands, type AssistantRegistry } from '../../core/assistant/index';
import { notBuiltHandlers } from '../../core/commands/commandTable';
import type { SessionRefsStore } from '../../core/import/types';
import type { InboxService, NoticeDelivery } from '../../core/inbox/index';
import type { AppMcpServer } from '../../core/mcp/index';
import type { NoteService } from '../../core/notes/index';
import type { ProfileService } from '../../core/profile/index';
import type { LaunchContributors, SessionService } from '../../core/session/index';
import type { TasksService } from '../../core/tasks/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import type { SessionModuleHandle } from './session';

export interface AssistantModuleService {
  /** Which sessions are the assistant's. */
  readonly registry: AssistantRegistry;
}

export interface AssistantModuleDeps {
  readonly registry: AssistantRegistry;
  readonly tree: TreeService;
  readonly profile: ProfileService;
  readonly sessions: SessionService;
  /** The seams of the session module: `setAssistantResume`. */
  readonly session: SessionModuleHandle;
  readonly mcp: AppMcpServer;
  readonly launch: LaunchContributors;
  readonly inbox: InboxService;
  readonly delivery: NoticeDelivery;
  readonly notes: NoteService;
  readonly tasks: TasksService;
  /** The labels of a session, for the projection. */
  readonly labels: Pick<SessionRefsStore, 'labelsOf'>;
}

/**
 * Personal assistant module (0054). It registers the commands of the assistant, which answer `not_built`, and it starts no session.
 * The registry is made before this module, so the grant rules, the refusals of the session and ask modules and the notice filter
 * hold without it.
 */
export async function init(ctx: ModuleContext, deps: AssistantModuleDeps): Promise<ModuleHandle<AssistantModuleService>> {
  const off = registerAssistantCommands(ctx.commands, notBuiltHandlers(ASSISTANT_COMMANDS));
  return { service: { registry: deps.registry }, dispose: off };
}
