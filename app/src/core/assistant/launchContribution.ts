import type { LaunchContext, LaunchContribution, LaunchContributor } from '../session/launchContributions';
import type { SessionId } from '../session/types';
import type { OutwardMode } from '../permissions/types';
import type { AssistantBlocked, AssistantModel } from './types';
export const ASSISTANT_DENY_RULES: readonly string[] = [
  'Agent', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EnterWorktree', 'ExitWorktree', 'Glob', 'Grep', 'ListAgents',
  'ListMcpResourcesTool', 'LSP', 'McpTaskCheck', 'Monitor', 'NotebookEdit', 'PublishPlugin', 'PushNotification', 'Read',
  'ReadMcpResourceDirTool', 'ReadMcpResourceTool', 'RemoteTrigger', 'ReportFindings', 'SavePlugin', 'ScheduleWakeup', 'SendMessage',
  'ShareOnboardingGuide', 'Skill', 'Task', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow', 'Write',
  'MultiEdit', 'TodoWrite',
  'mcp__claude_ai_*', 'mcp__agide-browser',
  // Only message_send joins the assistant tools.
  'mcp__app__message_read', 'mcp__app__message_peers', 'mcp__app__session_label_add',
];
export function assistantAllowRules(toolIds: readonly string[], launchClass: OutwardMode): readonly string[] {
  return toolIds.filter((id) => id !== 'assistant_launch' || launchClass === 'allow' || launchClass === 'notify').map((id) => `mcp__app__${id}`);
}
export const ASSISTANT_PERMISSION_MODE = 'default';
export function assistantContribution(input: { model: AssistantModel; systemPromptPath: string; allowRules: readonly string[] }): LaunchContribution {
  return {
    args: ['--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--model', input.model, '--append-system-prompt-file', input.systemPromptPath],
    settings: { permissions: { allow: input.allowRules, deny: ASSISTANT_DENY_RULES }, crossSessionInbound: 'refuse' },
  };
}
export interface AssistantLaunchDeps {
  isAssistantSession(id: SessionId): boolean;
  current(): SessionId | undefined;
  model(): AssistantModel;
  toolIds(): readonly string[];
  handover(): string;
  launchClass(): OutwardMode;
  requireGrant(sessionId: SessionId): void;
  refused(blocked: AssistantBlocked): void;
}
export class AssistantLaunchContributor implements LaunchContributor {
  readonly id = 'assistant';
  constructor(private readonly deps: AssistantLaunchDeps) {}
  async contribute(context: LaunchContext): Promise<LaunchContribution> {
    if (context.session.id !== this.deps.current()) {
      if (this.deps.isAssistantSession(context.session.id)) throw new Error('The assistant session is not current');
      return {};
    }
    const transport = (context as LaunchContext & { readonly hookTransport?: string }).hookTransport;
    if (transport !== 'http') return this.refuse({ reason: 'hook_transport' }, 'the assistant needs the http hook transport');
    try {
      this.deps.requireGrant(context.session.id);
    } catch {
      return this.refuse({ reason: 'no_grant' }, 'the assistant needs an app grant');
    }
    const systemPromptPath = await context.writeSessionFile('assistant.md', this.deps.handover());
    return assistantContribution({ model: this.deps.model(), systemPromptPath, allowRules: assistantAllowRules(this.deps.toolIds(), this.deps.launchClass()) });
  }
  private refuse(blocked: AssistantBlocked, message: string): never {
    this.deps.refused(blocked);
    throw new Error(message);
  }
}
