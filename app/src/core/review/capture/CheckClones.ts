import { WILDCARD } from '../../isolation/agentWritable';
import { folded } from '../../isolation/launchDirectories';
import { spellings } from '../../isolation/srtSettings';
import { contains, realForms } from '../../isolation/hostLaunch';
import { openDirectory } from '../../claudefs/directories';
import { HOME_CREDENTIAL_PATHS } from './checkDenyRead';
import { closeSync, fstatSync, lstatSync, readlinkSync, statfsSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { systemExecFile, systemTool } from '../../isolation/hostTools';
import { CACHE_TOOLS, EXCLUDED_DIRECTORIES, EXCLUDED_FILES, needsLoopback, selectTools, type CachePart, type CacheTool, type HostPaths, type ProjectFacts } from './cacheTools';

/**
 * Per-run clones of the cache subtrees a check needs (0040 section 6). Each run, the checkpoint run and the base run
 * alike, gets its own directory with APFS clones (`clonefile`, through `cp -c`) of those subtrees; the tool is
 * pointed at it, and the directory is removed when the run ends. Nothing a run writes reaches the real caches, another
 * run or a later capture. A clone that cannot be made is an error; there is no copy and no shared cache instead.
 */

export interface CloneLimits {
  /** Regular files in one subtree; a larger subtree is not cloned. */
  readonly maxFiles: number;
  /** Time for all clones of one run. */
  readonly maxMilliseconds: number;
}

export const DEFAULT_CLONE_LIMITS: CloneLimits = { maxFiles: 200_000, maxMilliseconds: 120_000 };

/** The APFS value of `f_type` that `statfs` reports on macOS. */
export const APFS_TYPE = 26;

export class CloneError extends Error {
  override readonly name = 'CloneError';

  /** Text from outside the app, such as the stderr of `cp` or a path inside the real cache. It goes to the log of the run and never into the reason that a reviewer reads. */
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** Clones the directory `source` to the new path `destination`. Rejects when it cannot clone; never copies instead. */
export type CloneFunction = (source: string, destination: string, signal: AbortSignal) => Promise<void>;

/** The program that clones a tree on a platform without falling back to a copy; undefined when the platform has none. */
export function cloneCommand(platform: NodeJS.Platform, source: string, destination: string): { file: string; args: string[] } | undefined {
  if (platform === 'darwin') return { file: systemTool('cp', 'darwin'), args: ['-cR', '--', source, destination] };
  if (platform === 'linux') return { file: systemTool('cp', 'linux'), args: ['-R', '--reflink=always', '--', source, destination] };
  return undefined;
}

export const cloneWithCp: CloneFunction = (source, destination, signal) => {
  const command = cloneCommand(process.platform, source, destination);
  if (command === undefined) return Promise.reject(new CloneError(`cloning is not supported on ${process.platform}`));
  return new Promise<void>((resolve, reject) => {
    systemExecFile('cp', command.args, { signal, timeout: 0 }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else if (signal.aborted) reject(signal.reason);
      else reject(new CloneError('cp -c could not clone a cache', `${command.file} ${command.args.join(' ')}: ${stderr.trim() || error.message}`.slice(0, 2_000)));
    });
  });
};

/**
 * Why `source` cannot be cloned into the directory `destinationRoot`, or undefined when it can: both must be on one
 * volume, and on macOS that volume must be APFS. `cp -c` copies when it cannot clone, so the check comes first. The
 * volume is the filesystem that `df` names, not `st_dev`: on macOS the sealed system volume and the data volume
 * report the same `st_dev`, and `clonefile` fails between them with `EXDEV`. The answer names no path.
 */
export type CloneProbe = (source: string, destinationRoot: string) => Promise<string | undefined>;

export interface VolumeFacts {
  readonly sourceDevice: number;
  readonly destinationDevice: number;
  /** The filesystem each path is on, as `df -P` names it. */
  readonly sourceFilesystem: string;
  readonly destinationFilesystem: string;
  readonly platform: NodeJS.Platform;
  /** `f_type` of the destination volume. */
  readonly destinationType: number;
}

export function cloneRefusal(facts: VolumeFacts): string | undefined {
  if (facts.sourceDevice !== facts.destinationDevice || facts.sourceFilesystem !== facts.destinationFilesystem) return 'it is on another volume than the clone directory';
  if (facts.platform === 'darwin' && facts.destinationType !== APFS_TYPE) return 'the volume of the clone directory is not APFS';
  return undefined;
}

/** The filesystem of an absolute path: the first column of `df -P`. */
export function filesystemOf(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    systemExecFile('df', ['-P', path], {}, (error, stdout) => {
      const line = stdout.trim().split('\n').pop() ?? '';
      const match = /^(.+?)\s+\d+\s+\d+\s+\d+\s+\d+%\s/.exec(line);
      if (error !== null || match === null) reject(new CloneError('the filesystem of a directory could not be read', path));
      else resolve(match[1]!);
    });
  });
}

