import type { CommandResult } from '../../core/commands/types';
import type { NodeId } from '../../core/tree/types';
import { api } from '../api';

/** What takes typed text: the form fields and the text box of a code editor. */
const TEXT_FIELDS = 'input, textarea, select, [contenteditable], [role="textbox"]';
/** The dialogs and the quick bar. They give the keyboard back when they close, which is no move of the user. */
const OVERLAY = '[aria-modal="true"]';

interface Opening {
  readonly nodeId: NodeId;
  readonly keyboard: Element | null;
}

/** The element outside the overlays that got the keyboard last. */
let latest: Element | null = null;
/** The element that has the keyboard because its pane opened. */
let given: Element | null = null;
const requests = new Set<Opening>();
/** The latest opening through `ui_focus_node`. */
let opened: Opening | undefined;

/** Opens a node for the user. The answer takes a while, and the user can go on to type elsewhere before its pane shows. */
export function openNode(nodeId: NodeId): Promise<CommandResult> {
  const request: Opening = { nodeId, keyboard: latest };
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
    if (event.type === 'ui.focus_node') opened = [...requests].find(({ nodeId }) => nodeId === event.nodeId) ?? { nodeId: event.nodeId, keyboard: latest };
    // "Open to the side" shows a node in a second pane, also the one that the first pane shows.
    else if (event.type === 'context.changed' && event.key === 'node.secondary') opened = undefined;
  });
  return () => {
    document.removeEventListener('focusin', onFocusIn, true);
    unsubscribe();
  };
}

/** The element that had the keyboard when the node was asked for, or has it when the pane opens in another way. */
export const keyboardAtOpening = (nodeId: NodeId | undefined): Element | null => (opened !== undefined && opened.nodeId === nodeId ? opened.keyboard : latest);

/** Gives the keyboard to a pane that is ready, unless a text field got it after `before` had it: that text is not for the pane. */
export function takeKeyboard(before: Element | null, focus: () => void): void {
  const active = document.activeElement;
  if (active !== before && active !== given && active?.matches(TEXT_FIELDS)) return;
  focus();
  given = document.activeElement;
}
