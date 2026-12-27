import { touchesDirectory } from './appState';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isWithin, judgeDirectories, type LinkGround } from './agentLinks';
import { contains, isWithinAny, realForms } from './hostLaunch';
import { followPath, folded, formsOf, GUARDED, isLink, launchDirectories, wayOf, type GuardedDirectory, type LaunchDirectory, type ResolvedPath } from './launchDirectories';
import { shieldOf, type Shield } from './protectedPlaces';
import { IsolationError } from './types';

/**
 * The directories a sandboxed agent of a profile may write. One source for two readers: `buildSrtSettings` writes
 * the real paths of `sessionDirectories` into the settings of `srt`, and the host-side lookup of programs
 * (`hostTools.ts`) never uses a directory of `agentWritableDirectories`, so a program the agent planted in a place it
 * can write does not run outside the sandbox. The second list is built from the first, so they cannot drift apart.
 */

/** The temp directory the CLI's Bash tool writes (I1: the tool fails with EPERM when it is not writable). */
export function claudeTempDir(uid: number, platform: NodeJS.Platform): string {
  return platform === 'darwin' ? `/private/tmp/claude-${uid}` : `/tmp/claude-${uid}`;
}

/**
 * What `srt` makes writable whatever the settings say: `SANDBOX_OWN_WRITE_PATHS` (`/tmp/claude`, `/private/tmp/claude`)
 * and `HOME_CONVENIENCE_WRITE_DIRS` (`.npm/_logs`, `.claude/debug` below the home directory) in
 * `dist/sandbox/sandbox-utils.js` of `@anthropic-ai/sandbox-runtime` 0.0.83, read by `getDefaultWritePaths`. The
 * stdio devices that list also holds are files and hold no program.
 */
export function srtDefaultWritePaths(home: string): string[] {
  return ['/tmp/claude', '/private/tmp/claude', join(home, '.npm', '_logs'), join(home, '.claude', 'debug')];
}

/** The Claude configuration of the CLI default login: the directory and the file beside it. */
export function defaultClaudePaths(home: string): string[] {
  return [join(home, '.claude'), join(home, '.claude.json')];
}

/** A character that `srt` reads as part of a pattern. */
export const WILDCARD = /[*?[\]]/;

/** The directory that an entry of the isolation options stands for: `srt` reads a trailing `/**` as the directory itself. */
export const directoryOf = (entry: string): string => entry.replace(/\/\*\*$/, '') || '/';

/** The first entry of `extraWritePaths` that is a pattern; undefined when each one names a directory. */
export const patternEntry = (extraWritePaths: readonly string[] = []): string | undefined => extraWritePaths.find((entry) => WILDCARD.test(directoryOf(entry)));

/**
 * Why a pattern in `extraWritePaths` is refused: `srt` lets an agent write every place it matches, while the lookup of
 * host-side programs compares directories, so a program that an agent planted in such a place would run on the host.
 */
export const PATTERN_ENTRY = `${GUARDED.extra} is a pattern with a wildcard, and the app starts no agent that may write wherever a pattern matches`;

