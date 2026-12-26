import { canonicalHostEntry, srtHostSupported } from '../permissions/hosts';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { CLAUDE_CONFIG_PROTECTED } from '../claudefs/userConfigNames';
import { claudeTempDir, directoryOf, WILDCARD } from './agentWritable';
import { refuseAppState, type AppStateInput, type AppStatePaths } from './appState';
import { contains, realForms } from './hostLaunch';
import { GUARDED, refuseReplaced, type LaunchDirectory } from './launchDirectories';
import { SRT_PROTECTED } from './protectedPlaces';
import type { NetworkPolicy } from './types';

export { CLAUDE_CONFIG_PROTECTED, claudeTempDir };

/** Hosts the CLI needs for the API and the sign-in flow. Explicit denials take precedence. */
export const ANTHROPIC_HOSTS: readonly string[] = ['api.anthropic.com', '*.anthropic.com', 'claude.ai', '*.claude.ai', 'platform.claude.com'];

/** Loopback: the app MCP server. srt sets NO_PROXY for it, so the allowlist entry only documents the intent. */
export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost'];

/**
 * What a session may reach when its network policy is `unrestricted`. srt always enforces an allowlist and has no
 * allow-everything entry, so the provider uses the hosts of ordinary source hosting and package registries.
 */
export const DEVELOPMENT_HOSTS: readonly string[] = [
  'github.com',
  '*.github.com',
  '*.githubusercontent.com',
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
];

/** An entry of `allowWrite` or `denyWrite`: a path or a pattern as text, or a path that names a single place although it holds a character that `srt` reads as a wildcard. */
export type SrtWriteEntry = string | { readonly path: string; readonly literal: true };

/** The configuration srt reads with `-s`. Only the keys the provider sets. */
export interface SrtSettings {
  readonly allowPty: true;
  readonly network: {
    readonly allowedDomains: readonly string[];
    readonly deniedDomains: readonly string[];
    readonly allowLocalBinding: boolean;
  };
  readonly filesystem: {
    readonly denyRead: readonly string[];
    readonly allowRead: readonly string[];
    readonly denyWrite: readonly SrtWriteEntry[];
    readonly allowWrite: readonly SrtWriteEntry[];
  };
}

export interface SrtSettingsInput {
  /** Where the state of the app lies: an allowance that leads there is refused, apart from the hook inbox and the Claude directory that the app keeps for the profile. */
  readonly appState: AppStatePaths;
  /** What the session may write (`sessionDirectories`). */
  readonly directories: readonly LaunchDirectory[];
  /** The one of them in which `srt` starts: `srt` itself protects what lies in and below it (`SRT_PROTECTED`). */
  readonly cwd?: string;
  /** The link on the way of a directory that an agent could have made, for the refusal of one that leads into the state of the app. */
  readonly suspectLink?: AppStateInput['suspectLink'];
  /** The profile's Claude configuration directory, or undefined for the CLI default (`~/.claude` and `~/.claude.json`). */
  readonly claudeConfigDir: string | undefined;
  readonly extraDenyRead?: readonly string[];
  /** The profile database: the session may not read it or its journal files. */
  readonly profileDatabase?: string;
  /** The `profiles` directory of the app root: the session may not read the database of any profile below it (`<id>/data/<name of profileDatabase>`). */
  readonly profilesDirectory?: string;
  /**
   * The directory of this session's own profile (`<profiles directory>/<id>`). Given together with `profilesDirectory`,
   * the session may read no other profile's directory (credentials, settings, Claude directory, tools), only this one.
   */
  readonly profileDirectory?: string;
  /** The lock directory that the profiles of the machine share (`<app root>/coord/`): the session may read none of its files, those of its own profile included. */
  readonly machineLockDirectory?: string;
  /** The own session files below the shared sessions directory. */
  readonly sessionDirectory?: string;
  readonly network: NetworkPolicy;
  readonly home?: string;
}

/** A path and its resolved form, for a denial: Seatbelt matches resolved paths, and a directory under `/tmp` or `/var` is behind a link. */
function withResolved(path: string): string[] {
  try {
    const resolved = realpathSync(path);
    return resolved === path ? [path] : [path, resolved];
  } catch {
    return [path];
  }
}

const DATABASE_SUFFIXES = ['', '-wal', '-shm', '-journal'];

/** The files of an SQLite database in WAL mode and its rollback journal, in both spellings of their directory. */
function databaseFiles(database: string | undefined): string[] {
  if (database === undefined) return [];
  const name = basename(database);
  return [...new Set(withResolved(dirname(database)).flatMap((directory) => DATABASE_SUFFIXES.map((suffix) => join(directory, `${name}${suffix}`))))];
}

