/**
 * The "Restore" action on the card of a resolved note removal: it lists the recovery copies of the request (`note_recovery_list`)
 * and restores one as a new note (`note_restore`), as long as the copy is kept (0046 decision 6). Rendered by `ItemCardExtras`.
 * Owner: w-editor. Renders nothing until it is built.
 */
export function RestoreRemovedNotes(_props: { readonly requestId: string }) {
  return null;
}
