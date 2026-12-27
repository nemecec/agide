/// <reference types="node" />
import { proposalIdOf } from '../proposals/types';
import { createHash } from 'node:crypto';
import { recognize } from '../browser/recognize';
import { serviceForHost } from '../browser/services';
import type { ServiceId } from '../browser/types';
import { BUILTIN_RESOURCES } from '../coord/types';
import { ITEM_KINDS, URGENCIES } from '../inbox/types';
import { STEP_TABLE } from '../setup/steps';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION, SURFACE_PROFILE_SETUP } from '../surfaces/types';
import { parseTaskSource } from '../tasks/parseSource';
import { DEFAULT_SURFACE_TYPES } from '../tree/surfaceCatalog';
import { TRUSTED_TITLE_SOURCES } from '../tree/types';
import { HIDDEN } from '../summary/summaryText';
import { plainLine } from '../window/plainLine';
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
const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 8);
const resourceName = (id: string): string => (BUILTIN_RESOURCES as readonly string[]).includes(id) ? id : `res_${shortHash(id)}`;
const payloadOf = (item: InboxItem): Record<string, unknown> | undefined =>
  typeof item.payload === 'object' && item.payload !== null && !Array.isArray(item.payload) ? item.payload as Record<string, unknown> : undefined;

export const APP_LINE_TEMPLATES: Readonly<Partial<Record<KnownOrigin, (item: InboxItem) => string | undefined>>> = {
  'assistant:suggestion': item => { const id = proposalIdOf(item); return id === undefined ? undefined : `Card of the proposal ${id}; proposal_result gives its state`; },
  'assistant:rule': item => { const id = proposalIdOf(item); return id === undefined ? undefined : `Card of the proposal ${id}; proposal_result gives its state`; },
  'janitor:ended-session': item => proposalIdOf(item) === undefined ? undefined : 'Card of a cleanup, subject ended-session; only the user decides it',
  'janitor:finished-task': item => proposalIdOf(item) === undefined ? undefined : 'Card of a cleanup, subject finished-task; only the user decides it',
  'janitor:merged-worktree': item => proposalIdOf(item) === undefined ? undefined : 'Card of a cleanup, subject merged-worktree; only the user decides it',
  'janitor:empty-task-folder': item => proposalIdOf(item) === undefined ? undefined : 'Card of a cleanup, subject empty-task-folder; only the user decides it',
  'janitor:agent-tab': item => proposalIdOf(item) === undefined ? undefined : 'Card of a cleanup, subject agent-tab; only the user decides it',
  setup: (item) => {
    const step = STEP_TABLE.find((entry) => entry.id === payloadOf(item)?.step);
    return step === undefined ? undefined : `Setup step open: ${step.title}`;
  },
  usage: (item) => item.sessionId !== undefined ? `Usage alert for session ${item.sessionId}` : payloadOf(item) === undefined ? undefined : 'Usage alert for the plan',
  'tasks:agent_cap': (item) => item.sessionId === undefined ? undefined : `Session ${item.sessionId} asked to start a task while the cap of app-started agents was reached`,
  'coord:wait': (item) => {
    const id = payloadOf(item)?.resourceId;
    return typeof id === 'string' ? `A session waits for resource ${resourceName(id)}` : undefined;
  },
  'coord:floor': (item) => {
    const id = payloadOf(item)?.resourceId;
    return typeof id === 'string' ? `Resource ${resourceName(id)} is below its floor` : undefined;
  },
  'assistant:budget': () => 'The assistant reached its daily estimate',
};

function referenceOf(ref: string): { kind: 'pull-request' | 'jira'; group: string; text: string } | undefined {
  const source = parseTaskSource(ref);
  if (source.kind === 'pull-request') {
    const group = `${source.owner}/${source.repo}`.toLowerCase();
    return { kind: source.kind, group, text: `${group}#${source.number}` };
  }
  if (source.kind === 'jira') return { kind: source.kind, group: source.key.slice(0, source.key.lastIndexOf('-')), text: source.key };
  return undefined;
}

