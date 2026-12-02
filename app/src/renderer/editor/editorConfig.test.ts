import { describe, expect, it } from 'vitest';
import { DEFAULT_EDITOR_SETTINGS } from '../../core/editor/settings';
import { codeEditorOptions, diffEditorOptions, monoFontOf } from './editorConfig';

const mono = '"Test Mono", monospace';

describe('the options of an editor', () => {
  it('start from the contract options, the settings and the mono font of the theme', () => {
    const options = codeEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'code', readOnly: false, fontFamily: mono });
    expect(options, 'the base options and the code purpose').toMatchObject({ contextmenu: false, links: false, fontFamily: mono, fontSize: 13, lineHeight: 18, lineNumbers: 'on', wordWrap: 'off', readOnly: false, renderWhitespace: 'selection' });
    expect(options.stickyScroll, 'sticky scroll for code').toEqual({ enabled: true });
  });

  it('wrap notes, hide their line numbers and turn sticky scroll off', () => {
    expect(codeEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'note', readOnly: false, fontFamily: mono }), 'a note').toMatchObject({ wordWrap: 'on', lineNumbers: 'off', stickyScroll: { enabled: false }, renderWhitespace: 'none' });
  });

  it('let a pane override the wrap of code and follow the profile setting otherwise', () => {
    expect(codeEditorOptions({ settings: { ...DEFAULT_EDITOR_SETTINGS, wordWrapCode: 'on' }, purpose: 'code', readOnly: true, fontFamily: mono }).wordWrap, 'the setting').toBe('on');
    expect(codeEditorOptions({ settings: { ...DEFAULT_EDITOR_SETTINGS, wordWrapCode: 'on' }, purpose: 'code', readOnly: true, wordWrap: 'off', fontFamily: mono }).wordWrap, 'the pane wins').toBe('off');
  });

  it('give the diff the base options and the diff options, read-only, with whitespace changes counted', () => {
    const options = diffEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'reviewing', sideBySide: true, collapseUnchanged: true, fontFamily: mono });
    expect(options, 'a review diff').toMatchObject({ readOnly: true, originalEditable: false, ignoreTrimWhitespace: false, renderSideBySide: true, contextmenu: false, links: false, fontFamily: mono, maxComputationTime: 5_000 });
    expect(options.hideUnchangedRegions, 'collapsing').toEqual({ enabled: true, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 });
  });

  it('never ignore whitespace in a review, whatever the pane passes', () => {
    expect(diffEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'reviewing', sideBySide: true, collapseUnchanged: true, fontFamily: mono, ignoreTrimWhitespace: true }).ignoreTrimWhitespace, 'a review').toBe(false);
    expect(diffEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'compare', sideBySide: true, collapseUnchanged: false, fontFamily: mono, ignoreTrimWhitespace: true }).ignoreTrimWhitespace, 'a compare view may').toBe(true);
  });

  it('wrap the lines of a proposal and keep code unwrapped in a review', () => {
    expect(diffEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'proposal', sideBySide: false, collapseUnchanged: false, fontFamily: mono }), 'a proposal').toMatchObject({ wordWrap: 'on', diffWordWrap: 'on', renderSideBySide: false, lineNumbers: 'off' });
    expect(diffEditorOptions({ settings: DEFAULT_EDITOR_SETTINGS, purpose: 'reviewing', sideBySide: true, collapseUnchanged: true, fontFamily: mono }), 'a review').toMatchObject({ wordWrap: 'off', diffWordWrap: 'off', lineNumbers: 'on' });
  });

  it('read the mono font from the resolved tokens and fall back to a system stack', () => {
    expect(monoFontOf({ 'font.mono': mono }), 'the token').toBe(mono);
    expect(monoFontOf({}), 'no token').toBe('Menlo, monospace');
  });
});
