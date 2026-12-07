import { basename, join } from 'node:path';
import type { CopyFs, FsStat } from './fsPort';
import { isInside, LOGIN_FILE_NAMES } from './links';
import { COPY_MAX_BYTES, COPY_MAX_FILES, type CopyItemId, type SkippedEntry } from './types';

export interface WalkedFile {
  /** Relative to the Claude folder, with `/` between the parts. */
  readonly rel: string;
  /** Where the content is read from: a link is read at the real path it ends at. */
  readonly abs: string;
  readonly size: number;
  readonly mode: number;
}

/** A symbolic link of an item whose real path lies outside the item. */
export interface FoundOutsideLink {
  /** `<item>/<path of the link inside the item>`, or the item's own name when the item is the link. */
  readonly id: string;
  readonly item: CopyItemId;
  /** The link's path inside the item; the item's name when the item is the link. */
  readonly name: string;
  /** The real path the link ends at. */
  readonly real: string;
  readonly kind: 'file' | 'directory';
  readonly refused: boolean;
}

export interface Walked {
  readonly files: WalkedFile[];
  readonly skipped: SkippedEntry[];
  readonly outsideLinks: FoundOutsideLink[];
  readonly bytes: number;
  /** The walk stopped at a limit, so `files` is not complete. */
  readonly overLimit: boolean;
}

export interface LinkRules {
  /** The ids of the outside links the user ticked. */
  readonly ticked: ReadonlySet<string>;
  /** A link may not lead to this real path: it lies inside a sensitive path or holds one. */
  readonly refusesTarget: (real: string) => boolean;
  /** A real file or directory that the walk reaches lies inside a sensitive path. */
  readonly isSensitive: (real: string) => boolean;
  /** Paths are compared without the case of letters, as on a volume that folds case. */
  readonly foldCase?: boolean;
}

/**
 * The regular files below one allow-listed name of a Claude folder. A symbolic link is followed without a tick when its
 * real path lies inside the item (`<source>/<name>`) and ends at a regular file or a directory. Every other link is an
 * outside link: it is listed in `outsideLinks` and followed only when its id is ticked and its target is not refused.
 * Inside a ticked link, a link is followed when it stays inside the folder the ticked link leads to; any other is skipped.
 * Every link the walk does not follow, a missing target, a link back into a folder being walked, a device, a socket, a
 * pipe, a path inside a sensitive folder and a file named `.credentials.json` or `.claude.json` (by its own name or the
 * name of the file a link leads to; with `foldCase`, in any letter case) are skipped and named. The walk stops once the
 * files or bytes pass the limits.
 */
export function walkItem(fs: CopyFs, root: string, name: CopyItemId, rules: LinkRules): Walked {
  const files: WalkedFile[] = [];
  const skipped: SkippedEntry[] = [];
  const outsideLinks: FoundOutsideLink[] = [];
  const fold = rules.foldCase ?? false;
  /** A file named like the login or the account file of a Claude folder, at any depth; the letter case counts as the volume's does. */
  const isLoginFile = (path: string): boolean => LOGIN_FILE_NAMES.includes(fold ? basename(path).toLowerCase() : basename(path));
  let bytes = 0;
  let overLimit = false;

  const add = (rel: string, abs: string, size: number, mode: number): void => {
    files.push({ rel, abs, size, mode });
    bytes += size;
    if (files.length > COPY_MAX_FILES || bytes > COPY_MAX_BYTES) overLimit = true;
  };

  /** Where links are followed without a tick, and whether a link that leaves it is listed for a tick. */
  interface Scope {
    readonly folder: string;
    readonly listed: boolean;
  }

  /** The scope below a link that is followed, or undefined when the link is not followed. */
  const followLink = (rel: string, real: string, kind: 'file' | 'directory', scope: Scope): Scope | undefined => {
    if (isInside(real, scope.folder, fold)) return scope;
    const refused = rules.refusesTarget(real);
    if (scope.listed) {
      const inside = rel === name ? '' : rel.slice(name.length + 1);
      const id = inside === '' ? name : `${name}/${inside}`;
      outsideLinks.push({ id, item: name, name: inside === '' ? name : inside, real, kind, refused });
      if (!refused && rules.ticked.has(id)) return { folder: real, listed: false };
    }
    skipped.push({ path: rel, reason: refused ? 'sensitive' : 'outside-link' });
    return undefined;
  };

  const visit = (abs: string, rel: string, ancestors: ReadonlySet<string>, scope: Scope): void => {
    const direct = fs.lstat(abs);
    if (direct === undefined) return;
    let readAt = abs;
    let resolved: FsStat | undefined = direct;
    let real: string | undefined;
    let below = scope;
    if (direct.kind === 'symlink') {
      real = fs.realpath(abs);
      resolved = real === undefined ? undefined : fs.stat(real);
      if (real === undefined || resolved === undefined) {
        skipped.push({ path: rel, reason: 'missing-target' });
        return;
      }
      if (resolved.kind !== 'file' && resolved.kind !== 'directory') {
        skipped.push({ path: rel, reason: 'not-a-regular-file' });
        return;
      }
      const followed = followLink(rel, real, resolved.kind, scope);
      if (followed === undefined) return;
      below = followed;
      readAt = real;
    }
    if (resolved.kind === 'file') {
      if (rules.isSensitive(real ?? abs) || isLoginFile(rel) || isLoginFile(readAt)) skipped.push({ path: rel, reason: 'sensitive' });
      else add(rel, readAt, resolved.size, resolved.mode);
    } else if (resolved.kind === 'directory') {
      const here = real ?? fs.realpath(abs);
      if (here === undefined) skipped.push({ path: rel, reason: 'missing-target' });
      else if (rules.isSensitive(here)) skipped.push({ path: rel, reason: 'sensitive' });
      else if (ancestors.has(here)) skipped.push({ path: rel, reason: 'link-loop' });
      else walkDirectory(readAt, rel, new Set([...ancestors, here]), below);
    } else {
      skipped.push({ path: rel, reason: 'not-a-regular-file' });
    }
  };

  const walkDirectory = (abs: string, rel: string, ancestors: ReadonlySet<string>, scope: Scope): void => {
    for (const entry of fs.readdir(abs).sort()) {
      if (overLimit) return;
      visit(join(abs, entry), `${rel}/${entry}`, ancestors, scope);
    }
  };

  visit(join(root, name), name, new Set(), { folder: join(root, name), listed: true });
  return { files, skipped, outsideLinks, bytes, overLimit };
}
