import type { TitleSource } from '../tree/types';
import { NOTE_TITLE_MAX, NOTE_UNTITLED, type NoteAuthor } from './types';

/** The source follows the text that gives the title (0054 section 6.2). */
export function newNoteTitle(
  input: { readonly title?: string | undefined; readonly titleSource?: TitleSource | undefined },
  heading: string | undefined,
  author: Pick<NoteAuthor, 'kind'>,
): { readonly title: string; readonly titleSource: TitleSource } {
  const given = input.title?.trim();
  if (given) return { title: given.slice(0, NOTE_TITLE_MAX), titleSource: input.titleSource ?? (author.kind === 'agent' ? 'agent' : 'user') };
  if (heading) return { title: heading.slice(0, NOTE_TITLE_MAX), titleSource: 'external' };
  return { title: NOTE_UNTITLED, titleSource: 'app' };
}
