import { describe, expect, it } from 'vitest';
import { DEFAULT_EDITOR_SETTINGS } from '../../core/editor/settings';
import { baseEditorOptions, diffOptions, purposeOptions } from './options';

describe('editor options', () => {
  it('turn off every language service, the context menu and link detection, and show control and confusable characters', () => {
    const options = baseEditorOptions(DEFAULT_EDITOR_SETTINGS);
    expect([options.contextmenu, options.links, options.quickSuggestions, options.codeLens, options.suggestOnTriggerCharacters, options.wordBasedSuggestions], 'services and menus are off').toEqual([false, false, false, false, false, 'off']);
    expect(options.renderControlCharacters, 'control characters are drawn').toBe(true);
    expect(options.unusualLineTerminators, 'the line and the paragraph separator stay without a dialog').toBe('off');
    expect(options.unicodeHighlight, 'ambiguous and invisible characters are marked').toEqual({ ambiguousCharacters: true, invisibleCharacters: true });
    expect([options.fontSize, options.lineHeight], 'the settings').toEqual([13, 18]);
  });

  it('wrap notes and keep sticky scroll and line numbers for code', () => {
    expect(purposeOptions('note', 'off'), 'notes wrap whatever the code setting is').toMatchObject({ wordWrap: 'on', lineNumbers: 'off', stickyScroll: { enabled: false } });
    expect(purposeOptions('code', 'off'), 'code follows its setting').toMatchObject({ wordWrap: 'off', lineNumbers: 'on', stickyScroll: { enabled: true } });
  });

  it('make a diff read-only, count whitespace changes, switch to inline in narrow panes and collapse unchanged regions with three lines of context', () => {
    const options = diffOptions({ sideBySide: true, collapseUnchanged: true });
    expect(options, 'the review diff').toMatchObject({ readOnly: true, originalEditable: false, ignoreTrimWhitespace: false, useInlineViewWhenSpaceIsLimited: true, maxComputationTime: 5_000, renderSideBySide: true });
    expect(options.hideUnchangedRegions, 'collapsing').toEqual({ enabled: true, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 });
    expect(diffOptions({ sideBySide: false, collapseUnchanged: false }).hideUnchangedRegions.enabled, 'collapsing off').toBe(false);
  });
});

it('preserves Unicode line separators without a removal prompt', () => {
  expect(baseEditorOptions(DEFAULT_EDITOR_SETTINGS), 'opening text preserves U+2028 and U+2029').toMatchObject({ unusualLineTerminators: 'off' });
});
