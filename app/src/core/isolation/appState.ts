import { basename, dirname, join, resolve } from 'node:path';
import { contains, DATA_VOLUME, realForms } from './hostLaunch';
import { GUARDED, isLink, wayOf, type GuardedKind, type LaunchDirectory } from './launchDirectories';
import { IsolationError } from './types';

/**
 * The guard of the app's own state: the directory with the settings, the databases and the registry of every profile.
 * A provider that confines writes gives an agent whole directories, and each of them can lead into that state: by its
 * name (a home directory holds the app data), or by a link that an agent put in its place during an earlier launch. A
 * launch is refused when one of its directories does, whatever made it so.
 */

/**
 * Every place an absolute path may lead to: as text, where it lies on the volume, and where it lies when a `..` is
 * followed after a link. Each is also named below the mount of the data volume, so that the mount and the directories
 * above it hold what the volume holds.
 */
function places(path: string): string[] {
  const plain = resolve(path);
  const found = [plain, ...realForms(plain), ...(plain === path ? [] : realForms(path))];
  return [...new Set([...found, ...found.map((place) => join(DATA_VOLUME, place))])];
}

/** True when one of `some` is one of `held`, lies below it or holds it, compared as text. */
const touch = (some: readonly string[], held: readonly string[]): boolean => some.some((place) => held.some((form) => contains(form, place) || contains(place, form)));

/** True when `path` is `directory`, lies below it or holds it, in any spelling of either. */
export function touchesDirectory(directory: string): (path: string) => boolean;
export function touchesDirectory(path: string, directory: string): boolean;
export function touchesDirectory(path: string, directory?: string): boolean | ((candidate: string) => boolean) {
  if (directory !== undefined) return touch(places(path), places(directory));
  const held = places(path);
  return (candidate) => touch(places(candidate), held);
}

/**
 * Why no session may run in `cwd`; undefined when one may. `inside`: it lies in the app data, which holds for every
 * provider. `holds`: it lies above the app data, which matters when the provider confines writes, since the agent then
 * writes all of its working directory; without that a session in the home directory is the choice of the user.
 */
export function refusedSessionDirectory(cwd: string, appRoot: string, confined: () => boolean): 'inside' | 'holds' | undefined {
  const held = places(appRoot);
  if (places(cwd).some((place) => held.some((form) => contains(form, place)))) return 'inside';
  return touchesDirectory(cwd, appRoot) && confined() ? 'holds' : undefined;
}

/** Where a directory lies when its last component is no link: under its own name in the real directory of its parent. */
function unlinked(path: string): string[] {
  return realForms(dirname(path)).map((parent) => join(parent, basename(path)));
}

/** True when a directory is one of `own` and no link. An agent that may write a directory can put a link in its place, so the name alone is not enough. */
const isOwn = (directory: LaunchDirectory, own: readonly string[]): boolean => !isLink(directory) && own.some((made) => unlinked(resolve(made)).some((form) => directory.real.includes(form)));

/** Where the state of the app lies, for a provider that confines writes. */
export interface AppStatePaths {
  /** The root of the app data: the settings, the databases and the registry of every profile. */
  readonly root: string;
  /** The Claude directory that the app keeps for the profile below `root`, which its agents write. */
  readonly claudeDirectory?: string;
}

export interface AppStateInput {
  /** The root of the app data. */
  readonly appRoot: string;
  readonly directories: readonly LaunchDirectory[];
  /** Directories that the app makes below its root for an agent to write: the hook inbox of the launch, the Claude directory of the profile. */
  readonly own: readonly string[];
  /** The link on the way of a directory that an agent could have made (`AgentWritableRegistry.suspectLink`), which the refusal then names. */
  readonly suspectLink?: ((directory: LaunchDirectory) => string | undefined) | undefined;
}

/** The cause in the reason of a refusal, after the words that name the directory. */
export const LEADS_TO_APP_STATE = 'holds the data of the app, lies in it or is a link that leads there, and a sandboxed agent could change that data';

/** That cause for a directory that a link of an agent took there. */
export const LINKED_TO_APP_STATE = 'goes through a link that an agent could have made, and the link leads to the data of the app, which a sandboxed agent could change';

/** What the user does about each kind of directory that leads into the data of the app. */
const WAYS_OUT: Readonly<Record<GuardedKind, string>> = {
  [GUARDED.work]: 'start the session in another directory',
  [GUARDED.inbox]: 'start a new session',
  [GUARDED.claude]: 'name another directory as the Claude directory of the profile',
  [GUARDED.temp]: 'move the data of the app out of it',
  [GUARDED.extra]: 'remove the entry from extraWritePaths, or name a directory that does not hold that data',
  [GUARDED.check]: 'move the task base, where the checks work, out of the data of the app',
};

/** The Claude directory that the app keeps for a profile lies in the data of the app, so a link in its place is refused wherever it leads. */
const CLAUDE_LINK_WAY_OUT = 'remove the link, or name the directory that it leads to as the Claude directory of the profile';

/** What a refusal says of a directory that would make the state of the app writable. */
export interface AppStateRefusal {
  readonly directory: LaunchDirectory;
  /** The cause, after the words that name the directory. */
  readonly cause: string;
  readonly wayOut: string;
  /** The path, with the link that an agent could have made and its end when there is one. */
  readonly detail: string;
}

/** The refusal of the first directory that would make the state of the app writable; undefined when none does. */
export function appStateRefusal(input: AppStateInput): AppStateRefusal | undefined {
  const held = places(input.appRoot);
  const directory = input.directories.find((entry) => !isOwn(entry, input.own) && touch([resolve(entry.path), ...entry.real], held));
  if (directory === undefined) return undefined;
  const link = touch(directory.real, held) ? input.suspectLink?.(directory) : undefined;
  if (link !== undefined) return { directory, cause: LINKED_TO_APP_STATE, wayOut: 'remove the link', detail: wayOf(directory, link) };
  const wayOut = directory.what === GUARDED.claude && isLink(directory) ? CLAUDE_LINK_WAY_OUT : WAYS_OUT[directory.what];
  return { directory, cause: LEADS_TO_APP_STATE, wayOut, detail: directory.path };
}

/** Throws for a launch that would make the state of the app writable. The reason names the kind of the directory and what to do about it; its path is the detail. */
export function refuseAppState(input: AppStateInput): void {
  const refusal = appStateRefusal(input);
  if (refusal !== undefined) throw new IsolationError('failed', `${refusal.directory.what} ${refusal.cause}, so the launch was refused; ${refusal.wayOut}`, refusal.detail);
}
