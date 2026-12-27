import { SURFACE_NOTE } from '../../../core/surfaces/types';
import type { NodeId } from '../../../core/tree/types';
import { plainText } from '../review/plainText';
import type { TreeIndex } from '../treeModel';

/** At most this many note titles are named in the question; the rest are counted. */
export const NAMED_NOTES = 8;

const quoted = (title: string): string => `"${plainText(title)}"`;

/** The titles of the note leaves at and below a node, in tree order. */
export function notesBelow(index: TreeIndex, nodeId: NodeId): string[] {
  const titles: string[] = [];
  const pending = [nodeId];
  const seen = new Set<NodeId>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = index.byId.get(id);
    if (node?.kind === 'leaf' && node.surfaceType === SURFACE_NOTE) titles.push(node.title);
    const children = index.childIds.get(id) ?? [];
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
  }
  return titles;
}

/**
 * The question the tree asks before the user removes a node, or `undefined` when it asks nothing: a node with children asks as it
 * always did, and any removal that holds notes names them and says that their text and history cannot be brought back (the user's
 * decision of 2026-12-02; there is no trash). The titles are data and show escaped.
 */
export function removalPrompt(index: TreeIndex, nodeId: NodeId): string | undefined {
  const node = index.byId.get(nodeId);
  if (node === undefined) return undefined;
  const notes = notesBelow(index, nodeId);
  const hasChildren = (index.childIds.get(nodeId)?.length ?? 0) > 0;
  if (notes.length === 0) return hasChildren ? `Delete ${quoted(node.title)} and everything inside it?` : undefined;
  if (node.kind === 'leaf') return `Delete the note ${quoted(node.title)}? Its text and history are deleted with it and cannot be brought back.`;
  const named = notes.slice(0, NAMED_NOTES).map(quoted).join(', ');
  const more = notes.length > NAMED_NOTES ? ` and ${String(notes.length - NAMED_NOTES)} more` : '';
  return `Delete ${quoted(node.title)} and everything inside it? This deletes the ${notes.length === 1 ? 'note' : 'notes'} ${named}${more}. Their text and history are deleted with them and cannot be brought back.`;
}
