/**
 * The curated imports of Monaco (0047 section 5.2). w-monaco fills this file: the editor API and the contributions of
 * `editor.main.js` of the installed version, without the TypeScript, CSS and HTML language services, the `lsp` export, the
 * command palette, `iPadShowKeyboard`, `inspectTokens` and `toggleHighContrast`, with every Monarch language definition and the
 * JSON mode. Until then nothing imports Monaco and the renderer bundle does not contain it.
 */
export const MONACO_CONTRIBUTIONS: readonly string[] = [];
