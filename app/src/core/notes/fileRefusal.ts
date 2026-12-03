import type { FileRefusal } from './types';

/**
 * The sentence for the reason a file cannot be a note's file, for the banner of a refused file note and for the answer of
 * Locate. Each names the real cause; none names a path.
 */
const REFUSAL_TEXT: Readonly<Record<FileRefusal, string>> = {
  protected: 'it is in a place that holds the app\'s own data or credentials',
  directory: 'it is a folder, not a file',
  pipe: 'it is a pipe, not a file with text',
  device: 'it is a device, not a file with text',
  not_regular: 'it is not a regular file',
  too_large: 'it is larger than a note can hold',
  binary: 'it is a binary file, not text',
  not_utf8: 'its text is not UTF-8',
  hard_link: 'it has more than one name, and it is not the file the note was saved to or located',
  link: 'its path is a link to another place',
  unreadable: 'the app may not read it',
  unstable: 'it changed while the app read it',
};

export function describeFileRefusal(refusal: FileRefusal | undefined): string {
  return refusal === undefined ? 'the file cannot be used as a note\'s file' : REFUSAL_TEXT[refusal];
}
