import { cleanLine } from '../inbox/text';
import { validTitle } from './limits';
import type { TitleSource } from './types';

const DRAWN = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** One line without escape codes and without characters that hide or reorder text; empty when nothing of it draws a name. */
export function plainTitle(title: string): string {
  const line = cleanLine(title);
  return DRAWN.test(line) ? line : '';
}

/**
 * The title as the tree stores it. An agent's title loses the characters that make a name look like another one. A title of
 * another source stays as it came, trimmed: the user typed it, or it follows a page or a file that is compared with it.
 */
export const storedTitle = (title: string, source: TitleSource): string => validTitle(source === 'agent' || source === 'assistant' ? plainTitle(title) : title);