export interface WriteAllowanceInput {
  /** The workspace and the working directory of the session. */
  readonly writeDirs: readonly string[];
  /** The hook inbox of the launch. */
  readonly inbox?: string | undefined;
  /** The profile's Claude configuration directory, or undefined for the CLI default (`~/.claude` and `~/.claude.json`). */
  readonly claudeConfigDir: string | undefined;
  readonly extraWritePaths?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly uid?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/** What a session writes under every provider: its workspace, its working directory and its hook inbox. */
export function workAndInbox({ writeDirs, inbox }: Pick<WriteAllowanceInput, 'writeDirs' | 'inbox'>): GuardedDirectory[] {
  return [...writeDirs.map((path) => ({ path, what: GUARDED.work })), ...(inbox === undefined ? [] : [{ path: inbox, what: GUARDED.inbox }])];
}

/** The temporary directory that the CLI of a session writes. */
const tempDirOf = ({ uid, platform }: Pick<WriteAllowanceInput, 'uid' | 'platform'>): string => claudeTempDir(uid ?? process.getuid?.() ?? 0, platform ?? process.platform);

/** The write allowances of an agent session in the settings of `srt`, each with the words that name it in a refusal. */
export function sessionWriteAllowances(input: WriteAllowanceInput): GuardedDirectory[] {
  const home = input.home ?? homedir();
  const claude = input.claudeConfigDir === undefined ? defaultClaudePaths(home) : [input.claudeConfigDir];
  return [
    ...workAndInbox(input),
    ...claude.map((path) => ({ path, what: GUARDED.claude })),
    { path: tempDirOf(input), what: GUARDED.temp },
    ...(input.extraWritePaths ?? []).map((entry) => ({ path: directoryOf(entry), what: GUARDED.extra })),
  ];
}

/** The write allowances of a session of `srt`, each followed to its end: `buildSrtSettings` puts exactly their real paths into `allowWrite`. Throws for a session that could write wherever a pattern matches. */
export function sessionDirectories(input: WriteAllowanceInput): LaunchDirectory[] {
  const pattern = patternEntry(input.extraWritePaths);
  if (pattern !== undefined) throw new IsolationError('failed', `${PATTERN_ENTRY}, so the launch was refused`, pattern);
  return launchDirectories(sessionWriteAllowances(input));
}

export interface AgentWritableInput extends WriteAllowanceInput {
  /**
   * Directories below which agents get their workspaces (the task base: worktrees, swarm workspaces, review
   * checkouts). Another agent of the profile may write any workspace below them, not only the one of this launch.
   */
  readonly agentRoots?: readonly string[] | undefined;
}

/**
 * Everything any sandboxed agent of the profile may write: the session allowances, the defaults of `srt` and the
 * roots of the agents' workspaces. A check adds its own `writeDirs` (checkout, temporary directory, clones). The
 * Claude configuration of the default login is always in it, also for a profile with a directory of its own: the
 * agents of the default profile write it from another profile process, and `~/.claude/local` is where older
 * installs of the CLI put their program.
 */
export function agentWritableDirectories(input: AgentWritableInput): string[] {
  const home = input.home ?? homedir();
  return [...new Set([...sessionWriteAllowances(input).map(({ path }) => path), ...srtDefaultWritePaths(home), ...defaultClaudePaths(home), ...(input.agentRoots ?? [])])];
}

/**
 * Where the set of a profile comes from: what the profile and its options say. The launch directories come from
 * `AgentWritableRegistry.add`.
 */
export type AgentWritableSource = Omit<AgentWritableInput, 'writeDirs' | 'inbox'>;

/** A stored path excluded from program lookup that grants no permission to follow links. Absolute paths cannot start with this prefix. */
export const LOOKUP_ONLY = 'lookup:';
const storedDirectory = (path: string): string => path.startsWith(LOOKUP_ONLY) ? path.slice(LOOKUP_ONLY.length) : directoryOf(path);

/** The adder of an add without a session: the entries of the profile and the launch of a tool or a check. It counts as no session of the assistant. */
export const PROFILE_ADDER = 'profile';

/** A directory and who added it: a session id or `PROFILE_ADDER`. */
export interface AdderRow { readonly path: string; readonly adder: string }

/** A directory that is added, followed to its end, with who adds it. */
interface AddedDirectory extends ResolvedPath { readonly adder: string }

const adderKey = ({ path, adder }: AdderRow): string => JSON.stringify([path, adder]);

/** The answer of `writableByOthers`: the directories that refuse, and the command that forgets them when all of them are stored rows. */
export interface WritableByOthers { readonly paths: readonly string[]; readonly command?: string }

/** Where a registry keeps its paths, their adders and the lookup exclusions across restarts (`AgentWritableStore`). */
export interface AgentWritableMemory {
  load(): string[];
  record(paths: readonly string[], adders?: readonly AdderRow[]): void;
  adders?(): readonly AdderRow[];
  /** The text of the command that deletes `paths` from the memory, for a user who checked them; undefined when there is none. */
  forgetCommand?(paths: readonly string[]): string | undefined;
  /** The text of the command that makes a memory that stays unreadable anew at the next start; undefined when there is none. */
  resetCommand?(): string | undefined;
}

/** How long a registry waits after a failed read or write of its memory before it tries again. */
export const MEMORY_RETRY_MS = 30_000;

/** The reason of a launch whose directories could not be written to the memory (`AgentWritableRegistry.addForLaunch`); the error of the database is the detail. */
export const UNRECORDED_LAUNCH = 'the directories of this launch could not be written to the profile database, so it was not started; free disk space or end the program that holds the database, then start it again';

/** What a lookup of a program and a launch say when the memory could not be read. */
export const UNREADABLE_CAUSE = 'the directories that agents may write could not be read from the profile database';

/** The end of that reason for a launch: the status in the isolation settings holds the way out. */
export const UNREADABLE_HINT = 'if the database stays unreadable, the isolation settings say what to do';

/** The reason of a launch that the memory stopped because it could not be read: no row can be written to a table that is not read, and writing again does not help. */
export const UNREADABLE_LAUNCH = `${UNREADABLE_CAUSE}, so this launch was not started; ${UNREADABLE_HINT}`;

/** The text of a failure for the detail of an error. */
const errorText = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/** The cause in the reason of a directory that a link took somewhere else, after the words that name the directory. */
export const MOVED = 'goes through a link that an agent could have made, and the link leads to a place that agents may not write';

/** What a refusal says of a directory that a link took somewhere else. */
export interface MovedDirectory {
  readonly wayOut: string;
  /** The path, the link and where it leads. */
  readonly detail: string;
}

/** The paths that no other one of them stands for, in their order. A directory stands for what it contains, apart from what is protected below it. */
function outermost(paths: readonly string[], shield: Shield): string[] {
  const unique = [...new Set(paths)];
  return unique.filter((path) => !unique.some((other) => other !== path && contains(other, path) && !shield(other, path)));
}

/** A directory that stands for itself: no link on its way is followed. */
const unfollowed = (path: string, place: string): ResolvedPath => ({ path, links: [], place, real: [place] });

/**
 * The one set of directories that the sandboxed agents of a profile process may write. The host tools
 * (`hostTools.ts`) read it at each lookup. The srt and container providers, and the local provider while the profile's
 * Bash sandbox is on, add what a launch makes writable (the workspace, the working directory and the hook inbox, the
 * Claude directory a container mounts) when the launch goes ahead, and the session module adds the directory of the
 * hook inboxes. Each lookup also takes in what the profile
 * says at that moment (`extraWritePaths`, the Claude directory, the task base), read once per turn of the event loop. A
 * directory is never removed: what an agent planted there stays after its session ends, after the option that allowed
 * it is removed and after a restart. With `memory` every directory is kept in the profile database and loaded again at
 * start.
 *
 * The set in memory stays small: a directory whose real path lies within a directory of the set (a workspace below
 * the task base, an inbox below the directory of the inboxes) adds nothing, and a new directory that contains rows of
 * the set takes their place in memory (their rows stay in the database). A row in a protected place (`protectedPlaces.ts`)
 * keeps its place beside the directory that contains it. A directory is kept as it is spelled and, when it differs, as its
 * real path at that moment, so a link that is changed later does not take it out of the set. A row of the memory that ends
 * in `/**`, as an entry of `extraWritePaths` may, counts as its directory.
 * A failed write of the memory keeps a directory that `add` gave in memory and writes it again at a later lookup; for
 * the directories of a launch, `addForLaunch` refuses the launch instead.
 *
 * The set also tells the links of the user from those of an agent (`agentLinks.ts`). An agent can replace what it may
 * write with a link, so a link at or below a directory of the set must lead to what an agent writes anyway; one that
 * leads elsewhere, or into a protected place, is *moved*: no launch goes through it and its end does not join the set. A
 * link outside the set is the choice of the user, and its path and its end join the set, so a later launch goes through it
 * as well.
 *
 * Beside the set the registry keeps who added each directory (`AdderRow`), also for a directory that the set holds already
 * and that gets no row of its own. A moved directory gets no adder, apart from that of a stored session, whose agent worked
 * at its end. `writableByOthers` tells the directory of the assistant from one that another session may write by them.
 */
export class AgentWritableRegistry {
  /** The directories in memory: none lies within another, apart from one in a protected place. */
  private rows: string[] = [];
  private readonly excluded = new Set<string>();
  /** The directories of stored sessions that were added while the memory could not be read, by path and adder. */
  private readonly storedPending = new Map<string, AddedDirectory>();
  /** Directories of `rows` that the memory does not hold yet. */
  private readonly unwritten = new Set<string>();
  /** What was added while the memory could not be read, by its path and adder: its links are judged once the rows of the memory are known. */
  private readonly unjudged = new Map<string, AddedDirectory>();
  /** The adders that the memory holds, or all of them without a memory. */
  private readonly adders = new Map<string, AdderRow>();
  /** Adders that the memory does not hold yet. */
  private unwrittenAdders = new Map<string, AdderRow>();
  private loaded = false;
  /** What the profile says, for the turn of the event loop in which it was read. */
  private profile: AgentWritableSource | undefined;
  private retryAt = 0;
  /** What the last failed read or write of the memory said. */
  private failure: unknown;
  private readonly reported = new Set<string>();