export const probeCloneable: CloneProbe = async (source, destinationRoot) => {
  const [from, to, sourceFilesystem, destinationFilesystem] = await Promise.all([stat(source), stat(destinationRoot), filesystemOf(source), filesystemOf(destinationRoot)]);
  const refusal = cloneRefusal({ sourceDevice: from.dev, destinationDevice: to.dev, sourceFilesystem, destinationFilesystem, platform: process.platform, destinationType: statfsSync(destinationRoot).type });
  return refusal;
};

export interface CloneReadPolicy {
  readonly denied: readonly string[];
  readonly writable: readonly string[];
  readonly complete: boolean;
}

/** One character of a name, one of several, or `undefined` for a run of any length. */
type NameToken = string | RegExp | undefined;

/** One name of a denied path: its text, and what it matches as a pattern. */
interface DeniedName {
  readonly text: string;
  readonly tokens: readonly NameToken[];
}

/** The names of a denied path; `**` stands for any number of directories. */
type DeniedNames = readonly (DeniedName | '**')[];

/** A denied path and the places in it that a path has reached: the next name is matched there. */
interface DenialReach {
  readonly names: DeniedNames;
  readonly at: readonly number[];
}

/** A name for a comparison that takes every spelling of it for one. Decomposed capitals read the same in a part of a name and in the whole. */
const caseless = (text: string): string => folded(text).toUpperCase().normalize('NFD');

/** One of the characters in the brackets of a pattern. Undefined where `srt` reads the brackets as text or the set matches a separator. */
function setOf(members: string): RegExp | undefined {
  try {
    const set = new RegExp(`^[${members.replace(/[\\^]/g, '\\$&')}]$`, 'i');
    return members === '' || set.test('/') ? undefined : set;
  } catch {
    return undefined;
  }
}

/** What one name of a pattern matches, read as `srt` reads it. Undefined for a form that can match across directories or is no pattern to `srt`. */
function nameTokens(name: string): NameToken[] | undefined {
  const tokens: NameToken[] = [];
  for (const part of name.match(/\*+|\?|\[[^\]]*\]?|[^*?[]+/g) ?? []) {
    if (part === '*') tokens.push(undefined);
    else if (part === '?') tokens.push(/^[^]$/);
    else if (part.startsWith('*')) return undefined;
    else if (part.startsWith('[')) {
      const set = part.endsWith(']') ? setOf(part.slice(1, -1)) : undefined;
      if (set === undefined) return undefined;
      tokens.push(set);
    } else tokens.push(...caseless(part).split(''));
  }
  return tokens;
}

/** The names of an absolute path or pattern. Undefined for a pattern with a form that is not understood. */
function deniedNames(path: string): DeniedNames | undefined {
  const names: (DeniedName | '**')[] = [];
  for (const part of path.split('/').filter(Boolean)) {
    const tokens = part === '**' ? [] : nameTokens(part);
    if (tokens === undefined) return undefined;
    names.push(part === '**' ? part : { text: caseless(part), tokens });
  }
  return names;
}

