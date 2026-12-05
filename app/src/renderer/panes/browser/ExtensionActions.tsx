import type { BrowserTabView } from './model';

export interface ExtensionActionsProps {
  readonly leafId: string;
  /** The state of the tab; its service decides which extensions have a button. */
  readonly view: BrowserTabView & { readonly known: true };
}

/** The toolbar buttons of the extensions loaded for the tab's service. They are not built yet, so nothing is drawn. */
export function ExtensionActions(_props: ExtensionActionsProps) {
  return null;
}
