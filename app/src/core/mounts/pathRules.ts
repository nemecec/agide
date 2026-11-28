import { HIDDEN_NAMES, type MountPath, type Refusal } from './types';

/**
 * The lexical rules of mount paths (0044 sections 4.8 and 4.9), shared by every implementation of the guard and by the
 * service, which runs them before an agent's request for a mount whose access is off: they touch no file.
 */

/** Names that start with a dot and the fixed list are hidden while "Show hidden files" is off. */
export function isHiddenName(name: string): boolean {
  return name.startsWith('.') || HIDDEN_NAMES.includes(name);
}

/**
 * The components of a path relative to the mount root: `.` and empty components are dropped and `..` takes the one before
 * it. A path that is absolute, holds a NUL byte, or goes above the root is refused.
 */
export function mountPathSegments(path: MountPath): { readonly ok: true; readonly segments: readonly string[] } | { readonly ok: false; readonly reason: 'absolute' | 'escapes' } {
  if (path.startsWith('/')) return { ok: false, reason: 'absolute' };
  if (path.includes('\u0000')) return { ok: false, reason: 'escapes' };
  const segments: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') segments.push(part);
    else if (segments.pop() === undefined) return { ok: false, reason: 'escapes' };
  }
  return { ok: true, segments };
}

/** The refusal that needs no file system: absolute, escapes, or a hidden component while hidden files are off. */
export function lexicalRefusal(path: MountPath, showHidden: boolean): Refusal | undefined {
  const parsed = mountPathSegments(path);
  if (!parsed.ok) return parsed.reason;
  return !showHidden && parsed.segments.some(isHiddenName) ? 'hidden' : undefined;
}

export const joinMountPath = (directory: MountPath, name: string): MountPath => (directory === '' ? name : `${directory.replace(/\/+$/u, '')}/${name}`);