/** Both spellings of a machine-wide directory, also when the directory is created after launch. */
function sharedDirectory(directory: string | undefined): string[] {
  if (directory === undefined) return [];
  return [...new Set([directory, ...withResolved(dirname(directory)).map((parent) => join(parent, basename(directory)))])];
}

/** Every spelling of an absolute path that a denial or an allowance to read may be matched by: as given, resolved, and the native form of the volume. */
export function spellings(path: string): string[] {
  return [...new Set([resolve(path), ...withResolved(path), ...realForms(path)])];
}

/**
 * The read denials of the user, as given and in every spelling of the place that each leads to: Seatbelt compares resolved
 * paths, so the denial of a link alone leaves its end readable. A pattern is resolved up to its deepest existing directory.
 * An entry that names an existing place, also with a trailing `/**`, counts as that place and as a pattern when the
 * place, or the one it leads to, has a wildcard character in its name.
 */
const userDenials = (entries: readonly string[] = []): string[] => [...new Set(entries.flatMap((entry) => {
  const place = directoryOf(entry);
  const literal = !WILDCARD.test(entry) || (spellings(place).some((path) => WILDCARD.test(path)) && existsSync(place));
  return [entry, ...(WILDCARD.test(entry) ? spellings(entry) : []), ...(literal ? spellings(place).map(asPattern) : [])];
}))];

/**
 * The most runs of `*` in a pattern that is matched. A regular expression with many of them takes time that grows
 * with the power of their number on a path that does not match (four runs take seconds on a path of a few hundred
 * characters), so a pattern with more counts as covering without being matched.
 */
const MAX_STAR_RUNS = 3;

/**
 * The regular expression for the paths that a read denial of the user covers, read the way `srt` reads it: a pattern
 * with a `*`, `?`, `[` or `]` covers what it matches and everything below it. A run of `*` (and the `/` after two or
 * more, which `srt` reads as a star, a `**` and any number of directories) may stand for any run of characters, a
 * `?` or a set for one, and the text of a set is matched as well, so a doubt about what a pattern covers counts it as
 * covering.
 */
function denialPattern(pattern: string): RegExp {
  return new RegExp(`^${patternSource(pattern)}(?:/.*)?$`);
}

/** The source of the regular expression for a pattern, without anchors. */
function patternSource(pattern: string): string {
  let source = '';
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern.charAt(at);
    const close = char === '[' ? pattern.indexOf(']', at + 1) : -1;
    if (char === '*') {
      let run = 1;
      while (pattern.charAt(at + 1) === '*') {
        at++;
        run++;
      }
      if (run > 1 && pattern.charAt(at + 1) === '/') at++;
      source += '.*';
    } else if (close !== -1) {
      // A set stands for one character. A span that spells no set (a reversed range) is its brackets as text around the pattern of its inside: `srt` reads a `*` or `?` there as a wildcard too.
      source += `(?:.|\\[${patternSource(pattern.slice(at + 1, close))}\\])`;
      at = close;
    } else if (WILDCARD.test(char)) source += '.';
    else source += escapeRegex(char);
  }
  return source;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether a read denial of the user, a path or a pattern, covers one of the spellings of the directory: it is the directory, lies above it, or matches either. */
export function denies(entry: string, directory: readonly string[]): boolean {
  const named = directoryOf(entry);
  if (!WILDCARD.test(named)) return directory.some((form) => contains(named, form));
  if ((named.match(/\*+/g) ?? []).length > MAX_STAR_RUNS) return true;
  const pattern = denialPattern(named);
  return directory.some((form) => pattern.test(form));
}

/**
 * The profiles directory that the session may not read, in both spellings, and the one directory below it that it may:
 * its own profile's. Both are empty unless both directories are given. `srt` applies `allowRead` after `denyRead`, so an
 * allowed directory is readable again where a denial of the user (`extraDenyRead`, a path or a pattern) covers it; the
 * own directory is then left out and the denial holds. A denial below it stays in force with the allowance.
 */
function otherProfiles(profilesDirectory: string | undefined, profileDirectory: string | undefined, extraDenyRead: readonly string[]): { readonly deny: string[]; readonly allow: string[] } {
  if (profilesDirectory === undefined || profileDirectory === undefined) return { deny: [], allow: [] };
  const own = spellings(profileDirectory);
  const covered = userDenials(extraDenyRead).some((entry) => denies(entry, own));
  return { deny: spellings(profilesDirectory), allow: covered ? [] : spellings(profileDirectory) };
}

