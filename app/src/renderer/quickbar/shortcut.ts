import { overlayRoot } from '../ui/overlayRoot';

/** The keys of a `keydown` event that the chord reads. */
export interface ChordEvent {
  readonly type: string;
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

/** Cmd+T: the Command key and the letter T, with no Control, Alt or Shift (0053 section 6.6). */
export function isQuickbarChord(event: ChordEvent): boolean {
  return event.type === 'keydown' && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 't';
}

export interface OpenState {
  readonly open: boolean;
  readonly modalDialog: boolean;
}

/** Whether a chord or an open event may show the bar: not while it shows, not over a modal dialog, not for a key repeat. */
export function shouldOpen(event: { readonly repeat?: boolean }, state: OpenState): boolean {
  return !state.open && !state.modalDialog && event.repeat !== true;
}

/** Whether a modal dialog shows in the overlay root. A popover has the dialog role too, and is not modal. */
export function modalDialogShowing(root: ParentNode = overlayRoot()): boolean {
  return root.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}
