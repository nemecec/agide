import { isAccessRequestOrigin } from '../../../core/access/accessCard';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { CaptureNoteAction } from './CaptureNoteAction';
import { RestoreRemovedNotes } from './RestoreRemovedNotes';

/** Whether the item is the access request of a removal of notes, whose card lists the copies the app kept (0046 decision 6). */
export function isNoteRemovalRequest(item: Pick<ItemRow, 'origin' | 'payload'>): boolean {
  return isAccessRequestOrigin(item.origin) && (item.payload as { action?: unknown } | undefined)?.action === 'note.remove';
}

/**
 * The kind-independent slot of the item card, after its actions (0044 section 4.15). Every item in a folder offers "Capture as note";
 * the card of a removal of notes offers "Restore" for each copy once the removal ran. The restore list is read again when the item
 * changes, so the copies appear when the user allows the removal while the card is open.
 */
export function ItemCardExtras({ item }: { readonly item: ItemRow }) {
  return (
    <>
      {item.folderId === null ? null : <CaptureNoteAction key={item.id} item={item} />}
      {isNoteRemovalRequest(item) ? <RestoreRemovedNotes key={`${item.id}:${item.updatedAt}`} requestId={item.id} /> : null}
    </>
  );
}
