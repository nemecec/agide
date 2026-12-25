const ELLIPSIS = '…';

const LINE_BREAKS = /[\t\n\v\f\r\u0085]/g;
/** Control characters (C0, DEL, C1), format characters (bidirectional controls, zero-width characters, the byte order mark) and lone surrogates. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
/** Letters and marks that draw nothing: the Hangul fillers, the combining grapheme joiner, the Khmer inherent vowels and the blank braille pattern. */
const BLANK_LOOKING = /[\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/g;

/** One line of text without invisible or direction-changing characters, with single spaces. */
export function plainLine(text: string): string {
  return text.replace(LINE_BREAKS, ' ').replace(INVISIBLE, '').replace(BLANK_LOOKING, '').replace(/\s+/g, ' ').trim();
}

/** Cuts to `max` characters, the ellipsis included, never inside a surrogate pair. */
export function capLine(text: string, max: number): string {
  const characters = Array.from(text);
  if (characters.length <= max) return text;
  return `${characters.slice(0, max - 1).join('').trimEnd()}${ELLIPSIS}`;
}
