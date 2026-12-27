import { HIDDEN } from '../summary/summaryText.ts';

/** ANSI CSI, OSC and other ESC sequences. */
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
/** Line and paragraph separators. */
const SEPARATORS = /[\u2028\u2029]/g;

/** Scripts whose letters change their shape at a joiner or a non-joiner. */
const JOINING = ['Arab', 'Syrc', 'Nkoo', 'Mong', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh'].map((script) => `\\p{scx=${script}}`).join('');
/** Hidden characters at a place where they change what a reader sees. */
const SHAPING = [
  '(?<=\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]',
  '(?<=[0-9#*])\\uFE0F(?=\\u20E3)',
  '(?<=\\p{Extended_Pictographic}[\\uFE0F\\p{Emoji_Modifier}]?)\\u200D(?=\\p{Extended_Pictographic})',
  `(?<=(?=[\\p{L}\\p{M}\\p{N}])(?!\\p{DI})[${JOINING}])[\\u200C\\u200D]`,
  '(?<=[\\u2801-\\u28FF])\\u2800',
].join('|');
/**
 * What a reader does not see in a text, or what reorders it: control and format characters, code points that draw nothing, and lone
 * surrogates, two of which can join into such a character. Joined emoji, the joiners of a script, a Mongolian variant behind its
 * letter and the blank cell in braille text are not among them.
 */
const UNSEEN = new RegExp(`(?!${SHAPING})(?:${HIDDEN.source}|[\\p{Cs}\\u2800\\u{1D159}]|(?<![\\u1820-\\u18AA])[\\u180B-\\u180D\\u180F])`, 'gu');

/** Removes escape sequences and the characters that a reader does not see; line and paragraph separators become line feeds. Keeps tabs and line feeds. */
export function cleanText(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(SEPARATORS, '\n').replace(UNSEEN, (char) => (char === '\n' || char === '\t' ? char : ''));
}

/** Shows the characters that a reader does not see as visible `\u{...}` escapes, except those in `keep`. */
export function escapeUnseen(text: string, keep = ''): string {
  return text.replace(UNSEEN, (char) => (keep.includes(char) ? char : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}`));
}

/** A cleaned single line: line breaks and tabs become spaces, runs of spaces collapse, ends trimmed. */
export function cleanLine(text: string): string {
  return cleanText(text).replace(/\s+/g, ' ').trim();
}

const PAIR = /^[\ud800-\udbff][\udc00-\udfff]$/;
const insidePair = (text: string, at: number): boolean => at > 0 && PAIR.test(text.slice(at - 1, at + 1));

/** The first `units` UTF-16 units of the text; a character that the cut would split is left out. */
export function cutAtCharacter(text: string, units: number): string {
  return text.slice(0, insidePair(text, units) ? units - 1 : units);
}

/** The last `units` UTF-16 units of the text; a character that the cut would split is left out. */
export function tailAtCharacter(text: string, units: number): string {
  const from = Math.max(0, text.length - units);
  return text.slice(insidePair(text, from) ? from + 1 : from);
}