  constructor(
    private readonly source: () => AgentWritableSource = () => ({ claudeConfigDir: undefined }),
    private readonly memory?: AgentWritableMemory,
    private readonly now: () => number = Date.now,
    private readonly isAssistantSession: (id: string) => boolean = () => false,
  ) {
    this.sync();
  }

  /** Adds directories; a relative one is made absolute, an undefined one and an empty one are ignored. A new one is recorded in the memory. */
  add(directories: Iterable<string | undefined>, adder: string = PROFILE_ADDER): void {
    this.readSource();
    this.insertPaths([...directories].map((path) => ({ path, adder })));
  }

  /** Adds the directories of sessions that ran before the registry recorded launches, each with its session, judged against each other. An agent worked at the end of a suspect link too, so that place keeps its adder and stays excluded from the lookup of programs, and it grants no permission to follow links. */
  addStored(sessions: Iterable<AdderRow>): void {
    this.readSource();
    const stored = [...sessions];
    const followed = stored.flatMap(({ path, adder }): AddedDirectory[] => {
      const directory = followPath(path);
      return directory === undefined ? [] : [{ ...directory, adder }];
    });
    if (this.memory !== undefined && !this.loaded) for (const directory of followed) this.storedPending.set(adderKey(directory), directory);
    this.excludeSuspects(followed);
    this.insertPaths(stored);
  }

