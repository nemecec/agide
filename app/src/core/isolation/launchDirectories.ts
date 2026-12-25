import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DATA_VOLUME, realForms } from './hostLaunch';
import { IsolationError } from './types';

/**
 * Where the directories of a launch lead. An agent can put a link in the place of a directory that it writes, so a path
 * says what the user or the app named, and only following it says what the launch opens. Each directory is followed once,
 * and every step of a launch (the guard of the app data, the registry of agent-writable directories, the settings of
 * `srt`, the mounts of a container) reads that one value: a link that changes between two steps changes nothing.
 */

/** The most links that the system follows on the way of one path (`MAXSYMLINKS`). */
const MAX_LINKS = 32;

/** A link on the way of a path. */
export interface PathLink {
  /** Where the link itself lies: its real parent directory and its name. */
  readonly place: string;
  /** Where the link leads, in the forms of `ResolvedPath.real`. What the path names behind the link is not part of it. */
  readonly real: readonly string[];
}

/** A path with the place where it leads. */
export interface ResolvedPath {
  /** The path as it was given. */
  readonly path: string;
  /** The links on the way in their order. */
  readonly links: readonly PathLink[];
  /** Where the path itself lies: the real path of its parent and its name. One of `links` lies there when the path is a link. */
  readonly place: string;
  /** Where the path leads: its real path and, for a path through the data volume, that path without the prefix. What does not exist lies where it would be made. */
  readonly real: readonly string[];
}

/** The target of the link at `path`; undefined when no link lies there. */
function linkTarget(path: string): string | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true ? readlinkSync(path) : undefined;
  } catch (error) {
    // A path below a file does not exist.
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw error;
  }
}

const namesOf = (path: string): string[] => path.split(sep).filter((name) => name !== '' && name !== '.');

/** The place that `names` lead to from the real directory `from`, as the system finds it: a `..` after a link is the parent of its target. Adds each link it follows to `links`, with its end. */
function follow(from: string, names: readonly string[], links: { readonly place: string; end: string }[]): string {
  let at = from;
  for (const name of names) {
    if (name === '..') {
      at = dirname(at);
      continue;
    }
    const place = join(at, name);
    const target = linkTarget(place);
    if (target === undefined) {
      at = place;
      continue;
    }
    if (links.length === MAX_LINKS) throw new Error('too many links');
    const link = { place, end: place };
    links.push(link);
    at = follow(isAbsolute(target) ? sep : at, namesOf(target), links);
    link.end = at;
  }
  return at;
}

/** The real forms of a place that a walk ended at. Throws when the system finds another one: a link took the place of a directory after the walk read it. */
function realOf(end: string): string[] {
  const real = realForms(end);
  if (folded(real[0] ?? '') !== folded(end)) throw new Error('a link appeared');
  return real;
}

