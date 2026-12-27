import type { UiEvent } from '../../core/commands/uiEvents';
import type { CommandResult } from '../../core/commands/types';
import type { NodeId } from '../../core/tree/types';
import { api } from '../api';

/** What takes typed text: the form fields and the text box of a code editor. */
const TEXT_FIELDS = 'input, textarea, select, [contenteditable], [role="textbox"]';
/** The dialogs and the quick bar. They give the keyboard back when they close, which is no move of the user. */
const OVERLAY = '[aria-modal="true"]';

/** Marks an opening that leaves the keyboard where it is. */
export const KEEP_KEYBOARD = Symbol('keep keyboard');
export type Keyboard = Element | null | typeof KEEP_KEYBOARD;

interface Opening {
  readonly nodeId: NodeId;
  readonly keyboard: Keyboard;
}

/** The element outside the overlays that got the keyboard last. */
let latest: Element | null = null;
/** The element that has the keyboard because its pane opened. */
let given: Element | null = null;
let opening = 0;
export const currentOpening = (): number => opening;
export const cancelOpening = (): void => { opening += 1; };
const requests = new Set<Opening & { ticket: number }>();
export const openingForEvent = (event: UiEvent): number => (event.userRequested ? undefined : [...requests].find(({ nodeId }) => nodeId === event.nodeId)?.ticket) ?? ++opening;
const readyListeners = new Set<(nodeId: NodeId, keyboard: Keyboard) => void>();
export const onNodeRevealed = (listener: (nodeId: NodeId, keyboard: Keyboard) => void): (() => void) => {
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
};
export const nodeRevealed = (nodeId: NodeId, keyboard: Keyboard): void => {
  for (const listener of readyListeners) listener(nodeId, keyboard);
};
/** The latest opening through `ui_focus_node`. */
let opened: Opening | undefined;

/** The element that has the keyboard at a click whose node is known only after a command: `openNode` takes it. */
export const keyboardAtClick = (): Element | null => latest;

/** Opens a node for the user. The answer takes a while, and the user can go on to type elsewhere before its pane shows. */
export function openNode(nodeId: NodeId, keyboard: Element | null = latest): Promise<CommandResult> {
  const request = { nodeId, keyboard, ticket: ++opening };
  requests.add(request);
  return api().invoke('ui_focus_node', { nodeId }).finally(() => requests.delete(request));
}

/** Follows the keyboard and the opened nodes of the window, for `takeKeyboard`. */
export function watchKeyboard(): () => void {
  const onFocusIn = ({ target }: FocusEvent): void => {
    if (!(target instanceof Element) || target.closest(OVERLAY) !== null) return;
    latest = target;
    given = null;
  };
  document.addEventListener('focusin', onFocusIn, true);
  // The event comes before the answer to its request.
  const unsubscribe = api().subscribe((event) => {
    if (event.type === 'ui.focus_node') opened = { nodeId: event.nodeId, keyboard: keyboardForEvent(event) };
    // "Open to the side" shows a node in a second pane, also the one that the first pane shows.
    else if (event.type === 'context.changed' && event.key === 'node.secondary') opened = undefined;
  });
  return () => {
    document.removeEventListener('focusin', onFocusIn, true);
    unsubscribe();
  };
}

/** The keyboard of an opening, read from its event, so that an open pane does not depend on the order of the listeners. */
export const keyboardForEvent = (event: UiEvent): Keyboard => event.keepKeyboard
  ? KEEP_KEYBOARD
  : ([...requests].find(({ nodeId }) => nodeId === event.nodeId) ?? { keyboard: latest }).keyboard;

/** The keyboard at opening, or the marker that prevents taking it. */
export const keyboardAtOpening = (nodeId: NodeId | undefined): Keyboard => (opened !== undefined && opened.nodeId === nodeId ? opened.keyboard : latest);

/** Gives the keyboard to a ready pane unless its opening forbids it or the user moved to a text field. */
export function takeKeyboard(before: Keyboard, focus: () => void): void {
  if (before === KEEP_KEYBOARD) return;
  const active = document.activeElement;
  if (active !== before && active !== given && active?.matches(TEXT_FIELDS)) return;
  focus();
  given = document.activeElement;
}
