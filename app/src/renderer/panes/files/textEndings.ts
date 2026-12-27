/** Monaco keeps one line ending per model. Mixed endings and lone carriage returns stay read-only. */
export function mixedEndings(text: string): boolean {
  const endings: string[] = text.match(/\r\n|\r|\n/g) ?? [];
  return endings.includes('\r') || new Set(endings).size > 1;
}
export const MIXED_ENDINGS_NOTICE = 'Mixed line endings. This file is read-only to preserve its line endings.';
