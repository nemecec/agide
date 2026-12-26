import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { QuickbarSettings } from '../../core/quickbar/types';
import { api } from '../api';
import { openNode } from '../panes/openNode';
import { startNewSession } from '../dialogs/newSession';
import { currentDialog, openDialog, useDialog, type DialogRequest } from '../dialogs/dialogStore';
import { resumeViews, useViewSuspension } from '../panes/browser/suspension';
import { EnterSwallow } from './enterSwallow';
import { QuickBar } from './QuickBar';
import { QuickbarController } from './quickbarController';
import { isQuickbarChord, modalDialogShowing, shouldOpen, type OpenState } from './shortcut';

const newSession = (): string => crypto.randomUUID().slice(0, 8);

/** Gives the keyboard back to the view of a browser tab, after the views are shown again and if it is `wanted` then. False when the tab is gone. */
async function focusView(leafId: string, wanted: () => boolean): Promise<boolean> {
  await resumeViews();
  if (!wanted()) return true;
  const result = await api().invoke('browser_view_focus', { leafId });
  return result.ok;
}

/**
 * Owns the quick command bar of 0053: the Cmd+T listener, the `quickbar.open` event and the bar itself. The chord opens the bar
 * here and tells the app with `quickbar_open {}`, so the app records no browser tab as the opener. A browser tab announces its
 * chord with the event, which carries the tab. The tab is kept for every resolve of that opening and for the keyboard on close.
 * An Enter that ran an action is swallowed until its key is released, so a held key does not act in the dialog or the pane that
 * the action brought up.
 */
export function QuickBarHost() {
  const leaf = useRef<string | undefined>(undefined);
  const opener = useRef<Element | null>(null);
  const viewAfterDialog = useRef<string | undefined>(undefined);
  const presses = useRef(0);

  /**
   * Opens a dialog for the bar. The bar closes first, so its focus trap lets go of the keyboard, and the element the bar came from
   * has the keyboard when the dialog records its opener: closing the dialog returns the keyboard there. A browser tab has no
   * element to return to, and its view must not take the keyboard from the dialog, so the view gets it when the dialog closes.
   */
  function openFromBar(request: DialogRequest): void {
    flushSync(() => undefined);
    const element = opener.current;
    if (element instanceof HTMLElement && element.isConnected) element.focus();
    viewAfterDialog.current = leaf.current;
    if (request.kind !== 'new-session') {
      openDialog(request);
      return;
    }
    void startNewSession(request.folderId, 'Claude session').then((outcome) => {
      if (!('leafId' in outcome)) return;
      viewAfterDialog.current = undefined;
      void openNode(outcome.leafId);
    });
  }

  const [{ controller, swallow }] = useState(() => {
    const swallow = new EnterSwallow();
    const controller = new QuickbarController({ api, openDialog: openFromBar, leafId: () => leaf.current, now: () => performance.now(), onRun: () => swallow.arm() });
    return { controller, swallow };
  });
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const dialog = useDialog();
  const [modelHelp, setModelHelp] = useState(true);
  useViewSuspension(state.open);

  /** The answer turns false when the bar opens again or the user presses the mouse in the window, such as on a terminal, which has the keyboard then. */
  const untouched = useCallback((): (() => boolean) => {
    const before = presses.current;
    return () => !controller.getState().open && presses.current === before;
  }, [controller]);

  useEffect(() => {
    const leafId = viewAfterDialog.current;
    if (dialog !== null || leafId === undefined) return;
    viewAfterDialog.current = undefined;
    void focusView(leafId, untouched());
  }, [dialog, untouched]);

  const begin = useCallback(
    (leafId: string | undefined): void => {
      leaf.current = leafId;
      opener.current = document.activeElement;
      controller.dispatch({ type: 'open', session: newSession() });
    },
    [controller],
  );

  useEffect(() => {
    const gate = (): OpenState => ({ open: controller.getState().open, modalDialog: modalDialogShowing() });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (swallow.swallows(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!isQuickbarChord(event) || !shouldOpen(event, gate())) return;
      event.preventDefault();
      event.stopPropagation();
      begin(undefined);
      void api().invoke('quickbar_open', {});
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.key === 'Enter') swallow.release();
    };
    const onBlur = (): void => swallow.lose();
    const onPointerDown = (): void => void presses.current++;
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointerdown', onPointerDown, true);
    const loadSettings = (): void =>
      void api()
        .invoke<QuickbarSettings>('quickbar_settings_get')
        .then((result) => {
          if (!result.ok) setModelHelp(false);
          else if (typeof result.value?.modelHelp === 'boolean') setModelHelp(result.value.modelHelp);
        });
    loadSettings();
    const unsubscribe = api().subscribe((event) => {
      if (event.type === 'quickbar.open' && shouldOpen({}, gate())) begin(event.leafId);
      else if (event.type === 'quickbar.settings_changed') loadSettings();
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointerdown', onPointerDown, true);
      swallow.dispose();
      unsubscribe();
      controller.dispose();
    };
  }, [controller, swallow, begin]);

  /** Radix gives the keyboard to no element when a dialog has no trigger, so the bar returns it itself. */
  const returnKeyboard = (event: Event): void => {
    event.preventDefault();
    // A dialog that the bar opened owns the keyboard.
    if (currentDialog() !== null) return;
    const element = opener.current;
    const restore = (): void => {
      if (element instanceof HTMLElement && element.isConnected) element.focus();
    };
    const leafId = leaf.current;
    if (leafId === undefined) {
      restore();
      return;
    }
    const wanted = untouched();
    // The view takes the keyboard from the window, so a key that is still down must be released first.
    swallow.afterRelease(() => {
      void focusView(leafId, wanted).then((focused) => {
        if (!focused && wanted()) restore();
      });
    });
  };

  return (
    <QuickBar
      state={state}
      modelHelp={modelHelp}
      onRefuse={(message) => controller.dispatch({ type: 'refuse', message })}
      onType={(text) => controller.dispatch({ type: 'type', text })}
      onEnter={({ repeat }) => controller.dispatch({ type: 'enter', at: performance.now(), repeat })}
      onClose={() => controller.dispatch({ type: 'close' })}
      onCloseAutoFocus={returnKeyboard}
    />
  );
}
