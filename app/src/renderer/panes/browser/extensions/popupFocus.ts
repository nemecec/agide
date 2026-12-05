interface Opener {
  readonly leafId: string;
  readonly extensionId: string;
}

/** The button whose click opened the popup that is open now. A popup is a window of its own, so one is open at a time. */
let opener: Opener | undefined;

export function noteOpener(leafId: string, extensionId: string): void {
  opener = { leafId, extensionId };
}

/** True once for the button that opened the popup, and then the opener is forgotten. */
export function takeOpener(leafId: string, extensionId: string): boolean {
  if (opener?.leafId !== leafId || opener.extensionId !== extensionId) return false;
  opener = undefined;
  return true;
}

/**
 * When the popup closes, focus goes back to its button unless the user already moved it: a click into the chrome of the tab
 * closes the popup too, and the control that was clicked keeps the focus.
 */
export function focusMayReturn(active: Element | null, button: HTMLElement): boolean {
  return active === null || active === document.body || active === button;
}