/**
 * The same files of every profile, as patterns that `srt` reads as globs: a `*` in place of the profile id stands for
 * one name, in both spellings of the profiles directory, so a profile made after the launch is covered as well.
 */
function profileDatabaseFiles(profilesDirectory: string | undefined, database: string | undefined): string[] {
  if (profilesDirectory === undefined || database === undefined) return [];
  const name = basename(database);
  return [...new Set(withResolved(profilesDirectory).flatMap((directory) => DATABASE_SUFFIXES.map((suffix) => join(directory, '*', 'data', `${name}${suffix}`))))];
}

export function srtAllowedDomains(network: NetworkPolicy): string[] {
  const entries = network.mode === 'unrestricted' ? [...DEVELOPMENT_HOSTS] : network.allow.map((entry) => (entry.port === undefined ? entry.host : `${entry.host}:${entry.port}`));
  return [...new Set([...ANTHROPIC_HOSTS, ...LOOPBACK_HOSTS, ...entries.map(canonicalHostEntry)])];
}

/** The entry for one path. The app passes a path and never means a pattern by it, so one with a wildcard character in its name (`~/src/[WIP] x`) is marked as literal. */
const pathEntry = (path: string): SrtWriteEntry => (WILDCARD.test(path) ? { path, literal: true } : path);

