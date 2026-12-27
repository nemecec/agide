import { parseTaskSource } from '../tasks/parseSource';
import type { TreeNode, TreeService } from '../tree/types';
import { capLine, plainLine } from '../window/plainLine';
import { cleanAssistantText } from './projection';

export interface AuditSummary { readonly activity: string; readonly handover: string }
const ID = /^(?:(?:read|prop|jan)_)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function idText(id: unknown): string {
  return typeof id === 'string' && ID.test(id) ? id : 'an unknown id';
}
export function titleText(title: string): string {
  const line = plainLine(cleanAssistantText(title)).replaceAll('"', "'");
  return line ? `"${capLine(line, 60)}"` : 'a title without visible characters';
}
export function activityName(node: Pick<TreeNode, 'id' | 'title' | 'titleSource'> | undefined, id: unknown): string {
  if (!node) return idText(id);
  if (node.titleSource === 'user' || node.titleSource === 'assistant') return titleText(node.title);
  const source = { agent: 'title from an agent', external: 'title from a page', app: 'title from the app', unknown: 'title of unknown origin' }[node.titleSource];
  return `${idText(node.id)} (${source})`;
}
function messageAddressId(value: unknown, prefix = ''): string {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return 'an unknown id';
  const bare = value.slice(prefix.length);
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bare) ? value : 'an unknown id';
}

export function callSummary(commandId: string, input: unknown, tree: Pick<TreeService, 'get'>): AuditSummary {
  const value = typeof input === 'object' && input !== null ? input : {};
  const read = (key: string): unknown => { try { return Reflect.get(value, key); } catch { return undefined; } };
  const title = (): string => { const text = read('title'); return titleText(typeof text === 'string' ? text : ''); };
  const id = idText(read(commandId.startsWith('reminder') ? 'reminderId' : 'taskId'));
  const state = read('state');
  const validState = typeof state === 'string' && ['open', 'in_progress', 'done', 'cancelled', 'blocked'].includes(state);
  switch (commandId) {
    case 'reader_start': {
      const question = read('question');
      const q = typeof question === 'string' && ['triage', 'locate', 'session_state', 'page_refs'].includes(question) ? question : undefined;
      const raw = read('source');
      const source = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
      const kind = source.kind;
      let detail = 'over nodes of the tree';
      if (kind === 'pull-request' && typeof source.ref === 'string') {
        const parsed = parseTaskSource(source.ref);
        if (parsed.kind === 'pull-request') detail = `for the pull request ${parsed.owner}/${parsed.repo}#${parsed.number}`;
      } else if (kind === 'tab') detail = `for the tab ${idText(source.leafId)}`;
      else if (kind === 'session') detail = `for the session ${idText(source.sessionId)}`;
      const sourceKind = typeof kind === 'string' && ['pull-request', 'tab', 'session'].includes(kind) ? `, ${kind}` : '';
      return { activity: `Start a reader${q ? ` (${q})` : ''} ${detail}`, handover: `start a reader${q ? `, ${q}` : ''}${sourceKind}` };
    }
    case 'assistant_suggestion_apply': {
      const use = read('use');
      const fields = ['newFolderTitle', 'launch', 'taskTitle', 'placement'].filter(field => Array.isArray(use) && use.includes(field));
      const text = `what the reader ${idText(read('runId'))} suggests${fields.length ? `: ${fields.join(', ')}` : ''}`;
      return { activity: `Propose ${text}`, handover: `propose ${text}` };
    }
    case 'janitor_rule_propose': {
      const subject = read('subject');
      const valid = typeof subject === 'string' && ['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab'].includes(subject);
      const folderId = read('folderId');
      let node: TreeNode | undefined;
      try { if (typeof folderId === 'string') node = tree.get(folderId); } catch { /* Missing nodes use their id. */ }
      const days = read('afterDays');
      const suffix = typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 365 ? `, after ${days} days` : '';
      const rule = `the cleanup rule${valid ? ` ${subject}` : ''}`;
      return { activity: `Propose ${rule} for ${folderId === null ? 'the whole profile' : activityName(node, folderId)}${suffix}`, handover: `propose ${rule} for ${folderId === null ? 'the whole profile' : idText(folderId)}${suffix}` };
    }
    case 'assistant_focus': {
      const nodeId = read('nodeId');
      let node: TreeNode | undefined;
      try { if (typeof nodeId === 'string') node = tree.get(nodeId); } catch { /* Missing nodes use their id. */ }
      return { activity: `Show ${activityName(node, nodeId)}`, handover: `show ${idText(nodeId)}` };
    }
    case 'task_create': return { activity: `Make the todo task ${title()}`, handover: 'make a todo task' };
    case 'reminder_create': return { activity: `Make the reminder ${title()}`, handover: 'make a reminder' };
    case 'task_update':
    case 'reminder_update': {
      const task = commandId === 'task_update';
      const fields = (task ? ['title', 'notes', 'state', 'dueAt', 'externalUrl'] : ['title', 'details', 'dtstart', 'tzid', 'rrule', 'catchUp']).filter(key => read(key) !== undefined).map(key => key === 'state' && validState ? `state ${state}` : key);
      const subject = task ? 'todo task' : 'reminder';
      return { activity: `Change the ${subject} ${id}${fields.length ? `: ${fields.join(', ')}` : ''}${typeof read('title') === 'string' ? ` ${title()}` : ''}`, handover: `change the ${subject} ${id}${task && validState ? `, state ${state}` : ''}` };
    }
    case 'reminder_set_enabled': {
      const action = read('enabled') === true ? 'on' : 'off';
      return { activity: `Turn the reminder ${id} ${action}`, handover: `turn the reminder ${id} ${action}` };
    }
    case 'message_send': {
      const to = read('to');
      if (typeof to === 'object' && to !== null) {
        if ('session' in to) {
          const target = messageAddressId(to.session);
          return { activity: `Send a message to session ${target}`, handover: `send a message to session ${target}` };
        }
        if ('swarm' in to) {
          const target = messageAddressId(to.swarm);
          return { activity: `Send a message to swarm ${target}`, handover: `send a message to swarm ${target}` };
        }
        if ('replyTo' in to) {
          const target = messageAddressId(to.replyTo, 'msg_');
          return { activity: `Reply to message ${target}`, handover: `reply to message ${target}` };
        }
      }
      return { activity: 'Send a message to an unknown address', handover: 'send a message to an unknown address' };
    }
    case 'inbox_post': return { activity: 'Post a message to the inbox', handover: 'post to the inbox' };
    default: return { activity: `Call ${commandId}`, handover: `call ${commandId}` };
  }
}
