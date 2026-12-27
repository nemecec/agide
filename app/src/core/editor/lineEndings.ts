export type LineEnding = '\n' | '\r\n';

/** The line ending that every line of `text` has: `mixed` when they differ or one is a lone carriage return, `undefined` for a text of one line. */
export function lineEndingOf(text: string): LineEnding | 'mixed' | undefined {
  if (!text.includes('\r')) return text.includes('\n') ? '\n' : undefined;
  return /\r(?!\n)|(?<!\r)\n/u.test(text) ? 'mixed' : '\r\n';
}

export const withLineEnding = (text: string, ending: LineEnding): string => text.replace(/\r\n|\r|\n/gu, ending);