export function knownRef(ref: string, userReferences: readonly UserReference[]): KnownRef {
  const own = referenceOf(ref);
  const known = own !== undefined && userReferences.some((entry) => {
    const other = referenceOf(entry.sourceRef);
    return other !== undefined && entry.sourceKind === other.kind && own.kind === other.kind && own.group === other.group;
  });
  if (known) return { ref: own.text };
  return { refHash: `ref_${shortHash(own?.text ?? ref)}` };
}

function shownLabels(id: SessionId, facts: ProjectionFacts): NonNullable<AssistantNode['labels']> {
  return facts.labels(id).filter((label) => label.addedBy === 'user' && !label.suppressed)
    .map((label) => ({ ref: knownRef(label.refKey, facts.userReferences), relation: label.relation }));
}

function tabOf(node: TreeNode, facts: ProjectionFacts): { service: ServiceId; ref?: KnownRef } | undefined {
  if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_BROWSER_TAB) return undefined;
  const url = facts.tabUrl(node.id);
  if (url === undefined) return undefined;
  let service: ServiceId = 'web';
  try { service = serviceForHost(new URL(url).hostname) ?? 'web'; } catch { /* An unreadable URL supplies no service. */ }
  const object = recognize(url);
  if (object !== undefined && (object.kind === 'pull_request' || (object.service === 'jira' && object.kind === 'issue'))) {
    const ref = referenceOf(object.id);
    if (ref?.kind === (object.kind === 'pull_request' ? 'pull-request' : 'jira')) return { service, ref: knownRef(object.id, facts.userReferences) };
  }
  return { service };
}

/** The most characters of a title that the assistant reads, the mark of a cut included. */
const TITLE_MAX = 200;
/** What nobody sees in a text: format and control characters, what Unicode draws as nothing, and lone surrogates, which could join into such a character. Line feeds and tabs stay. */
const UNSEEN = new RegExp(`(?![\\t\\n])(?:${HIDDEN.source}|[\\p{Cf}\\p{Variation_Selector}\\p{Cs}])`, 'gu');
/** A text of the user as the assistant reads it, without the characters that nobody sees. Every kind of line break becomes a line feed. */
export function cleanAssistantText(text: string): string {
  return text.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n').replace(UNSEEN, '');
}
const CHARACTERS = new Intl.Segmenter('und', { granularity: 'grapheme' });

/**
 * A trusted title as the assistant reads it (section 3.3): one line without the characters that nobody sees, since these can carry
 * words to the model. They are removed and never escaped, because an escape is as readable for a model as the character. A cut falls
 * between two characters, a letter with its combining marks being one. Null when nothing is left to show.
 */
export function assistantTitle(title: string): string | null {
  const line = plainLine(cleanAssistantText(title).replace(/[\t\n]/g, ' '));
  if (Array.from(line).length <= TITLE_MAX) return line === '' ? null : line;
  let kept = '';
  let length = 0;
  for (const { segment } of CHARACTERS.segment(line)) {
    length += Array.from(segment).length;
    if (length >= TITLE_MAX) break;
    kept += segment;
  }
  return kept === '' ? null : `${kept.trimEnd()}…`;
}

export function nodeView(node: TreeNode, facts: ProjectionFacts): AssistantNode {
  const base: AssistantNode = {
    id: node.id, parentId: node.parentId, kind: node.kind, order: node.order,
    title: TRUSTED_TITLE_SOURCES.includes(node.titleSource) ? assistantTitle(node.title) : null,
    titleSource: node.titleSource, descriptor: descriptorOf(node, facts),
  };
  if (node.kind === 'folder') {
    const task = facts.task(node.id);
    return { ...base, ...(facts.isProject(node.id) ? { isProject: true } : {}),
      ...(task === undefined ? {} : { task: {
        sourceKind: task.record.sourceKind,
        ...(task.record.sourceKind === 'prompt' ? {} : { ref: knownRef(task.record.sourceRef, facts.userReferences) }),
        startedBy: facts.startedByAssistant(task.record.sessionId) ? 'assistant' : task.startedBy,
        hasWorktree: task.record.worktreePath !== undefined, createdAt: task.record.createdAt,
      } }),
    };
  }
  const session = node.surfaceType === SURFACE_CLAUDE_SESSION ? facts.session(node.surfaceId) : undefined;
  const labels = node.surfaceType === SURFACE_CLAUDE_SESSION ? shownLabels(node.surfaceId, facts) : [];
  const tab = tabOf(node, facts);
  return { ...base, surfaceType: node.surfaceType,
    ...(session === undefined ? {} : { session: {
      sessionId: session.id, status: session.status,
      ...(session.statusSince === undefined ? {} : { statusSince: session.statusSince }),
      permissionMode: session.permissionMode, launchPath: session.launchPath, createdAt: session.createdAt,
      startedByAssistant: facts.startedByAssistant(session.id), openItems: facts.openItems(session.id),
    } }),
    ...(labels.length === 0 ? {} : { labels }), ...(tab === undefined ? {} : { tab }),
  };
}

