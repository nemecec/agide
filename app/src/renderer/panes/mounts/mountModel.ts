import { languageFor } from '../../../core/editor/languages';
import type { Mount, MountEntry } from '../../../core/mounts/types';
import type { NoteFormat } from '../../../core/notes/types';

/** The pure rules of the mount views: where a file opens, how a refusal reads, what the settings line says. */

/** A Markdown or plain-text file opens in the note view; a file with a code language opens in the file pane (0044 section 4.11). */
export function routeOf(path: string): 'text' | 'code' {
  const language = languageFor(path);
  return language === 'markdown' || language === 'plaintext' ? 'text' : 'code';
}

export const formatOf = (path: string): NoteFormat => (languageFor(path) === 'markdown' ? 'markdown' : 'text');

export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A link inside the mount opens as its target; a link out of it and a link to nothing never open. */
export const opensFromRow = (entry: MountEntry): boolean => entry.type === 'file' || (entry.type === 'link' && entry.link === 'inside');

const REFUSALS: Readonly<Record<string, string>> = {
  binary: 'This file is not text.',
  too_large: 'This file is larger than the editor opens.',
  not_regular: 'This is not a regular file.',
  leaves_mount: 'This link leads outside the mount.',
  missing: 'Nothing is at this path any more.',
  hidden: 'Hidden files are not shown for this mount. Switch "Show hidden files" on to open it.',
  changed: 'The path changed while it was read. Open it again.',
};

export const refusalText = (reason: string | undefined, fallback: string): string => (reason === undefined ? undefined : REFUSALS[reason]) ?? fallback;

/** The line of the settings popover about the entries and the watch tier (0044 section 4.8). */
export function tierLine(mount: { readonly kind: Mount['kind']; readonly entryCount?: number | undefined; readonly watchTier: Mount['watchTier'] }): string {
  if (mount.kind === 'file') return 'One file, watched through its folder.';
  if (mount.entryCount === undefined) return 'Counting entries…';
  const count = `${mount.entryCount.toLocaleString('en-US')} ${mount.entryCount === 1 ? 'entry' : 'entries'}`;
  return mount.watchTier === 'live' ? `${count}, updates within a moment` : `${count}, updates every few seconds`;
}