  private excludeSuspects(directories: readonly AddedDirectory[]): void {
    for (const { directory, suspect, astray } of this.judge(directories)) {
      if (suspect === undefined) continue;
      // `insertPaths` keeps the adder of every other directory.
      if (astray !== undefined) this.noteAdder(directory);
      for (const path of formsOf(directory)) {
        this.excluded.add(path);
        if (this.memory !== undefined) this.unwritten.add(LOOKUP_ONLY + path);
      }
    }
  }

  /**
   * Why no launch may write `directory`, and what the user does about it; undefined when a launch may. The end of a link
   * that an agent could have made must be a place that the agents of the set write.
   */
  moved(directory: LaunchDirectory): MovedDirectory | undefined {
    const link = this.judge([directory])[0]?.astray;
    return link === undefined ? undefined : { wayOut: this.wayOutOf(directory, link.place), detail: wayOf(directory, link.place) };
  }

  /** The first link on the way of a directory that an agent could have made, by where it lies; undefined when the set knows none. Records nothing. */
  suspectLink(directory: LaunchDirectory): string | undefined {
    return this.judge([directory])[0]?.suspect?.place;
  }

  private judge<T extends ResolvedPath & { readonly what?: string }>(directories: readonly T[]) {
    return judgeDirectories(directories, (): LinkGround => {
      const { claudeConfigDir, home = homedir() } = this.named();
      const claude = [...defaultClaudePaths(home), ...(claudeConfigDir === undefined ? [] : [claudeConfigDir])];
      const assistantOnly = new Map<string, boolean>();
      for (const { path, adder } of this.adders.values()) assistantOnly.set(path, (assistantOnly.get(path) ?? true) && this.isAssistantSession(adder));
      return { rows: this.rows, trusted: this.rows.filter((row) => assistantOnly.get(row) !== true), trusts: (directory) => !('adder' in directory) || !this.isAssistantSession(String(directory.adder)), shield: this.shield(), agentRoots: this.agentRoots(), claude: claude.map((path) => followPath(path) ?? unfollowed(path, resolve(path))) };
    });
  }

  /** The directories below which agents get their workspaces, as they lead at this moment. */
  private agentRoots(): ResolvedPath[] {
    return (this.named().agentRoots ?? []).map((path) => followPath(path) ?? unfollowed(path, resolve(path)));
  }

  private shield(): Shield {
    return shieldOf(() => this.agentRoots());
  }

