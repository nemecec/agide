import { TRUSTED_TITLE_SOURCES, type TreeNode } from '../../../core/tree/types';
import { sealedFolderOf } from '../../../core/tree/sealed';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION, SURFACE_NOTE, SURFACE_MOUNT } from '../../../core/surfaces/types';
import { indexTree, ROOT_ID } from '../../panes/treeModel';
import { plainText } from '../../panes/review/plainText';

export interface TitleRow {
  readonly nodeId: string;
  readonly title: string;
  readonly shown: string;
  readonly parent: string;
  readonly reachable: boolean;
  /** Why the row is there although the list would leave it out, or why its text differs from the one the user ticked. */
  readonly changed?: string;
}
const isNote = (node: TreeNode): boolean => node.kind === 'leaf' && node.surfaceType === SURFACE_NOTE;
/**
 * The titles the user can confirm, in tree order. `skipped` names the nodes whose title changed between the list and the confirm: each
 * stays in the list with its present title, also when an agent wrote it, until the assistant reads it or the node is in the sealed folder.
 */
export function titleRows(nodes: readonly TreeNode[], skipped: ReadonlySet<string> = new Set()): readonly TitleRow[] {
  const index = indexTree(nodes);
  const rows: TitleRow[] = [];
  const seen = new Set<string>();
  function visit(id: string, reachable: boolean) {
    if (seen.has(id)) return;
    seen.add(id);
    const node = index.byId.get(id);
    if (!node) return;
    const children = (index.childIds.get(id) ?? []).map(child => index.byId.get(child)!);
    const hasSession = children.some(child => child.kind === 'leaf' && child.surfaceType === SURFACE_CLAUDE_SESSION);
    reachable ||= hasSession;
    const hasTab = children.some(child => child.kind === 'leaf' && child.surfaceType === SURFACE_BROWSER_TAB);
    const sourceAllowed = node.titleSource === 'unknown' || (node.titleSource === 'external' && isNote(node));
    const kindAllowed = node.kind === 'folder' ? !hasSession && !hasTab : isNote(node) || node.surfaceType === SURFACE_MOUNT;
    const changed = skipped.has(id) && !TRUSTED_TITLE_SOURCES.includes(node.titleSource);
    if (((sourceAllowed && kindAllowed) || changed) && sealedFolderOf({ get: id => index.byId.get(id) }, id) === undefined) {
      rows.push({ nodeId: id, title: node.title, shown: plainText(node.title), parent: plainText(index.byId.get(node.parentId ?? '')?.title ?? 'Top level'), reachable,
        ...(changed ? { changed: `${node.titleSource === 'agent' ? 'an agent changed this title' : 'this title changed'} after you opened the list` } : {}) });
    }
    for (const child of children) visit(child.id, reachable);
  }
  for (const id of index.childIds.get(ROOT_ID) ?? []) visit(id, false);
  return rows;
}