/** A path inside a pattern: `srt` has no escape, so each wildcard character becomes a set that holds it alone. */
const asPattern = (path: string): string => path.replace(/[*?[]/g, '[$&]');

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The entries of `denyWrite` that protect in and below `directory` what `srt` protects in and below its working directory
 * (`SRT_PROTECTED`). On macOS patterns deny direct writes at any depth in repositories and behind suspect links;
 * a nested repository can be replaced as a whole. Existing paths protect the directory that holds them. On Linux `srt` leaves the patterns out, and an
 * entry for a path that does not exist would make a file of that name there, so only existing paths are named; its search
 * for the nested ones covers the working directory only. A directory that does not exist has nothing to protect, and a
 * pattern below it would keep the agent from making it.
 */
function protectedEntries(directory: string, suspect: boolean): SrtWriteEntry[] {
  if (!isDirectory(directory)) return [];
  // An entry of extraWritePaths may name the git directory of a repository, for the commits of its worktrees.
  const git = basename(directory) === '.git' ? directory : join(directory, '.git');
  const existing = SRT_PROTECTED.map((place) => join(directory, place)).filter((path) => existsSync(path));
  // The hooks count as soon as there is a repository. A `.git` that is a file names the git directory of a worktree.
  const repository = isDirectory(git) ? [join(git, 'hooks'), join(git, 'config')] : existsSync(git) ? [git] : [];
  return [...(suspect || repository.length > 0 ? SRT_PROTECTED.map((place) => join(asPattern(directory), '**', place)) : []), ...new Set([...existing, ...repository].map(pathEntry))];
}

/**
 * The entries of `allowWrite` for the directories of a launch: where each one leads, and never the path of a link.
 * Seatbelt compares resolved paths, so an allowance on the link itself opens nothing for the launch and lets its agent
 * point the link elsewhere.
 */
function writeEntries(directories: readonly LaunchDirectory[], appRoot: string, own: readonly string[], suspectLink?: AppStateInput['suspectLink']): SrtWriteEntry[] {
  // First, since its reason says what to do about a link in the place of the inbox, which leads into the app data at times.
  refuseReplaced(directories);
  refuseAppState({ appRoot, directories, own, suspectLink });
  return [...new Set(directories.flatMap(({ real }) => real))].map(pathEntry);
}

/**
 * The directories of a session that get `protectedEntries`: all in which the user may run git or an editor. That is none
 * of the hook inbox and the temporary directory of the CLI, which the app and the CLI make and where an agent makes
 * repositories of its own, and nothing in the working directory of `srt` or in the Claude directory, which have their own
 * protection. The login file of the CLI is a file; when a link makes a directory of it, that directory counts.
 */
function unprotectedDirectories(directories: readonly LaunchDirectory[], cwd: string | undefined, configDir: string): string[] {
  const covered = directories.filter(({ path }) => path === cwd || path === configDir).flatMap(({ real }) => real);
  const others = directories.filter(({ what }) => what !== GUARDED.inbox && what !== GUARDED.temp).flatMap(({ real }) => real);
  return [...new Set(others)].filter((path) => !covered.some((directory) => contains(directory, path)));
}

/** Settings of probe I1 (`notes/probes-m3-isolation.md`) with the paths and hosts of one session. Throws for a session that could write the state of the app, and for one whose hook inbox is a link. */
export function buildSrtSettings(input: SrtSettingsInput): SrtSettings {
  const { appState, directories } = input;
  const configDir = input.claudeConfigDir ?? join(input.home ?? homedir(), '.claude');
  // The session writes the directory that the configuration leads to, so its files are protected there too, also those that do not exist yet.
  const configDirs = [...new Set([configDir, ...directories.filter(({ path }) => path === configDir).flatMap(({ real }) => real)])];
  const protectedPaths = configDirs.flatMap((directory) => CLAUDE_CONFIG_PROTECTED.map((name) => join(directory, name)));
  const imports = sharedDirectory(input.profilesDirectory && join(dirname(input.profilesDirectory), 'imports'));
  const inbox = directories.filter(({ what }) => what === GUARDED.inbox).map(({ path }) => path);
  const allowWrite = writeEntries(directories, appState.root, [...inbox, ...(appState.claudeDirectory === undefined ? [] : [appState.claudeDirectory])], input.suspectLink);
  const profiles = otherProfiles(input.profilesDirectory, input.profileDirectory, input.extraDenyRead ?? []);
  const sessions = [input.sessionDirectory, ...inbox].filter((path): path is string => path !== undefined).map((own) => {
    const paths = otherProfiles(dirname(own), own, input.extraDenyRead ?? []);
    // A literal denial inside the profile allowance is reapplied after every allowance on macOS.
    // A directory pattern preserves the narrower own-session exception, including future siblings.
    return { ...paths, deny: paths.deny.map((path) => `${asPattern(path.slice(0, -1))}[${path.slice(-1)}]`) };
  });
  return {
    allowPty: true,
    network: { allowedDomains: srtAllowedDomains(input.network), deniedDomains: input.network.mode === 'allowlist' ? (input.network.deny ?? []).map(canonicalHostEntry).filter((entry) => srtHostSupported(entry, true)) : [], allowLocalBinding: true },
    filesystem: {
      denyRead: [
        ...userDenials(input.extraDenyRead),
        ...databaseFiles(input.profileDatabase),
        ...profileDatabaseFiles(input.profilesDirectory, input.profileDatabase),
        ...sharedDirectory(input.machineLockDirectory),
        ...imports,
        ...profiles.deny,
        ...sessions.flatMap(({ deny }) => deny),
      ],
      // Read after the denials above: the own profile's directory is readable again, while its database files stay denied; none while a denial of the user covers it.
      allowRead: [...profiles.allow, ...sessions.flatMap(({ allow }) => allow)],
      denyWrite: [...[...new Set([...protectedPaths.flatMap(withResolved), ...imports])].map(pathEntry), ...unprotectedDirectories(directories, input.cwd, configDir).flatMap((path) => protectedEntries(path, directories.some((directory) => directory.real.includes(path) && input.suspectLink?.(directory) !== undefined))),
        ...configDirs.flatMap((directory) => ['hooks', 'config'].map((name) => join(directory, '.git', name)).filter(existsSync).map(pathEntry))],
      allowWrite,
    },
  };
}

export interface ToolSrtSettingsInput {
  /** Where the state of the app lies: no directory of the program may lead there. */
  readonly appState: AppStatePaths;
  /** What the program may write: its checkout and a temporary directory (`checkDirectories`). */
  readonly directories: readonly LaunchDirectory[];
  /** As in `SrtSettingsInput`. */
  readonly suspectLink?: AppStateInput['suspectLink'];
  readonly network: 'none' | 'development';
  /** Loopback binding and connections. srt cannot allow binding alone: it admits connections to every loopback port with it. */
  readonly loopback: boolean;
  readonly extraDenyRead?: readonly string[];
}

/** Settings for a program without an agent (0040 section 6): writes limited to `directories`, no hosts or the development hosts, reads denied for `extraDenyRead` in both spellings of each path. Throws for a program that could write the state of the app, and for a directory that is a link. */
export function buildToolSrtSettings(input: ToolSrtSettingsInput): SrtSettings {
  const allowWrite = writeEntries(input.directories, input.appState.root, [], input.suspectLink);
  return {
    allowPty: true,
    network: { allowedDomains: input.network === 'development' ? [...DEVELOPMENT_HOSTS] : [], deniedDomains: [], allowLocalBinding: input.loopback },
    filesystem: { denyRead: userDenials(input.extraDenyRead), allowRead: [], denyWrite: [], allowWrite },
  };
}