  /**
   * What the user does about a link that is refused. Below a directory of the set or of the same launch, the place that the
   * link leads to can be named itself, when the user chose the path. Otherwise the rows that hold the link are forgotten and
   * the next start sees the link for the first time, unless the profile names a directory above it, which it adds again.
   */
  private wayOutOf({ what }: LaunchDirectory, link: string): string {
    const place = folded(link);
    const above = (path: string): boolean => folded(path) !== place && contains(folded(path), place);
    const holding = this.rowsWhere((directory) => contains(folded(directory), place));
    if (holding.length === 0 || this.rows.some(above)) {
      if (what === GUARDED.work) return 'if you made the link, start the session in the directory that it leads to; if you did not, remove it';
      if (what === GUARDED.extra) return 'if you made the link, name the directory that it leads to in extraWritePaths; if you did not, remove it';
      if (holding.length === 0 || this.sourceDirectories().flatMap((path) => [resolve(path), ...realForms(resolve(path))]).some(above)) return 'remove the link';
    }
    return `remove the link, or, if you made it, ${this.forget(holding)}`;
  }

  /**
   * `add` for the directories of a launch, which goes ahead only when none of them is moved and its row is written: the
   * memory is written at once, whatever an earlier failure says, and a failure throws an `IsolationError` with the error
   * of the memory as its detail: `UNREADABLE_LAUNCH` while the memory cannot be read, whose way out is the reset command
   * of the provider status, and `UNRECORDED_LAUNCH` when a write fails. The set is then what it was before the call, so a
   * refused launch leaves no directory in memory, no row and no adder, and a later write does not add one. `adder` is the
   * session of the launch; a tool or a check has none.
   */
  addForLaunch(directories: readonly LaunchDirectory[], adder: string = PROFILE_ADDER): void {
    this.readSource();
    this.retryAt = 0;
    // The memory is read first, so that what is restored after a failed write holds its rows.
    this.sync();
    if (this.memory !== undefined && !this.loaded) throw new IsolationError('failed', UNREADABLE_LAUNCH, errorText(this.failure));
    for (const { directory, astray } of this.judge(directories)) {
      if (astray !== undefined) throw new IsolationError('failed', `${directory.what} ${MOVED}, so the launch was refused; ${this.wayOutOf(directory, astray.place)}`, wayOf(directory, astray.place));
    }
    const rows = this.rows;
    const unwritten = [...this.unwritten];
    const unwrittenAdders = new Map(this.unwrittenAdders);
    this.insert(directories.map((directory) => ({ ...directory, adder })));
    if (this.written()) return;
    this.unwrittenAdders = unwrittenAdders;
    this.rows = rows;
    this.unwritten.clear();
    for (const path of unwritten) this.unwritten.add(path);
    throw new IsolationError('failed', UNRECORDED_LAUNCH, errorText(this.failure));
  }

  /** Everything an agent may write now or could write before: what the profile says now, every added directory and everything the memory holds. */
  directories(): string[] {
    this.readSource();
    this.sync();
    return [...new Set([...this.rows, ...this.excluded])];
  }

  /** False while the memory has not been read: the set then lacks the directories of earlier runs (`HostTools` searches the fixed directories only). */
  complete(): boolean {
    this.sync();
    return this.memory === undefined || this.loaded;
  }

  /** True when the memory holds every directory that was added, with its adder (always true without a memory); false while it is not read, also before anything was added, and while a write failed and waits for a later try. */
  written(): boolean {
    return this.memory === undefined || (this.loaded && this.unwritten.size === 0 && this.unwrittenAdders.size === 0);
  }

  /** The command that drops a memory that stays unreadable so that the next start makes it again, for the status of a provider; undefined when the memory names none. */
  resetCommand(): string | undefined {
    return this.memory?.resetCommand?.();
  }

  /**
   * The text for a program that is refused because it lies in a directory that was recorded at a launch, such as the
   * home directory: the recorded directories that hold one of `paths` and the command that forgets them. Undefined when
   * no recorded directory holds them, or when the profile names one that does now (`extraWritePaths`, the task base).
   */
  recordedHolding(paths: readonly string[]): string | undefined {
    if (paths.some((path) => isWithinAny(path, this.sourceDirectories()))) return undefined;
    const holding = this.rowsWhere((directory) => paths.some((path) => isWithinAny(path, [directory])));
    if (holding.length === 0) return undefined;
    return `recorded as writable by an agent: ${[...new Set(holding.map(storedDirectory))].join(', ')}; ${this.forget(holding)}`;
  }

