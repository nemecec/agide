import type { FeatureImplementation } from '@headless-tree/core';

/** How long the move waits for the focused row to render, and how often it looks: the numbers of headless-tree's own move. */
const WAIT_MS = 500;
const STEP_MS = 20;

/**
 * headless-tree moves the DOM focus to the focused row a moment after it asks for it (`updateDomFocus`), so that the row has
 * rendered: after an arrow key, a drop, and when a rename ends. When the focus moves elsewhere in that moment, the late move
 * takes it back: from a rename box that opened meanwhile, which then ends its rename because it lost the focus, from a menu
 * that opened, or from the editor the user clicked to leave a rename. This version of the move drops it once the focus has
 * gone to another element; it moves the focus only from the element that had it when the move was asked for, or from none.
 */
export const deferredFocusFeature: FeatureImplementation = {
  key: 'deferred-focus',
  treeInstance: {
    updateDomFocus: ({ tree }) => {
      const asked = document.activeElement;
      const focusMovedOn = (): boolean => {
        const active = document.activeElement;
        return active !== null && active !== document.body && active !== asked;
      };
      const deadline = Date.now() + WAIT_MS;
      const move = (): void => {
        if (focusMovedOn()) return;
        const element = tree.getFocusedItem().getElement();
        if (element) element.focus();
        else if (Date.now() < deadline) setTimeout(move, STEP_MS);
        else {
          const first = tree.getItems()[0];
          first?.setFocused();
          first?.getElement()?.focus();
        }
      };
      setTimeout(() => {
        if (focusMovedOn()) return;
        tree.getConfig().scrollToItem?.(tree.getFocusedItem());
        move();
      });
    },
  },
};
