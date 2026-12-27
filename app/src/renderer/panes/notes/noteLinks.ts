import { openSurface } from '../openSurface';
import type { NoteLinkKind } from '../../../core/notes/types';
import type { TreeNode } from '../../../core/tree/types';
import { callCommand, unwrap, unwrapList } from './commandCall';

/**
 * What a click on a link of a note does (0044 section 4.10). The rendered view calls it for a link the user clicked and for no other:
 * an `agide:` link opens in the app, an `http` or `https` link in a browser surface of the note's folder. It returns the failure
 * text, or `undefined` when the link opened.
 */
export async function openNoteLink(link: { readonly targetKind: NoteLinkKind; readonly target: string }, folderId: string): Promise<string | undefined> {
  const focus = async (nodeId: string | undefined): Promise<string | undefined> => {
    if (nodeId === undefined) return 'The link points at something that is not in the tree.';
    const result = await openSurface(nodeId);
    return result.ok ? undefined : result.error.message;
  };

  switch (link.targetKind) {
    case 'node':
      return focus(link.target);
    case 'note': {
      const note = await callCommand('note_get', { noteId: link.target });
      return note.ok ? focus(unwrap<{ nodeId?: string }>(note.value, 'note')?.nodeId) : note.message;
    }
    case 'task': {
      const listed = await callCommand('task_list', { states: ['open', 'in_progress', 'blocked', 'done', 'cancelled'] });
      if (!listed.ok) return listed.message;
      const task = unwrapList<{ id: string; folderId: string; linkNodeId?: string }>(listed.value, 'tasks').find((candidate) => candidate.id === link.target);
      return task === undefined ? 'The task is gone.' : focus(task.linkNodeId ?? task.folderId);
    }
    case 'item': {
      const opened = await callCommand('inbox_open_item', { itemId: link.target });
      return opened.ok ? undefined : opened.message;
    }
    case 'url': {
      const tab = await callCommand<{ node?: TreeNode }>('browser_new_tab', { folderId, url: link.target });
      return tab.ok ? focus(tab.value.node?.id) : tab.message;
    }
  }
}