/** Whether a name in caseless form is the denied one, as text or as a pattern. */
function isDeniedName(denied: DeniedName, name: string): boolean {
  if (denied.text === name) return true;
  // How many characters the sandbox counts for a letter outside ASCII is open, so `?` and a set match any run in such a name.
  const loose = /[\u0080-\uffff]/.test(name);
  const isRun = (token: number): boolean => token < denied.tokens.length && (denied.tokens[token] === undefined || (loose && typeof denied.tokens[token] !== 'string'));
  let token = 0;
  let run = -1;
  let runEnd = 0;
  for (let at = 0; at < name.length; ) {
    const wanted = denied.tokens[token];
    if (isRun(token)) {
      run = token++;
      runEnd = at;
    } else if (typeof wanted === 'string' ? wanted === name.charAt(at) : wanted?.test(name.charAt(at))) {
      token++;
      at++;
    } else if (run >= 0) {
      token = run + 1;
      at = ++runEnd;
    } else return false;
  }
  while (isRun(token)) token++;
  return token === denied.tokens.length;
}

/** The places `at` and the ones behind a `**`, which also stands for no directory: `srt` reads a `/**` at the end as the directory before it. */
function withoutDirectories(names: DeniedNames, at: readonly number[]): number[] {
  const places = new Set<number>();
  for (let place of at) {
    places.add(place);
    while (names[place] === '**') places.add(++place);
  }
  return [...places];
}

/** Where a denial stands after one more name of a path, in caseless form. */
function advance({ names, at }: DenialReach, name: string): DenialReach {
  const next = at.flatMap((place) => {
    const wanted = names[place];
    if (wanted === '**') return [place];
    return wanted !== undefined && isDeniedName(wanted, name) ? [place + 1] : [];
  });
  return { names, at: withoutDirectories(names, next) };
}

/** Whether the path that led here is denied. */
const isDenied = ({ names, at }: DenialReach): boolean => at.includes(names.length);

/** What one spelling of a denial does to a cache with the paths `sources`: it covers the cache, or these are its places below the cache. */
export function denialBelow(path: string, sources: readonly string[]): 'covers' | DenialReach {
  const names = deniedNames(path);
  if (names === undefined) {
    // Only the text before the first wildcard is certain.
    const fixed = caseless(path.slice(0, path.search(WILDCARD)));
    const covers = sources.map((source) => `${caseless(source)}/`).some((source) => source.startsWith(fixed) || fixed.startsWith(source));
    return covers ? 'covers' : { names: [], at: [] };
  }
  const below = new Set<number>();
  for (const source of sources) {
    let reach: DenialReach = { names, at: withoutDirectories(names, [0]) };
    for (const name of source.split('/').filter(Boolean)) {
      if (isDenied(reach)) return 'covers';
      reach = advance(reach, caseless(name));
    }
    if (isDenied(reach)) return 'covers';
    for (const place of reach.at) below.add(place);
  }
  // A cache that holds a place denied by its path is refused before anything is copied.
  if (below.size > 0 && !WILDCARD.test(path)) return 'covers';
  return { names, at: [...below] };
}

export interface CloneReadRules {
  /** Why the cache is not cloned: text for a reviewer, without a path. */
  readonly refusal?: string;
  /** The denial behind the refusal, for the log of the run. */
  readonly detail?: string;
  /** The denials that can match below the cache: `prune` removes what they match. */
  readonly below: readonly DenialReach[];
}

/**
 * What the read denials and the links of a cache allow. A denial that covers the cache or a directory above it refuses
 * the cache, and so does a pattern with a form that is not understood; a pattern that can match below the cache is
 * left to `prune`. A linked cache needs a complete record of the directories agents may write.
 */
