import { SUMMARY_MAX_CHARS } from './types.ts';

/** ANSI CSI, OSC and other ESC sequences. */
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
/** Control characters, and the format characters that hide or reorder text: soft hyphen, bidirectional controls, zero-width characters, Unicode tag characters, line and paragraph separators and variation selectors. */
export const HIDDEN = /(?![\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}\u180B-\u180D\u180F])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}\p{Default_Ignorable_Code_Point}]/u;

const escapeChar = (char: string): string => `\\u{${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}}`;

/**
 * The text the model returned, as the app stores and shows it: plain text on one run of lines, escape sequences removed,
 * every other control, bidirectional and zero-width character shown as a visible `\u{...}` escape, and at most
 * `SUMMARY_MAX_CHARS` characters. The cut comes after the escapes and never inside one, so the stored text never
 * exceeds the column's limit. A line feed or a tab becomes a space.
 */
export function summaryTextOf(raw: string, limit: number = SUMMARY_MAX_CHARS): string {
  const flat = raw.replace(ANSI, '').replace(/\s+/g, ' ').trim();
  let out = '';
  let length = 0;
  for (const char of flat) {
    const piece = HIDDEN.test(char) ? escapeChar(char) : char;
    const size = [...piece].length;
    if (length + size > limit) break;
    out += piece;
    length += size;
  }
  return out.trimEnd();
}
