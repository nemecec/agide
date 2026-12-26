import type { TreeNode, TreeService } from '../tree/types';
import { capLine, plainLine } from '../window/plainLine';
import { cleanAssistantText } from './projection';

export interface AuditSummary { readonly activity: string; readonly handover: string }
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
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
export function callSummary(commandId: string, input: unknown, tree: Pick<TreeService, 'get'>): AuditSummary {
  const value = typeof input === 'object' && input !== null ? input : {};
  const read = (key: string): unknown => { try { return Reflect.get(value, key); } catch { return undefined; } };
  const title = (): string => { const text = read('title'); return titleText(typeof text === 'string' ? text : ''); };
  const id = idText(read(commandId.startsWith('reminder') ? 'reminderId' : 'taskId'));
  const state = read('state');
  const validState = typeof state === 'string' && ['open', 'in_progress', 'done', 'cancelled', 'blocked'].includes(state);
  switch (commandId) {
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
    case 'inbox_post': return { activity: 'Post a message to the inbox', handover: 'post to the inbox' };
    default: return { activity: `Call ${commandId}`, handover: `call ${commandId}` };
  }
}
