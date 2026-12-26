import { HIDDEN } from '../../../core/summary/summaryText';

/** The hidden characters of the summary, and every other code point that Unicode draws as nothing. */
const ESCAPED = new RegExp(HIDDEN.source, 'gu');

const escapeChar = (char: string): string => `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}}`;

/**
 * Makes text written by an agent safe to read: control characters, bidirectional controls and zero-width
 * characters show as visible `\u{...}` escapes, so a path or a line cannot reorder or hide what follows.
 * Line feeds and tabs stay when `multiline` is set; a carriage return always shows as an escape.
 */
export function plainText(text: string, options: { readonly multiline?: boolean } = {}): string {
  const keep = options.multiline === true ? '\n\t' : '';
  return text.replaceAll(ESCAPED, (char) => (keep.includes(char) ? char : escapeChar(char)));
}

/** True when `plainText` changed something, so a view can say that the text held hidden characters. */
export const hasHiddenCharacters = (text: string, options: { readonly multiline?: boolean } = {}): boolean => plainText(text, options) !== text;

/** At most `limit` characters, with the cut marked in the text itself. */
export function shorten(text: string, limit: number): { readonly text: string; readonly cut: boolean } {
  const chars = [...text];
  return chars.length <= limit ? { text, cut: false } : { text: `${chars.slice(0, limit).join('')}…`, cut: true };
}
