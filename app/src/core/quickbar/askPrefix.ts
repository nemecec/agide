import { HIDDEN } from '../summary/summaryText';

/** Leading white space and invisible characters, then the assistant prefix. */
const PREFIX = new RegExp(`^(?:\\s|(?!\\s)${HIDDEN.source})*>`, 'u');

/** Text after the prefix, as typed. */
export function assistantPart(text: string): string | undefined {
  const prefix = PREFIX.exec(text);
  return prefix === null ? undefined : text.slice(prefix[0].length);
}

export const ONE_LINE_ONLY = "The text has more than one line. Type it in the assistant's terminal";

/** A final clipboard line break is harmless; internal line breaks cannot survive the field. */
export function pastesLines(before: string, pasted: string, after: string): boolean {
  const text = assistantPart(`${before}${pasted}${after}`);
  return text !== undefined && /[\n\r\u2028\u2029]/.test(text.trim());
}