export function cacheReadRules(path: string, source: string, policy: CloneReadPolicy): CloneReadRules {
  const sources = new Set([...realForms(source), ...spellings(path)]);
  let pending = resolve(path).split('/').filter(Boolean);
  let component = '/';
  let links = 0;
  while (pending.length) {
    component = resolve(component, pending.shift()!);
    const parent = dirname(component);
    if (lstatSync(component).isSymbolicLink()) {
      if (!policy.complete || policy.writable.some(root => realForms(resolve(root)).some(root => realForms(parent).some(parent => contains(root, parent))))) return { refusal: 'a link is in an agent-writable directory', below: [] };
      if (++links > 40) return { refusal: 'its links cannot be resolved', below: [] };
      const target = readlinkSync(component);
      pending = [...target.split('/').filter(Boolean), ...pending];
      component = target.startsWith('/') ? '/' : parent;
      sources.add(resolve(component, ...pending));
    }
  }
  const below: DenialReach[] = [];
  for (const entry of policy.denied) {
    const understood = isAbsolute(entry) && !(WILDCARD.test(entry) && entry.split('/').includes('..'));
    const reaches = understood ? spellings(entry).map((spelling) => denialBelow(spelling, [...sources])) : ['covers' as const];
    if (reaches.includes('covers')) return { refusal: 'it overlaps a denied read location', detail: `the read denial ${entry} applies to the cache ${path}; extraDenyRead in the isolation options of the profile holds the denials of the user`, below: [] };
    below.push(...reaches.filter((reach) => reach !== 'covers').filter((reach) => reach.at.length > 0));
  }
  return { below };
}

export interface CheckClonesOptions {
  /** The directory below which each run gets its own directory; it holds nothing else and is swept at start. */
  readonly root: string;
  readonly readPolicy: () => CloneReadPolicy;
  readonly tools?: readonly CacheTool[];
  readonly limits?: Partial<CloneLimits>;
  readonly clone?: CloneFunction;
  readonly probe?: CloneProbe;
  /** The device of a path, as `lstat` reports it; a directory with another device than the cache root is a mount point. */
  readonly deviceOf?: DeviceOf;
  readonly platform?: NodeJS.Platform;
  readonly removeTree?: (path: string) => Promise<void>;
}

export interface CloneRequest {
  readonly host: Pick<HostPaths, 'home' | 'env'>;
  readonly project: ProjectFacts;
  /** The check environment so far; tools that add to a variable (`MAVEN_OPTS`) build on it. */
  readonly current: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface RunClones {
  /** The run's own directory: the only place besides the checkout and the temporary directory that the check may write. */
  readonly directory: string;
  /** The variables that point the tools at their clones. */
  readonly environment: Readonly<Record<string, string>>;
  /** The tools that have a clone directory. */
  readonly tools: readonly string[];
  /** A command of the policy names a tool that binds a loopback port: the sandbox then admits loopback connections. */
  readonly loopback: boolean;
  /** Regular files in the clones. */
  readonly files: number;
  /** Files or subtrees removed by read denials. Default exclusions are not counted. */
  readonly deniedEntries?: number;
  readonly milliseconds: number;
  /** Removes the directory; safe to call twice. */
  remove(): Promise<void>;
}

/** What the check executor needs of the clones. */
export interface CloneService {
  create(runId: string, request: CloneRequest): Promise<RunClones>;
}

export class CheckClones implements CloneService {
  private readonly live = new Set<string>();
  private readonly tools: readonly CacheTool[];
  private readonly limits: CloneLimits;
  private readonly clone: CloneFunction;
  private readonly probe: CloneProbe;
  private readonly deviceOf: DeviceOf;
  private readonly platform: NodeJS.Platform;
  private readonly removeTree: (path: string) => Promise<void>;

  constructor(private readonly options: CheckClonesOptions) {
    this.tools = options.tools ?? CACHE_TOOLS;
    this.limits = { ...DEFAULT_CLONE_LIMITS, ...options.limits };
    this.clone = options.clone ?? cloneWithCp;
    this.probe = options.probe ?? probeCloneable;
    this.deviceOf = options.deviceOf ?? deviceOfPath;
    this.platform = options.platform ?? process.platform;
    this.removeTree = options.removeTree ?? removeTree;
  }

  /** Removes what an earlier run of the app left, such as clones of a check that was killed. Call it at start, before any run. */
  async sweep(): Promise<void> {
    const entries = await readdir(this.options.root).catch(() => []);
    for (const name of entries) if (!this.live.has(name)) await this.removeTree(join(this.options.root, name));
  }

