import { EDITOR_LANGUAGES, type EditorLanguage } from '../../../core/editor/languages';
import type { FileEntry, FileRootRef } from '../../../core/files/types';
import { fileModelUri } from '../../editor/modelUris';

/** The directory part of a relative POSIX path; '' for a path at the root. */
export const directoryOf = (path: string): string => path.split('/').slice(0, -1).join('/');

export const baseNameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

export function rootLabel(root: FileRootRef): string {
  return root.kind === 'worktree' ? `Worktree of ${root.agent}` : 'Mounted folder';
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The language of a file as the editor takes it; a language the editor does not know is plain text. */
export function editorLanguageOf(language: string): EditorLanguage {
  return (EDITOR_LANGUAGES as readonly string[]).includes(language) ? (language as EditorLanguage) : 'plaintext';
}

/**
 * The model URI of the disk side of Compare. It is in its own namespace, `agide-file:/compare/`, which no file URI of
 * `fileModelUri` can have (those start with `mount` or `worktree`), so the disk text never shares a model with the open file.
 */
export const compareModelUri = (root: FileRootRef, path: string): string => fileModelUri(root, path).replace('agide-file:/', 'agide-file:/compare/');

export interface RefusalView {
  readonly title: string;
  readonly help: string;
}

const REFUSALS: Readonly<Record<string, RefusalView>> = {
  binary: { title: 'This file is not text', help: 'The editor opens text files only.' },
  too_large: { title: 'This file is too large to open', help: 'The editor opens files up to 5 MB.' },
  git_dir: { title: "The repository's own files are not edited here", help: 'Use git for the files under .git.' },
  hidden: { title: 'This file is hidden', help: 'Turn on "Show hidden files" to open it.' },
  not_regular: { title: 'This is not a regular file', help: 'Folders open from the list; devices and sockets do not open.' },
  leaves_mount: { title: 'This link leads outside the folder', help: 'Files outside the folder are not opened from here.' },
  escapes: { title: 'This path leaves the folder', help: 'Files outside the folder are not opened from here.' },
  hard_link: { title: 'This file has more than one hard link', help: 'It is not opened here, since a change would reach the other name too.' },
  changed: { title: 'The file changed while it was read', help: 'Open it again.' },
};

/** The words of the metadata view for a file that cannot open as text. */
export const refusalView = (reason: string | undefined, message: string | undefined): RefusalView =>
  (reason === undefined ? undefined : REFUSALS[reason]) ?? { title: 'This file cannot be opened', help: message ?? 'Nothing more is known.' };

/** The listing entry of a path in a directory listing, for the size of a file that does not open. */
export const entryOfPath = (entries: readonly FileEntry[], path: string): FileEntry | undefined => entries.find((entry) => entry.path === path);
