import { join } from 'node:path';
import type { CopyFs } from './fsPort';

const trimSlashes = (path: string): string => path.replace(/\/+$/, '');

/**
 * A path is inside a folder when it is the folder or lies below it. Both are real paths. With `foldCase` the comparison
 * ignores the case of letters, as a volume that folds case does.
 */
export function isInside(path: string, folder: string, foldCase = false): boolean {
  const a = foldCase ? path.toLowerCase() : path;
  const b = trimSlashes(foldCase ? folder.toLowerCase() : folder);
  return a === b || a.startsWith(`${b}/`);
}

/** One of the two paths holds the other, or they are the same. */
export const overlaps = (a: string, b: string, foldCase = false): boolean => isInside(a, b, foldCase) || isInside(b, a, foldCase);

/** The spellings of a path that exist: the path as given and its real path. A path that does not exist stays as written. */
const spellings = (fs: CopyFs, path: string): string[] => {
  const real = fs.realpath(path);
  return real === undefined || real === path ? [path] : [path, real];
};

export interface SensitiveInput {
  /** The home folders of the user: the one of the environment and the one of the account. */
  readonly homes: readonly string[];
  readonly appRoot: string | undefined;
  /** The Claude folders besides the source whose login and account file no copy may read: the one `CLAUDE_CONFIG_DIR` names and those of the other profiles. */
  readonly claudeFolders: readonly string[];
  /** The real path of the source folder. */
  readonly sourceReal: string;
  /** The file that holds the account and the servers of the source, inside it or beside it. */
  readonly accountFile: string;
  readonly foldCase: boolean;
}

export interface Sensitive {
  /** A link may not lead here: the target lies inside a sensitive path or holds one. */
  refusesTarget(real: string): boolean;
  /** A file or directory the walk reaches lies inside a sensitive path. */
  isSensitive(real: string): boolean;
}

/** The files of a Claude folder that hold its login and its account. */
export const LOGIN_FILE_NAMES: readonly string[] = ['.credentials.json', '.claude.json'];

/** The names of the source that the copy never reads: the sessions and the history of the CLI. */
const UNCOPIED_SOURCE_NAMES = ['projects', 'history.jsonl', 'sessions', 'shell-snapshots'];

const loginFiles = (folder: string): string[] => LOGIN_FILE_NAMES.map((name) => join(folder, name));

/**
 * The paths no copy may read: the secrets of the user's account (ssh, aws, gpg, the gh login, the keychains), the login
 * and the account file of `~/.claude` of each home, of the source and of the other Claude folders, the sessions and the
 * history of the source, and the app root, which holds the logins of the profiles. A source that is the folder of another
 * profile lies in the app root, so the walk does not count the app root for paths inside the source; a link into the app
 * root stays refused.
 */
export function sensitivePaths(fs: CopyFs, input: SensitiveInput): Sensitive {
  const { foldCase, sourceReal, appRoot } = input;
  const named = [
    ...input.homes.flatMap((home) => [
      join(home, '.ssh'),
      join(home, '.aws'),
      join(home, '.gnupg'),
      join(home, '.config', 'gh'),
      join(home, 'Library', 'Keychains'),
      join(home, '.claude', '.credentials.json'),
      join(home, '.claude.json'),
    ]),
    ...[sourceReal, ...input.claudeFolders].flatMap(loginFiles),
    ...UNCOPIED_SOURCE_NAMES.map((name) => join(sourceReal, name)),
    input.accountFile,
  ];
  const fixed = [...new Set(named.flatMap((path) => spellings(fs, path)))];
  const roots = appRoot === undefined ? [] : spellings(fs, appRoot);
  const sourceInRoot = roots.some((root) => isInside(sourceReal, root, foldCase));
  const exempt = (real: string): boolean => sourceInRoot && isInside(real, sourceReal, foldCase);
  return {
    refusesTarget: (real) => [...fixed, ...roots].some((path) => overlaps(real, path, foldCase)),
    isSensitive: (real) => fixed.some((path) => isInside(real, path, foldCase)) || (!exempt(real) && roots.some((root) => isInside(real, root, foldCase))),
  };
}

/** A real folder for the preview, with the home folder written as `~`. */
export function displayFolder(fs: CopyFs, home: string, path: string): string {
  for (const base of spellings(fs, home)) {
    if (path === base) return '~';
    if (path.startsWith(`${trimSlashes(base)}/`)) return `~${path.slice(trimSlashes(base).length)}`;
  }
  return path;
}
