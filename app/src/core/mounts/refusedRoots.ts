/**
 * The roots a mount may not have, and the targets a file note may not have (0044 section 4.9). Pure: the caller resolves
 * every path with `realpathSync.native` first, since every comparison here is on real paths and on whole components.
 */

export interface RefusedRootsLayout {
  /** The user's home directory. The directory itself is refused; its subdirectories are not. */
  readonly home: string;
  /**
   * Each refused with everything inside it, and any mount root that contains one: the app root (every profile's data,
   * tools and Claude directories and the registry), the logs and crash dump directories, the Claude configuration of the
   * default login and the credential locations of `checkDenyRead` (0041, 0042).
   */
  readonly protectedPaths: readonly string[];
  /** Places inside the protected paths that file notes may use: the profile's notes directory. Never a mount root. */
  readonly fileNoteDirs: readonly string[];
}

export type RefusedRootReason = 'filesystem_root' | 'home' | 'protected';

export interface RefusedRoot {
  readonly reason: RefusedRootReason;
  /** The sentence for the dialog; it names the kind of place, not the path of a credential. */
  readonly message: string;
}

/** True when `path` equals `ancestor` or lies below it. Both are real paths without a trailing slash, except `/`. */
export function isInside(path: string, ancestor: string): boolean {
  if (ancestor === '/') return path.startsWith('/');
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

const REFUSALS: Readonly<Record<RefusedRootReason, string>> = {
  filesystem_root: 'The root of the disk cannot be mounted.',
  home: 'The home directory itself cannot be mounted; mount a folder inside it.',
  protected: 'This place holds the app\'s own data or credentials and cannot be mounted.',
};

const refusal = (reason: RefusedRootReason): RefusedRoot => ({ reason, message: REFUSALS[reason] });

/** The reason a mount may not have `realPath` as its root (a file or a directory), or `undefined`. */
export function refusedMountRoot(realPath: string, layout: RefusedRootsLayout): RefusedRoot | undefined {
  if (realPath === '/') return refusal('filesystem_root');
  if (realPath === layout.home) return refusal('home');
  if (layout.protectedPaths.some((protectedPath) => isInside(realPath, protectedPath) || isInside(protectedPath, realPath))) return refusal('protected');
  return undefined;
}

/** The reason a file note may not use `realPath` as its file, or `undefined`. The notes directory of the profile is allowed. */
export function refusedFileNoteTarget(realPath: string, layout: RefusedRootsLayout): RefusedRoot | undefined {
  if (layout.fileNoteDirs.some((dir) => isInside(realPath, dir))) return undefined;
  if (layout.protectedPaths.some((protectedPath) => isInside(realPath, protectedPath))) return refusal('protected');
  return undefined;
}