  async create(runId: string, request: CloneRequest): Promise<RunClones> {
    const directory = join(this.options.root, runId);
    this.live.add(runId);
    // A process that left the process group of the check can still write into the directory while it goes. The check is not lost for that: what stays is removed by the sweep at the next start.
    const remove = async (): Promise<void> => {
      await this.removeTree(directory).catch(() => undefined);
      this.live.delete(runId);
    };
    const started = Date.now();
    try {
      await mkdir(this.options.root, { recursive: true, mode: 0o700 });
      await mkdir(directory, { mode: 0o700 });
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.limits.maxMilliseconds)]);
      const host: HostPaths = { ...request.host, platform: this.platform };
      const selected = selectTools(this.tools, request.project);
      let files = 0;
      const removed = { deniedEntries: 0 };
      const environment: Record<string, string> = {};
      for (const tool of selected) {
        const toolDirectory = join(directory, tool.id);
        await mkdir(toolDirectory, { mode: 0o700 });
        for (const part of tool.parts(host, request.project)) files += await this.clonePart(tool, toolDirectory, part, signal, request.host.home, removed);
        Object.assign(environment, tool.environment(toolDirectory, { ...request.current, ...environment }));
      }
      return { directory, environment, tools: selected.map((tool) => tool.id), loopback: needsLoopback(selected, request.project), files, deniedEntries: removed.deniedEntries, milliseconds: Date.now() - started, remove };
    } catch (error) {
      await remove();
      if (error instanceof CloneError) throw error;
      if (request.signal.aborted) throw new CloneError('the check was cancelled while its caches were cloned');
      if (error instanceof Error && error.name === 'TimeoutError') throw new CloneError(`the caches were not cloned within ${this.limits.maxMilliseconds} ms`);
      // The message of a file system error names a path in the real cache, and an agent that can write the cache chooses such names: only the code reaches the reason.
      const code = (error as NodeJS.ErrnoException).code;
      throw new CloneError(`the cache clone failed (${typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown error'})`, (error as Error).message.slice(0, 2_000));
    }
  }

  /** Clones one subtree and returns its file count; a subtree that does not exist is skipped, since the tool then starts with an empty cache. */
  private async clonePart(tool: CacheTool, toolDirectory: string, part: CachePart, signal: AbortSignal, home: string, removed: { deniedEntries: number }): Promise<number> {
    signal.throwIfAborted();
    const policy = this.options.readPolicy?.();
    if (policy === undefined) throw new CloneError(`the ${tool.id} cache is unavailable: its read policy is missing`);
    const source = await realpath(part.from).catch(() => undefined);
    if (source === undefined || !(await stat(source)).isDirectory()) return 0;
    const denied = [...(policy.denied), this.options.root, ...HOME_CREDENTIAL_PATHS.map((name) => join(home, name))];
    const rules = cacheReadRules(part.from, source, { ...policy, denied });
    if (rules.refusal !== undefined) throw new CloneError(`the ${tool.id} cache is unavailable: ${rules.refusal}`, rules.detail);
    const directory = openDirectory(source);
    try {
      const before = await stat(source);
      const opened = fstatSync(directory.fd);
      if (before.dev !== opened.dev || before.ino !== opened.ino) throw new CloneError(`the ${tool.id} cache is unavailable: its directory changed`);
      const heldSource = process.platform === 'linux' ? `/proc/${process.pid}/fd/${directory.fd}/.` : directory.path;
      // The reason names the tool and the cause, never a path: the cache root may be a link that whoever writes its parent chose. The path goes to the log.
      const refusal = await this.probe(heldSource, this.options.root).catch((error: unknown) => {
        if (error instanceof CloneError) throw new CloneError(`the ${tool.id} cache cannot be cloned: ${error.message}`, error.detail);
        throw error;
      });
      if (refusal !== undefined) throw new CloneError(`the ${tool.id} cache cannot be cloned: ${refusal}`, `${source}: ${refusal}`);
      const counted = await countFiles(heldSource, this.limits.maxFiles, this.deviceOf).catch((error: unknown) => {
        if (error instanceof MountBelowRoot) throw new CloneError(`the ${tool.id} cache holds another volume below it; \`cp -c\` would copy it`, `the other volume is at ${relative(heldSource, error.path)}`);
        throw error;
      });
      if (counted > this.limits.maxFiles) throw new CloneError(`the ${tool.id} cache is too large to clone (more than ${this.limits.maxFiles} files)`);
      const destination = join(toolDirectory, part.to);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      try {
        await this.clone(heldSource, destination, signal);
      } catch (error) {
        if (error instanceof CloneError && error.detail !== undefined) throw new CloneError(`cp -c could not clone the ${tool.id} cache`, error.detail);
        throw error;
      }
      return await prune(destination, rules.below, this.removeTree, removed);
    } finally {
      closeSync(directory.fd);
    }
  }
}

