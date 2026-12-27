import type { AppLine } from '../inbox/types';
import type { CleanupPayload, CleanupPreview, RulePayload } from '../proposals/types';
import type { TreeService } from '../tree/types';
import { HIDDEN } from '../summary/summaryText';
import { appLineSchema } from '../proposals/cleanupSchemas';
import { REMOVED_NODES_MAX } from './types';

export type PreviewNodes = Pick<TreeService, 'get'>;
const words: Record<RulePayload['subject'], readonly [string, string]> = {
  'ended-session': ['ended session', 'ended sessions'],
  'finished-task': ['finished task', 'finished tasks'],
  'merged-worktree': ['merged working folder', 'merged working folders'],
  'empty-task-folder': ['empty task folder', 'empty task folders'],
  'agent-tab': ['tab opened by an agent', 'tabs opened by agents'],
};
const quoted = (text: string): string => {
  const tokens = [...text].map(char => new RegExp(HIDDEN.source, 'u').test(char) ? `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}` : char);
  if (tokens.join('').length <= 400) return tokens.join('');
  let result = '';
  for (const token of tokens) { if (result.length + token.length > 399) break; result += token; }
  return `${result}…`;
};
const day = (text: string): string => {
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? 'an unknown date' : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
function folderPath(id: string, tree: PreviewNodes): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (let at: string | null = id; at !== null;) {
    if (seen.has(at)) return 'a removed folder';
    seen.add(at);
    const node = tree.get(at);
    if (!node) return 'a removed folder';
    parts.unshift(node.title);
    at = node.parentId;
  }
  return quoted(parts.join(' / '));
}
export function rulePreview(payload: RulePayload, tree: PreviewNodes): AppLine {
  return { line: 'Add a cleanup rule', facts: [
    { label: 'What', value: words[payload.subject][1] }, { label: 'After', value: `${payload.afterDays} days` },
    { label: 'Asks', value: 'Each cleanup asks with a card of its own' },
    ...(payload.folderId === null ? [{ label: 'Where', value: 'the whole profile' }] : []),
  ], quotes: payload.folderId === null ? [] : [{ label: 'Folder', text: folderPath(payload.folderId, tree) }] };
}
export function alwaysRulePreview(payload: RulePayload, tree: PreviewNodes): AppLine | undefined {
  const parts: string[] = [], seen = new Set<string>();
  for (let at = payload.folderId; at !== null;) {
    if (seen.has(at)) return undefined;
    seen.add(at);
    const node = tree.get(at);
    if (!node) return undefined;
    parts.unshift(node.title); at = node.parentId;
  }
  const fullPath = parts.join(' / ').replaceAll(new RegExp(HIDDEN.source, 'gu'), char => `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}}`);
  const line = { line: 'Use this rule for future automatic cleanup', facts: [
    { label: 'What', value: words[payload.subject][1] }, { label: 'After', value: `${payload.afterDays} days` },
    { label: 'Folder id', value: payload.folderId ?? 'the whole profile' },
    { label: 'Attention', value: 'Ignored files, open browser views, work eligible at app start and work you rejected need a card.' },
  ], quotes: payload.folderId === null ? [] : [{ label: 'Complete folder path', text: fullPath }] };
  const parsed = appLineSchema.safeParse(line);
  return parsed.success ? parsed.data : undefined;
}
export function cleanupPreview(payload: CleanupPayload, tree: PreviewNodes): CleanupPreview {
  const alwaysRule = alwaysRulePreview(payload, tree);
  return {
    ...(alwaysRule === undefined ? {} : { alwaysRule }),
    line: `Clean up ${payload.matches.length} ${words[payload.subject][payload.matches.length === 1 ? 0 : 1]}`,
    facts: [{ label: 'Rule', value: `${words[payload.subject][1]}, after ${payload.afterDays} days` }],
    quotes: payload.folderId === null ? [] : [{ label: 'Folder', text: folderPath(payload.folderId, tree) }],
    matches: payload.matches.map(match => {
      if (match.removes.length > REMOVED_NODES_MAX) throw new Error('The card cannot name every node that would go');
      const worktree = match.worktree;
      const lines: Record<RulePayload['subject'], string> = {
        'ended-session': 'Remove an ended session from the tree',
        'finished-task': worktree ? `Remove a finished task and its working folder${worktree.deletesBranch ? ', and delete its branch' : ''}` : 'Remove a finished task from the tree. No file goes',
        'merged-worktree': 'Remove the working folder and the branch of a merged pull request. The folder in the tree stays',
        'empty-task-folder': 'Remove an empty task folder from the tree. No file goes',
        'agent-tab': 'Close a browser tab that an agent opened',
      };
      const nodes = match.removes.map(id => tree.get(id));
      const tabs = nodes.filter(node => node?.kind === 'leaf' && node.surfaceType === 'browser-tab').length;
      const stays: string[] = [];
      if (payload.subject === 'ended-session' || payload.subject === 'finished-task' || payload.subject === 'merged-worktree') stays.push('the transcript');
      if (worktree) stays.push('the session cannot resume');
      if (worktree && !worktree.deletesBranch) stays.push('the branch');
      if (match.directoryStays !== undefined) stays.push("the task's own directory");
      if (payload.subject === 'finished-task' || payload.subject === 'empty-task-folder') stays.push('todo rows and reminders move to the top level');
      return { nodeId: match.nodeId, line: lines[payload.subject], facts: [
        { label: payload.subject === 'empty-task-folder' ? 'Empty since' : 'Ended on', value: day(match.since) },
        ...(worktree ? [{ label: 'Checks', value: `working folder clean, no unpushed commit${worktree.mergedAt === undefined ? '' : `, pull request merged on ${day(worktree.mergedAt)}`}` },
          { label: 'Git ignores', value: `${worktree.ignored.length} entries; a folder stands for everything in it; they go with the working folder` }] : []),
        ...((worktree?.ignored.length ?? 0) > 0 && match.reviewReason !== undefined ? [{ label: 'Attention', value: 'Files ignored by Git require your approval.' }] : []),
        ...(match.reviewReason === 'rejected' ? [{ label: 'Attention', value: 'You rejected cleanup of this work. Read it before approving cleanup.' }] : []),
        ...(match.startupBacklog ? [{ label: 'Attention', value: 'This work was eligible when the app started. Read it before cleanup.' }] : []),
        ...((match.liveViewNodeIds?.length ?? 0) > 0 ? [{ label: 'Attention', value: 'A browser tab is open and may hold text you entered.' }] : []),
        ...(tabs ? [{ label: 'Closes', value: `${tabs} browser tabs` }] : []),
        ...(stays.length ? [{ label: 'Stays', value: stays.join('; ') }] : []),
      ], quotes: [
        { label: 'Title', text: quoted(tree.get(match.nodeId)?.title ?? 'a removed node') },
        ...nodes.map(node => ({ label: node !== undefined && match.liveViewNodeIds?.includes(node.id) ? `Open browser tab ${node.id}` : node?.kind === 'leaf' && node.surfaceType === 'browser-tab' ? 'Browser tabs that close' : 'Title', text: quoted(node?.title ?? 'a removed node') })),
        ...(worktree ? [{ label: 'Working folder', text: quoted(worktree.path) }, { label: 'Branch', text: quoted(worktree.branch) },
          { label: 'Ignored by Git', text: [...worktree.ignored.slice(0, 20).map(quoted), ...(worktree.ignored.length > 20 ? [`and ${worktree.ignored.length - 20} more`] : [])].join('\n') }] : []),
        ...(match.directoryStays === undefined ? [] : [{ label: 'Directory that stays', text: quoted(match.directoryStays) }]),
      ] };
    }),
  };
}
