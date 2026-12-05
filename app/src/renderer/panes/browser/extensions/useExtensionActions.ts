import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../../../api';
import { browserActionApi } from '../extensionActionsApi';
import type { BrowserTabView } from '../model';
import { actionHub } from './actionHub';
import { buttonsOf, type ActionButtonModel } from './actionModel';
import { focusMayReturn, noteOpener, takeOpener } from './popupFocus';

type KnownView = Extract<BrowserTabView, { known: true }>;

const NOT_OBSERVED = (): (() => void) => () => undefined;

export interface ExtensionActionsControl {
  readonly buttons: readonly ActionButtonModel[];
  /** The extension whose popup is open from this tab, if any. */
  readonly expandedId: string | undefined;
  /** Sends a click to the extension's action for this tab. */
  readonly activate: (button: ActionButtonModel, element: HTMLElement) => void;
  /** Registers the element of a button, so focus can go back to it when its popup closes. */
  readonly register: (extensionId: string, element: HTMLElement | null) => void;
}

/**
 * The buttons of the extensions loaded in the tab's service, the state of the popup that one of them opened, and the
 * return of focus to that button when the popup closes.
 */
export function useExtensionActions(leafId: string, view: KnownView): ExtensionActionsControl {
  const { service, contentsId, extensions } = view;
  const partition = `persist:${service}`;
  const shown = contentsId !== undefined && extensions !== undefined && extensions.length > 0 && browserActionApi() !== undefined;

  const subscribe = useCallback((onChange: () => void) => (shown ? actionHub.subscribe(partition, onChange) : NOT_OBSERVED()), [shown, partition]);
  const getSnapshot = useCallback(() => (shown ? actionHub.snapshot(partition) : undefined), [shown, partition]);
  const state = useSyncExternalStore(subscribe, getSnapshot);

  const buttons = useMemo(
    () => (shown && contentsId !== undefined && extensions !== undefined ? buttonsOf(state, { service, contentsId, loaded: extensions }) : []),
    [shown, state, service, contentsId, extensions],
  );

  const [expandedId, setExpandedId] = useState<string | undefined>(undefined);
  const elements = useRef(new Map<string, HTMLElement>());

  useEffect(
    () =>
      api().subscribe((event) => {
        if (event.type !== 'browser.extension_popup_closed' || event.service !== service) return;
        setExpandedId((current) => (current === event.extensionId ? undefined : current));
        const element = elements.current.get(event.extensionId);
        if (takeOpener(leafId, event.extensionId) && element !== undefined && focusMayReturn(document.activeElement, element)) element.focus();
      }),
    [leafId, service],
  );

  const activate = useCallback(
    (button: ActionButtonModel, element: HTMLElement) => {
      const toolbar = browserActionApi();
      if (toolbar === undefined || contentsId === undefined) return;
      const rect = element.getBoundingClientRect();
      if (button.hasPopup) {
        noteOpener(leafId, button.extensionId);
        setExpandedId(button.extensionId);
      }
      const details = { eventType: 'click' as const, extensionId: button.extensionId, tabId: contentsId, anchorRect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } };
      Promise.resolve()
        .then(() => toolbar.activate(partition, details))
        .catch(() => {
          takeOpener(leafId, button.extensionId);
          setExpandedId((current) => (current === button.extensionId ? undefined : current));
        });
    },
    [leafId, partition, contentsId],
  );

  const register = useCallback((extensionId: string, element: HTMLElement | null) => {
    if (element === null) elements.current.delete(extensionId);
    else elements.current.set(extensionId, element);
  }, []);

  return { buttons, expandedId, activate, register };
}