export type DeviceOf = (path: string) => Promise<number>;

const deviceOfPath: DeviceOf = async (path) => (await lstat(path)).dev;

/** A directory below the cache root is a mount point: the probe looked at the root only, and `cp -c` copies the volume that is mounted there. */
class MountBelowRoot extends Error {
  constructor(readonly path: string) {
    super(path);
  }
}

/** Regular files below `directory`, counting stops once the count passes `limit`. Rejects with `MountBelowRoot` for a directory on another device than `directory`. */
async function countFiles(directory: string, limit: number, deviceOf: DeviceOf): Promise<number> {
  const rootDevice = await deviceOf(directory);
  let count = 0;
  const pending = [directory];
  for (let next = pending.pop(); next !== undefined && count <= limit; next = pending.pop()) {
    for (const entry of await readdir(next, { withFileTypes: true })) {
      const path = join(next, entry.name);
      if (entry.isDirectory()) {
        if ((await deviceOf(path)) !== rootDevice) throw new MountBelowRoot(path);
        pending.push(path);
      } else if (entry.isFile()) count++;
    }
  }
  return count;
}

const EXCLUDED = { files: new Set(EXCLUDED_FILES.map(caseless)), directories: new Set(EXCLUDED_DIRECTORIES.map(caseless)) };

/**
 * Removes from a fresh clone what must not be in it: links (a link inside a clone could lead to a real directory),
 * special files, the excluded names in any letter case, and every file and directory that one of `denied` matches.
 * Returns the regular files that remain. Rejects when something cannot be removed.
 */
export async function prune(directory: string, denied: readonly DenialReach[] = [], remove = removeTree, removed = { deniedEntries: 0 }): Promise<number> {
  let files = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = caseless(entry.name);
    const below = denied.map((reach) => advance(reach, name)).filter((reach) => reach.at.length > 0);
    if (below.some(isDenied)) {
      await removeEntry(path, remove);
      removed.deniedEntries++;
    } else if (entry.isDirectory()) {
      if (EXCLUDED.directories.has(name)) await removeEntry(path, remove);
      else files += await prune(path, below, remove, removed);
    } else if (entry.isFile() && !EXCLUDED.files.has(name)) files++;
    else await removeEntry(path, remove);
  }
  return files;
}

async function removeEntry(path: string, remove: (path: string) => Promise<void>): Promise<void> {
  try {
    // A Go module cache has read-only directories, and so has its clone.
    await chmod(dirname(path), 0o700);
    // A name that is not valid UTF-8 is not found under the text that `readdir` gives, and its removal would pass without an effect.
    await lstat(path);
    await remove(path);
  } catch (error) {
    throw new CloneError('a file that a check may not read could not be removed from a cache clone', `${basename(path)}: ${(error as Error).message}`);
  }
}

/** Removes a tree whose directories may be read-only (a Go module cache is). Resolves when the path is gone. */
export async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    await new Promise<void>((resolve) => systemExecFile('chmod', ['-R', 'u+rwX', '--', path], {}, () => resolve()));
    await rm(path, { recursive: true, force: true });
  }
}

export function cloneDenialNote(clones: Pick<RunClones, 'deniedEntries'>): string {
  return clones.deniedEntries ? `note: extraDenyRead removed ${clones.deniedEntries} files or subtrees from cache clones\n` : '';
}
