import { notBuilt } from '../commands/notBuilt';
import type { Label } from '../import/types';
import type { InboxItem } from '../inbox/types';
import type { SessionId, SessionInfo } from '../session/types';
import type { TaskStartFacts, UserReference } from '../tasks/types';
import type { NodeId, TreeNode } from '../tree/types';
import type { AssistantInboxSummary, AssistantNode, AssistantSessionFacts, KnownOrigin, KnownRef } from './types';

/** What the projection reads (section 3.3). The assistant module gathers it before each call. */
export interface ProjectionFacts {
  readonly now: Date;
  session(id: SessionId): SessionInfo | undefined;
  openItems(id: SessionId): AssistantSessionFacts['openItems'];
  /** `TasksService.startedBy(id)` is an assistant session; its task then has `startedBy` `'assistant'`. */
  startedByAssistant(id: SessionId): boolean;
  task(folderId: NodeId): TaskStartFacts | undefined;
  /** `visibleLabels` of `core/sessionrefs/labelAccess.ts`, so none that the user removed. */
  labels(id: SessionId): readonly Label[];
  /** The URL of `browser_tab_state`; undefined for a tab it does not know. */
  tabUrl(leafId: NodeId): string | undefined;
  /** The column `is_project` of `tree_nodes`. */
  isProject(folderId: NodeId): boolean;
  /** The references of the tasks the user started; a repository or a Jira project they name is known. */
  readonly userReferences: readonly UserReference[];
}

/** The origins of inbox items that the assistant may read (section 3.3). `KnownOrigin` adds `janitor:<subject>`. */
export const KNOWN_ORIGINS = [
  'setup',
  'usage',
  'tasks:agent_cap',
  'tasks:trust',
  'coord:wait',
  'coord:floor',
  'assistant:suggestion',
  'assistant:rule',
  'assistant:budget',
  'hook:PermissionRequest',
  'hook:Stop',
  'hook:StopFailure',
  'hook:SubagentStop',
  'hook:SessionEnd',
  'hook:Notification:idle_prompt',
  'hook:Notification:permission_prompt',
  'hook:Notification:elicitation_dialog',
  'hook:Notification:auth_storage_failure',
  'hooks:terminal_dialog',
  'hooks:terminal_dialog_other',
  'hooks:mode_bypass',
  'gate:deny',
  'gate:sandbox',
  'gate:notify',
  'mcp:inbox_post',
  'mcp:inbox_ask',
  'access:request',
  'browser:approval',
  'browser:extension',
  'browser:other',
  'app:mounts',
  'app:notes',
  'review:policy',
  'review:capture',
  'review:changeset',
  'review:repo',
  'review:base',
  'review:base_no_tests',
  'reminder',
  'schedule',
  'swarm',
  'swarm:can_use_tool',
] as const;

/**
 * The app's line for an item of a known origin, from its payload ids. An origin without a template, and an item whose
 * template answers undefined, gives facts only.
 */
export const APP_LINE_TEMPLATES: Readonly<Partial<Record<KnownOrigin, (item: InboxItem) => string | undefined>>> = {};

export function nodeView(_node: TreeNode, _facts: ProjectionFacts): AssistantNode {
  return notBuilt('nodeView');
}

/** The app's text for a node, from the node and the facts alone. */
export function descriptorOf(_node: TreeNode, _facts: ProjectionFacts): string {
  return notBuilt('descriptorOf');
}

/** The rule of known references (section 3.3). `ref` is `owner/repo#n` or a Jira key. */
export function knownRef(_ref: string, _userReferences: readonly UserReference[]): KnownRef {
  return notBuilt('knownRef');
}

export function inboxSummary(_items: readonly InboxItem[]): AssistantInboxSummary {
  return notBuilt('inboxSummary');
}
