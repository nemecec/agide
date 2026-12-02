import type { EditorSettings } from '../../core/editor/settings';
import { baseEditorOptions, diffOptions, purposeOptions } from './options';

/** The font of the theme's `font.mono` token; a stack of system fonts when the token is missing. */
export const monoFontOf = (tokens: Readonly<Record<string, string>>): string => tokens['font.mono'] ?? 'Menlo, monospace';

export interface CodeEditorConfig {
  readonly settings: EditorSettings;
  readonly purpose: 'code' | 'note';
  readonly readOnly: boolean;
  readonly wordWrap?: 'on' | 'off' | undefined;
  readonly fontFamily: string;
}

/** The options of a code or note editor: the contract base, the purpose's own and the pane's choices. */
export function codeEditorOptions(config: CodeEditorConfig) {
  const purpose = purposeOptions(config.purpose, config.settings.wordWrapCode);
  return {
    ...baseEditorOptions(config.settings),
    ...purpose,
    fontFamily: config.fontFamily,
    readOnly: config.readOnly,
    wordWrap: config.wordWrap ?? purpose.wordWrap,
  };
}

export interface DiffEditorConfig {
  readonly settings: EditorSettings;
  readonly purpose: 'reviewing' | 'proposal' | 'compare';
  readonly sideBySide: boolean;
  readonly collapseUnchanged: boolean;
  readonly ignoreTrimWhitespace?: boolean | undefined;
  readonly fontFamily: string;
}

/** The options of a diff editor: a proposal reads like a note, a review and a compare view like code. Whitespace changes are changes in a review, whatever the pane passes. */
export function diffEditorOptions(config: DiffEditorConfig) {
  const purpose = purposeOptions(config.purpose === 'proposal' ? 'note' : 'code', config.settings.wordWrapCode);
  const ignoreTrimWhitespace = config.purpose === 'reviewing' ? false : config.ignoreTrimWhitespace;
  const diff = diffOptions({ sideBySide: config.sideBySide, collapseUnchanged: config.collapseUnchanged, ...(ignoreTrimWhitespace === undefined ? {} : { ignoreTrimWhitespace }) });
  return {
    ...baseEditorOptions(config.settings),
    ...purpose,
    ...diff,
    fontFamily: config.fontFamily,
    diffWordWrap: purpose.wordWrap,
  };
}
