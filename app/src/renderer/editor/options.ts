import type { EditorSettings } from '../../core/editor/settings';

/**
 * The options every editor starts from (0047 section 5.2), as plain data that w-monaco hands to `monaco.editor.create`.
 * Nothing here imports Monaco, so the table is checked in a unit test. A language service is never on: the quick
 * suggestions, parameter hints, code lenses and the light bulb are off because the slice loads none.
 */
export function baseEditorOptions(settings: Pick<EditorSettings, 'fontSize' | 'lineHeight'>) {
  return {
    automaticLayout: true,
    contextmenu: false,
    links: false,
    minimap: { enabled: false },
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    renderControlCharacters: true,
    unicodeHighlight: { ambiguousCharacters: true, invisibleCharacters: true },
    // U+2028 and U+2029 stay in the text; the default opens a dialog that offers to remove them.
    unusualLineTerminators: 'off',
    quickSuggestions: false,
    suggestOnTriggerCharacters: false,
    wordBasedSuggestions: 'off',
    parameterHints: { enabled: false },
    codeLens: false,
    lightbulb: { enabled: 'off' },
    fixedOverflowWidgets: true,
    accessibilitySupport: 'auto',
  } as const;
}

/** What differs between code and notes. */
export function purposeOptions(purpose: 'code' | 'note', wordWrapCode: 'on' | 'off') {
  return purpose === 'code'
    ? ({ renderWhitespace: 'selection', stickyScroll: { enabled: true }, lineNumbers: 'on', wordWrap: wordWrapCode } as const)
    : ({ renderWhitespace: 'none', stickyScroll: { enabled: false }, lineNumbers: 'off', wordWrap: 'on' } as const);
}

/** The options a diff view adds; a review passes `ignoreTrimWhitespace` false and a read-only pair of sides. */
export function diffOptions(input: { readonly sideBySide: boolean; readonly collapseUnchanged: boolean; readonly ignoreTrimWhitespace?: boolean }) {
  return {
    readOnly: true,
    originalEditable: false,
    renderSideBySide: input.sideBySide,
    useInlineViewWhenSpaceIsLimited: true,
    ignoreTrimWhitespace: input.ignoreTrimWhitespace ?? false,
    hideUnchangedRegions: { enabled: input.collapseUnchanged, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 },
    renderMarginRevertIcon: false,
    renderGutterMenu: false,
    renderIndicators: true,
    maxComputationTime: 5_000,
  } as const;
}
