import type { ModuleContext, ModuleHandle } from '../context';
import type { TreeService } from '../../core/tree/types';
import type { AssistantRegistry, AssistantHandle } from '../../core/assistant';
import type { InboxService } from '../../core/inbox/types';
import type { SessionService } from '../../core/session/types';
import type { ProfileService } from '../../core/profile/types';
import type { BrowserService } from '../../core/browser/types';
import type { ProposalService } from '../../core/proposals';
import type { LaunchContributors } from '../../core/session/index';
import type { JanitorRule } from '../../core/janitor';
export interface JanitorModuleDeps { readonly tree: TreeService; readonly registry: AssistantRegistry; readonly assistant: AssistantHandle; readonly inbox: InboxService; readonly sessions: SessionService; readonly profile: ProfileService; readonly browser: BrowserService; readonly proposals: ProposalService; readonly launch: LaunchContributors; }
export interface JanitorModuleService { enabledRules(): readonly JanitorRule[] }
export function init(_ctx: ModuleContext, _deps: JanitorModuleDeps): ModuleHandle<JanitorModuleService> { return { service: { enabledRules: () => [] } }; }
