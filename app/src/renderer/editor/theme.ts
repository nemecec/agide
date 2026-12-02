/**
 * The Monaco theme of the app (0047 section 5.3). Monaco refuses CSS variables, so w-monaco resolves each token to the colour the
 * page draws (through one hidden element and `getComputedStyle`) every time the theme changes and passes `#rrggbbaa` values to
 * `defineTheme`. This table is the contract: which Monaco colour takes which token. The values are never literals.
 */

/** A token of 0035, or a mix of two tokens in `percent` of the second. */
export type ThemeSource = string | { readonly mix: readonly [string, string]; readonly percent: number };

export const MONACO_COLOUR_SOURCES: Readonly<Record<string, ThemeSource>> = {
  'editor.background': 'surface.content',
  'editorGutter.background': 'surface.content',
  'diffEditor.unchangedRegionBackground': 'surface.content',
  'editor.foreground': 'text.primary',
  'editorLineNumber.foreground': 'text.tertiary',
  'editorLineNumber.activeForeground': 'text.secondary',
  'editor.selectionBackground': 'selection',
  'editor.inactiveSelectionBackground': 'selection.inactive',
  'editorCursor.foreground': 'accent.text',
  'editor.lineHighlightBackground': 'surface.hover',
  'editor.findMatchBackground': 'warning.bg',
  'editor.findMatchHighlightBackground': 'warning.bg',
  'diffEditor.insertedLineBackground': 'success.bg',
  'diffEditorGutter.insertedLineBackground': 'success.bg',
  'diffEditor.removedLineBackground': 'danger.bg',
  'diffEditorGutter.removedLineBackground': 'danger.bg',
  'diffEditor.insertedTextBackground': { mix: ['success.bg', 'success.fg'], percent: 20 },
  'diffEditor.removedTextBackground': { mix: ['danger.bg', 'danger.fg'], percent: 20 },
  'editorWidget.background': 'surface.overlay',
  'editorHoverWidget.background': 'surface.overlay',
  'editorStickyScroll.background': 'surface.overlay',
  'editorWidget.border': 'border.default',
  'editorHoverWidget.border': 'border.default',
  'input.background': 'surface.inset',
  'input.border': 'border.strong',
  focusBorder: 'focus.ring',
  'scrollbarSlider.background': 'scrollbar.thumb',
  'editorIndentGuide.background1': 'border.subtle',
  'editorOverviewRuler.border': 'border.subtle',
  'editorBracketMatch.border': 'border.strong',
  'editorError.foreground': 'danger.fg',
  'editorWarning.foreground': 'warning.fg',
  'editorInfo.foreground': 'info.fg',
  'editorUnicodeHighlight.border': 'warning.fg',
};

/** The tokens the table names, once each. */
export function themeTokens(): string[] {
  const tokens = Object.values(MONACO_COLOUR_SOURCES).flatMap((source) => (typeof source === 'string' ? [source] : [...source.mix]));
  return [...new Set(tokens)];
}

/** The theme id of a theme and scheme: `agide-<theme id>-<light|dark>`. */
export const monacoThemeId = (themeId: string, scheme: 'light' | 'dark'): string => `agide-${themeId}-${scheme}`;

/** The base Monaco theme whose token rules colour code under an Agide theme. */
export const monacoBase = (scheme: 'light' | 'dark'): 'vs' | 'vs-dark' => (scheme === 'dark' ? 'vs-dark' : 'vs');

/** Fills the table from a reader that returns the resolved colour of a token; a mix is the reader's own job (`mix`). */
export function monacoColours(read: (token: string) => string, mix: (a: string, b: string, percent: number) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(MONACO_COLOUR_SOURCES).map(([name, source]) => [name, typeof source === 'string' ? read(source) : mix(read(source.mix[0]), read(source.mix[1]), source.percent)]));
}
