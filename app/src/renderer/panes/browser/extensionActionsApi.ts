import type { BrowserActionApi } from './extensions/actionTypes';

export type { ActivateDetails, BrowserActionApi, BrowserActionState, ExtensionActionState, TabActionValues } from './extensions/actionTypes';

interface Seams {
  /** The preload's object cannot be redefined, so a test sets its own here, as `__agideApi` does for `api`. */
  __agideBrowserAction?: BrowserActionApi;
  browserAction?: BrowserActionApi;
}

/** The toolbar API of the extension library, or undefined where the preload did not install it (tests). */
export function browserActionApi(): BrowserActionApi | undefined {
  const scope = window as unknown as Seams;
  return scope.__agideBrowserAction ?? scope.browserAction;
}
