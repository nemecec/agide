import { applyDisabledKeys } from './keymap';
import type { Monaco } from './monacoLoader';
import { installMonacoTheme } from './themeBridge';

/**
 * Registers a link opener that handles every URI and opens none (0047 sections 5.2 and 8). Editor text is agent text: a link
 * in it, however it reaches Monaco's opener, goes nowhere. The app window's own navigation guards stay behind this one.
 */
export function refuseLinks(monaco: { readonly editor: Pick<Monaco['editor'], 'registerLinkOpener'> }): void {
  monaco.editor.registerLinkOpener({ open: () => Promise.resolve(true) });
}

/** What runs once with the loaded Monaco, before the first editor exists. */
export function setupMonaco(monaco: Monaco): void {
  installMonacoTheme(monaco);
  applyDisabledKeys(monaco);
  refuseLinks(monaco);
}