const SERVICE_LABEL: Record<ServiceId, string> = { jira: 'Jira', github: 'GitHub', notion: 'Notion', slack: 'Slack', discord: 'Discord', web: 'web page' };
const refText = (ref: KnownRef): string => 'ref' in ref ? ref.ref : ref.refHash;
function age(since: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - Date.parse(since)) / 60000);
  if (!(minutes >= 1)) return '';
  if (minutes < 60) return ` ${minutes} min`;
  if (minutes < 2880) return ` ${Math.floor(minutes / 60)} h`;
  return ` ${Math.floor(minutes / 1440)} d`;
}

export function descriptorOf(node: TreeNode, facts: ProjectionFacts): string {
  if (node.kind === 'folder') {
    const task = facts.task(node.id)?.record;
    if (task !== undefined) return `Task folder · ${task.sourceKind === 'prompt' ? 'prompt' : `${task.sourceKind === 'jira' ? 'Jira issue' : 'pull request'} ${refText(knownRef(task.sourceRef, facts.userReferences))}`}`;
    return facts.isProject(node.id) ? 'Project folder' : 'Folder';
  }
  if (node.surfaceType === SURFACE_CLAUDE_SESSION) {
    const label = shownLabels(node.surfaceId, facts)[0];
    const session = facts.session(node.surfaceId);
    return ['Claude session', ...(label === undefined ? [] : [`${refText(label.ref)} ${label.relation}`]),
      ...(session === undefined ? [] : [`${session.status}${age(session.statusSince ?? session.createdAt, facts.now)}`])].join(' · ');
  }
  const tab = tabOf(node, facts);
  if (tab !== undefined) return `Browser tab · ${SERVICE_LABEL[tab.service]}${tab.ref === undefined ? '' : ` ${tab.service === 'jira' ? 'issue' : 'pull request'} ${refText(tab.ref)}`}`;
  if (node.surfaceType === SURFACE_PROFILE_SETUP) return 'Setup step';
  return DEFAULT_SURFACE_TYPES.find((entry) => entry.id === node.surfaceType)?.label ?? 'Leaf';
}

function isKnownOrigin(origin: string): origin is KnownOrigin {
  return (KNOWN_ORIGINS as readonly string[]).includes(origin) ||
    ['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab'].some((subject) => origin === `janitor:${subject}`);
}
const INBOX_LIST_MAX = 200;
const newest = <T extends { readonly createdAt: string }>(items: readonly T[]): readonly T[] =>
  [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, INBOX_LIST_MAX);

export function inboxSummary(items: readonly InboxItem[]): AssistantInboxSummary {
  const active = items.filter((item) => item.state !== 'done');
  const open = ITEM_KINDS.flatMap((kind) => URGENCIES.flatMap((urgency) => {
    const count = active.filter((item) => item.kind === kind && item.urgency === urgency).length;
    return count === 0 ? [] : [{ kind, urgency, count }];
  }));
  const appItems: AssistantInboxSummary['appItems'][number][] = [];
  const otherItems: AssistantInboxSummary['otherItems'][number][] = [];
  for (const item of active) {
    const origin = isKnownOrigin(item.origin) ? item.origin : 'other';
    const shown = { itemId: item.id, kind: item.kind, folderId: item.folderId, createdAt: item.createdAt,
      ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }) };
    const template = origin === 'other' ? undefined : APP_LINE_TEMPLATES[origin];
    const line = template?.(item);
    if (line !== undefined && origin !== 'other') appItems.push({ ...shown, origin, line });
    else otherItems.push({ ...shown, origin });
  }
  return { open, appItems: newest(appItems), otherItems: newest(otherItems) };
}
