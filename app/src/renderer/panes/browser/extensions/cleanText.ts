const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Text from an extension without control or format characters, trimmed; nothing is cut. */
export const plainText = (text: string): string => text.replace(INVISIBLE, '').trim();

/** Plain text cut at a character (never inside a surrogate pair); a missing text is empty. */
export function cleanText(text: string | undefined, limit: number): string {
  if (text === undefined) return '';
  return Array.from(plainText(text)).slice(0, limit).join('').trim();
}
