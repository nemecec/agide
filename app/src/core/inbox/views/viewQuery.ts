import type { NodeId } from '../../tree/types';
import type { ItemQuery } from '../types';
import type { InboxView } from '../viewTypes';

/**
 * The folder a view reads. A stored view carries its own folder; the built-in views have none and follow the pane's
 * `folderId` (0043 section 3), so one pane definition serves "All" for a folder.
 */
export const viewFolder = (view: InboxView, paneFolder: NodeId | undefined): NodeId | undefined => (view.builtin ? paneFolder : (view.folderId ?? undefined));

/** What a view asks `inbox_list` for: its filter fields and its folder. */
export type ViewQuery = Omit<ItemQuery, 'limit' | 'sessionId' | 'folderId'> & { readonly folderId?: NodeId };

export function viewQuery(view: InboxView, paneFolder: NodeId | undefined): ViewQuery {
  const { kinds, states, minUrgency, sources, text } = view.filter;
  const folderId = viewFolder(view, paneFolder);
  return {
    ...(folderId === undefined ? {} : { folderId }),
    ...(kinds === undefined ? {} : { kinds }),
    ...(states === undefined ? {} : { states }),
    ...(minUrgency === undefined ? {} : { minUrgency }),
    ...(sources === undefined ? {} : { sources }),
    ...(text === undefined || text.trim() === '' ? {} : { text: text.trim() }),
  };
}