  /** The rows whose directory `holds`, by their text in the memory, which is the only way to delete them. */
  private rowsWhere(holds: (directory: string) => boolean): string[] {
    const stored = this.safeLoad();
    const known = new Set(stored.map(storedDirectory));
    return [...stored, ...[...this.rows, ...this.excluded].filter((row) => !known.has(row))].filter((row) => holds(storedDirectory(row))).sort();
  }

  /** How the user makes the app forget rows. */
  private forget(rows: readonly string[]): string {
    const command = this.memory?.forgetCommand?.(rows);
    return command === undefined ? 'the app forgets it when it starts with a new profile database' : `after checking that it holds nothing an agent wrote, quit the app and run: ${command}`;
  }

  /** What the profile says at this moment. */
  private named(): AgentWritableSource {
    return this.profile ?? this.source();
  }

  private sourceDirectories(): string[] {
    return agentWritableDirectories({ ...this.named(), writeDirs: [] });
  }

  /**
   * The directories that hold `path`, are it or lie below it and that anyone but a session of the assistant may write: the
   * entries of the profile at this moment, and the stored directories with another adder. A stored directory without an
   * adder counts too, and so does one that only the lookup of programs reads (`LOOKUP_ONLY`), whose text no adder names.
   * Reads the profile and the memory again, and throws while the memory cannot be read or written.
   */
  writableByOthers(path: string, isAssistantSession: (sessionId: string) => boolean): WritableByOthers {
    this.profile = undefined;
    this.readSource();
    this.retryAt = 0;
    this.sync();
    if (!this.complete() || !this.written()) throw new IsolationError('failed', UNREADABLE_CAUSE, errorText(this.failure));
    let rows: readonly string[];
    let adders: readonly AdderRow[];
    try {
      rows = [...this.rows, ...[...this.excluded].map((directory) => LOOKUP_ONLY + directory), ...(this.memory?.load() ?? [])];
      adders = [...this.adders.values(), ...(this.memory?.adders?.() ?? [])];
    } catch (error) {
      throw new IsolationError('failed', UNREADABLE_CAUSE, errorText(error));
    }
    const touches = touchesDirectory(path);
    const source = this.sourceDirectories().filter(touches);
    const foreign = new Map<string, boolean>();
    const sessions = new Map<string, boolean>();
    for (const { path, adder } of adders) {
      if (!sessions.has(adder)) sessions.set(adder, isAssistantSession(adder));
      foreign.set(path, (foreign.get(path) ?? false) || !sessions.get(adder));
    }
    const stored = [...new Set([...rows, ...foreign.keys()])].filter((row) => foreign.get(row) !== false && touches(storedDirectory(row))).sort();
    const command = source.length === 0 && stored.length > 0 ? this.memory?.forgetCommand?.(stored) : undefined;
    return { paths: [...new Set([...source, ...stored.map(storedDirectory)])].sort(), ...(command === undefined ? {} : { command }) };
  }

  /** Keeps who added a directory; a covered link keeps only its destination. */
  private noteAdder(directory: AddedDirectory, endOnly = false): void {
    for (const path of endOnly ? directory.real : formsOf(directory)) {
      const row = { path, adder: directory.adder };
      const key = adderKey(row);
      if (!this.adders.has(key)) (this.memory === undefined ? this.adders : this.unwrittenAdders).set(key, row);
    }
  }

  private readSource(): void {
    if (this.profile !== undefined) return;
    this.profile = this.source();
    queueMicrotask(() => {
      this.profile = undefined;
    });
    this.insertPaths(this.sourceDirectories().map((path) => ({ path, adder: PROFILE_ADDER })));
  }

  /** Follows each path once and inserts it. One that cannot be followed is kept as it is spelled, and so is a link in the place of the temporary directory of the CLI, which no user puts there. */
  private insertPaths(added: readonly { readonly path: string | undefined; readonly adder: string }[]): void {
    const temp = tempDirOf(this.named());
    this.insert(
      added.flatMap(({ path, adder }) => {
        if (path === undefined || path === '') return [];
        const followed = followPath(path);
        if (followed === undefined) return [{ ...unfollowed(path, resolve(path)), adder }];
        return [{ ...(isLink(followed) && path === temp ? unfollowed(path, followed.place) : followed), adder }];
      }),
    );
  }

  private insert(directories: readonly AddedDirectory[]): void {
    this.join(directories);
    this.sync();
  }