/** Follows `path` and reads each link on its way once. Undefined when the way has no end that the app can name: a loop, a directory it may not search, or a link that took the place of a directory meanwhile. */
export function followPath(path: string): ResolvedPath | undefined {
  const names = namesOf(isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`);
  const links: { readonly place: string; end: string }[] = [];
  try {
    const parent = follow(sep, names.slice(0, -1), links);
    const end = follow(parent, names.slice(-1), links);
    const last = names.at(-1);
    return { path, links: links.map((link) => ({ place: link.place, real: realOf(link.end) })), place: last === undefined || last === '..' ? end : join(parent, last), real: realOf(end) };
  } catch {
    return undefined;
  }
}

/** True when the path itself is a link, not only a directory above it. */
export const isLink = ({ place, links }: ResolvedPath): boolean => links.some((link) => link.place === place);

/**
 * Every spelling of a directory that counts as the directory: the path as it was given, where a link itself lies, and
 * where the way ends. A launch looks its programs up outside all of them, and the registry of agent-writable directories
 * records the same ones, so a later launch is judged like the first. The text of a path with a `..` is left out: after a
 * link it names another place than the path.
 */
export function formsOf(directory: ResolvedPath): string[] {
  const { path, place, real } = directory;
  return [...new Set([...(namesOf(path).includes('..') ? [] : [resolve(path)]), ...(isLink(directory) ? [place] : []), ...real])];
}

/** The name of a file without letter case and Unicode form. Capitals come between the two lower cases because a volume that ignores the case also takes `ß` and `ss` for one name. */
const fold = (text: string): string => text.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');

const FOLDED_DATA_VOLUME = fold(DATA_VOLUME);

/** A path for a comparison that may not miss two spellings of one place: without letter case, Unicode form and the prefix of the data volume. On a volume that tells the letter case apart it takes two directories for one. */
export function folded(path: string): string {
  const text = fold(path);
  return text.startsWith(`${FOLDED_DATA_VOLUME}${sep}`) ? text.slice(FOLDED_DATA_VOLUME.length) : text;
}

/** What a refusal calls each kind of directory that a launch makes writable. */
export const GUARDED = {
  work: 'the working directory',
  inbox: 'the hook inbox',
  claude: 'the Claude directory of the profile',
  temp: 'the temporary directory of the Claude CLI',
  extra: 'an entry of extraWritePaths',
  check: 'a directory of the check',
} as const;
export type GuardedKind = (typeof GUARDED)[keyof typeof GUARDED];

/** One directory that a launch makes writable, with the words that name it in a refusal. */
export interface GuardedDirectory {
  readonly path: string;
  readonly what: GuardedKind;
}

/** A directory of a launch, followed to its end. */
export interface LaunchDirectory extends GuardedDirectory, ResolvedPath {}

/** Where the links of a directory lead, for the detail of a refusal: `link` is the one it is refused for. */
export const wayOf = ({ path, real }: ResolvedPath, link: string): string => (path === link ? `${path} is a link to ${real.at(-1)}` : `${path} goes through the link ${link} to ${real.at(-1)}`);

/** The cause and the way out for a directory whose links have no end. */
export const UNFOLLOWED = 'could not be followed to one place: its links form a loop, change or lie where the app may not read';
export const UNFOLLOWED_FIX = 'remove the link, or let the app read the directories above it';

/** The directories of a launch, each followed once. Throws for one that cannot be followed. */
export function launchDirectories(directories: readonly GuardedDirectory[]): LaunchDirectory[] {
  return directories.map(({ path, what }) => {
    const resolved = followPath(path);
    if (resolved === undefined) throw new IsolationError('failed', `${what} ${UNFOLLOWED}, so the launch was refused; ${UNFOLLOWED_FIX}`, path);
    return { ...resolved, what };
  });
}

/** The directories that a program of a check may write: its checkout and the ones beside it. */
export const checkDirectories = (paths: readonly string[]): LaunchDirectory[] => launchDirectories(paths.map((path) => ({ path, what: GUARDED.check })));

/** The directories that no user makes: who makes them, and what the user does when a link lies in the place of one. */
const MADE: ReadonlyMap<GuardedKind, { readonly by: string; readonly wayOut: string }> = new Map([
  [GUARDED.inbox, { by: 'the app', wayOut: 'start a new session' }],
  [GUARDED.temp, { by: 'the CLI', wayOut: 'remove the link, and the CLI makes the directory again' }],
  [GUARDED.check, { by: 'the app', wayOut: 'run the check again, and when it is refused again, take out of its setup command what makes the link' }],
]);

/**
 * Throws for a hook inbox, a temporary directory of the CLI or a directory of a check that is a link: the app and the CLI
 * make them as directories, so an agent or a program of the check put the link there, wherever it leads. It needs no
 * registry, which a check runs without.
 */
export function refuseReplaced(directories: readonly LaunchDirectory[]): void {
  for (const directory of directories) {
    const made = MADE.get(directory.what);
    if (made !== undefined && isLink(directory)) throw new IsolationError('failed', `${directory.what} is a link, and ${made.by} makes it as a directory, so the launch was refused; ${made.wayOut}`, wayOf(directory, directory.place));
  }
}
