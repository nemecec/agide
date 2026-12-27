import { lineEndingOf } from '../editor/lineEndings';
import { MountError, type MountEntry, type Refusal } from '../mounts/types';
import { FileError, type FileEntry, type FileNotice, type FileRootRef } from './types';

const GIT_DIR_MESSAGE = "the repository's own files are not edited here";

export const REFUSAL_MESSAGES: Readonly<Partial<Record<Refusal, string>>> = {
  absolute: 'the path must be relative to the root',
  escapes: 'the path leaves the root',
  leaves_mount: 'the path leads outside the root',
  missing: 'nothing is at that path',
  not_regular: 'the path is not a regular file or a directory of the right kind',
  too_large: 'the file is larger than the limit',
  changed: 'the path changed while it was read',
  hidden: 'hidden files are not shown for this root',
  hard_link: 'the file has more than one hard link',
  binary: 'the file is not text',
  read_only: 'the root is read-only',
};

/** The error of a guard refusal: a missing path is `not_found`, every other reason is `refused` with the reason for the banner. */
export function refuse(reason: Refusal | 'git_dir'): FileError {
  if (reason === 'missing') return new FileError('not_found', REFUSAL_MESSAGES.missing as string, reason);
  return new FileError('refused', reason === 'git_dir' ? GIT_DIR_MESSAGE : (REFUSAL_MESSAGES[reason] ?? 'refused'), reason);
}

/** Turns what the mount service throws into the error of the file service; anything else is not ours and goes on. */
export function fromMount(error: unknown): never {
  if (!(error instanceof MountError)) throw error;
  if (error.code === 'not_found') throw new FileError('not_found', error.message);
  if (error.code === 'invalid_input') throw new FileError('invalid_input', error.message);
  if (error.code === 'refused' && error.reason !== undefined && error.reason !== 'refused_root' && error.reason !== 'state') throw new FileError('refused', error.message, error.reason);
  throw new FileError('refused', error.message);
}

export const sameRoot = (a: FileRootRef, b: FileRootRef): boolean =>
  a.kind === 'mount' ? b.kind === 'mount' && a.mountId === b.mountId : b.kind === 'worktree' && a.swarmId === b.swarmId && a.agent === b.agent;

/** A name the repository keeps its own files under, in any letter case: the default volume ignores case. */
export const isGitName = (part: string): boolean => part.toLowerCase() === '.git';

/** True when a path, spelled lexically or as a real path below a root, has a `.git` component. */
export const hasGitComponent = (path: string): boolean => path.split('/').some(isGitName);

export const entryOf = (entry: MountEntry): FileEntry => ({
  name: entry.name,
  path: entry.path,
  type: entry.type,
  ...(entry.size === undefined ? {} : { size: entry.size }),
  ...(entry.link === undefined ? {} : { link: entry.link }),
  hidden: entry.hidden,
});

export const noticesOf = (text: string): FileNotice[] => [
  ...(lineEndingOf(text) === '\r\n' ? (['crlf'] as const) : []),
  ...(text.length > 0 && !text.endsWith('\n') ? (['no_final_newline'] as const) : []),
];