  /** Puts directories into the set in memory and keeps their adders. */
  private join(directories: readonly AddedDirectory[]): void {
    const judged = this.judge(directories);
    if (this.memory !== undefined && !this.loaded) for (const directory of directories) this.unjudged.set(adderKey(directory), directory);
    const fresh: string[] = [];
    const covered = new Set<AddedDirectory>();
    const shield = this.shield();
    const isOpen = (path: string): boolean => this.rows.some((row) => contains(row, path) && !shield(row, path));
    // Suspect destinations grant no permission to follow links. Stored-session lookup exclusions are kept separately.
    const taken = judged.filter(({ suspect }) => suspect === undefined).map(({ directory }) => directory);
    // The links come last, so that one into another directory of the same call adds nothing either.
    for (const directory of [...taken.filter((entry) => !isLink(entry)), ...taken.filter(isLink)]) {
      // A directory is judged by where it lies: one in the set adds nothing, and neither does a link into the set. A link of the user to a protected place of the set gets rows, so that a later launch knows it as the choice of the user.
      const known = [...this.rows, ...fresh];
      const toProtected = directory.links.some((link) => isWithin(this.rows, link) && !link.real.some(isOpen));
      if (isWithin(known, directory) && !toProtected) {
        covered.add(directory);
        continue;
      }
      fresh.push(...formsOf(directory));
    }
    if (this.memory === undefined || this.loaded) {
      for (const { directory, astray } of judged) {
        if (astray === undefined) this.noteAdder(directory, covered.has(directory) && directory.links.length > 0);
      }
    }
    if (fresh.length === 0) return;
    const added = outermost(fresh, shield);
    this.rows = [...this.rows.filter((row) => !added.some((path) => contains(path, row) && !shield(path, row))), ...added];
    if (this.memory !== undefined) for (const path of added) this.unwritten.add(path);
  }

  /** Loads the memory when that failed before and writes what it does not hold yet; after a failure it waits `MEMORY_RETRY_MS`. */
  private sync(): void {
    if (this.memory === undefined || this.now() < this.retryAt || (this.loaded && this.unwritten.size === 0 && this.unwrittenAdders.size === 0)) return;
    try {
      if (!this.loaded) {
        const entries = this.memory.load();
        for (const row of this.memory.adders?.() ?? []) this.adders.set(adderKey(row), row);
        for (const entry of entries) if (entry.startsWith(LOOKUP_ONLY)) this.excluded.add(storedDirectory(entry));
        const recorded = entries.filter((entry) => !entry.startsWith(LOOKUP_ONLY)).map(directoryOf);
        const stored = [...recorded, ...[...this.adders.values()].map(({ path }) => path).filter((path) => !this.excluded.has(path) && !recorded.some((row) => contains(folded(row), folded(path))))];
        this.loaded = true;
        this.rows = outermost(stored, this.shield());
        this.unwritten.clear();
        for (const path of this.excluded) if (!entries.includes(LOOKUP_ONLY + path)) this.unwritten.add(LOOKUP_ONLY + path);
        this.excludeSuspects([...this.storedPending.values()]);
        this.storedPending.clear();
        this.join([...this.unjudged.values()]);
        this.unjudged.clear();
      }
      if (this.unwritten.size > 0 || this.unwrittenAdders.size > 0) {
        const batch = [...this.unwritten];
        this.memory.record(batch, [...this.unwrittenAdders.values()]);
        for (const [key, row] of this.unwrittenAdders) this.adders.set(key, row);
        this.unwrittenAdders.clear();
        for (const path of batch) this.unwritten.delete(path);
      }
    } catch (error) {
      this.failure = error;
      this.retryAt = this.now() + MEMORY_RETRY_MS;
      this.report(this.loaded ? 'written to' : 'read from', error);
    }
  }

  private safeLoad(): string[] {
    try {
      return this.memory?.load() ?? [];
    } catch {
      return [];
    }
  }

  private report(what: string, error: unknown): void {
    if (this.reported.has(what)) return;
    this.reported.add(what);
    const meanwhile = this.loaded ? 'the app keeps them in memory' : 'until a read succeeds the app looks for programs in the system and install directories only';
    console.warn(`The directories that agents may write could not be ${what} the profile database; ${meanwhile} and tries again later: ${error instanceof Error ? error.message : String(error)}`);
  }
}
