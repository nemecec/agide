import { constants } from 'node:fs';
import { access, lstat, opendir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { readOwnRegularFile } from '../profile/fsio';
import { atLeast, buildHostGit, cleanGitEnv, parseGitConfig, PARTIAL_CLONE, splitGitArgs, userScope, within, type ConfigEntry } from './gitSettings';
import { hostTools, type HostExecOptions } from './hostTools';

/** Only this module supplies this capability to the host process boundary. The symbol has a name, so that two loaded copies of the module share it. */
export const HOST_GIT = Symbol.for('host Git');

/** Enough for the index listing of a very large repository. */
const LISTING_BYTES = 256 * 1024 * 1024;

/** The submodules and the entries below `modules` that one inspection of a worktree looks at. An agent can make any number of them. */
const NESTED_LIMIT = 2_000;

export interface GitOutput {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  /** The settings of the repository that the call did not use. */
  readonly ignored?: readonly string[];
  /** The files of the user among the sources of `ignored`: they lie in the checkout and count as the repository's. */
  readonly misplaced?: readonly string[];
  /** The directory whose hooks the call ran. */
  readonly hooksPath?: string;
  /** The hooks that plain Git runs for a new worktree and the app did not: a file, or the key of a command. */
  readonly leftOutHooks?: readonly string[];
  /** Whether this Git can run a single hook, for the app and by hand. */
  readonly runsHooks?: boolean;
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);
const real = (path: string): Promise<string> => realpath(path).catch(() => path);
const line = (text: string): string => text.replace(/\n$/, '');

/** The one line of a small file that Git keeps, such as `commondir`. A FIFO, a device or a large file is refused and never waited for. */
export async function readGitLine(path: string): Promise<string> {
  const text = readOwnRegularFile(await realpath(path), { maxBytes: 8 * 1024 });
  if (text === undefined) throw new Error(`${path} is not a small regular file of this user; remove or replace it.`);
  return line(text);
}

/** The Git directory that the `.git` file of a checkout names. */
export async function readGitPointer(path: string): Promise<string> {
  const pointer = /^gitdir: ([\s\S]+)$/.exec(await readGitLine(path));
  if (pointer === null) throw new Error(`${path} does not name a git directory`);
  return resolve(dirname(path), pointer[1]!);
}

/** The real path of the checkout that a directory of `.git/worktrees` belongs to; undefined when it cannot be read. */
export const worktreeOf = (gitDir: string): Promise<string | undefined> =>
  readGitLine(join(gitDir, 'gitdir')).then((entry) => realpath(dirname(resolve(gitDir, entry)))).catch(() => undefined);

const isGuarded = (globals: readonly string[]): boolean => globals.some((arg) => arg.startsWith('--attr-source'));

interface Repository {
  readonly requested: string;
  /** The top level of the checkout, or the Git directory of a call without one. */
  readonly root: string;
}

/** Finds the repository of a call as Git does and refuses a `commondir` that would make Git read another one. */
async function repositoryOf(globals: readonly string[], cwd: string): Promise<Repository> {
  let requested = cwd;
  let gitDir: string | undefined;
  let root: string | undefined;
  for (let i = 0; i < globals.length; i += 1) {
    const arg = globals[i]!;
    if (arg === '-C') requested = resolve(requested, globals[(i += 1)]!);
    if (arg.startsWith('--git-dir=')) gitDir = resolve(requested, arg.slice(10));
    if (arg.startsWith('--work-tree=')) root = resolve(requested, arg.slice(12));
  }
  for (let dir = requested; gitDir === undefined; dir = dirname(dir)) {
    const entry = join(dir, '.git');
    const info = await stat(entry).catch(() => undefined);
    if (info?.isDirectory() === true && (await exists(join(entry, 'HEAD')))) {
      if (await exists(join(entry, 'commondir'))) throw new Error(`Main Git directory ${entry} contains commondir; remove that file or select a registered linked worktree.`);
      [root, gitDir] = [dir, entry];
    } else if (info !== undefined && !info.isDirectory()) [root, gitDir] = [dir, await readGitPointer(entry)];
    else if ((await exists(join(dir, 'HEAD'))) && (await exists(join(dir, 'objects')))) gitDir = dir;
    if (dirname(dir) === dir) break;
  }
  if (gitDir !== undefined && (await exists(join(gitDir, 'commondir')))) {
    const common = await realpath(resolve(gitDir, await readGitLine(join(gitDir, 'commondir'))));
    if (dirname(await realpath(gitDir)) !== join(common, 'worktrees')) throw new Error(`Git directory ${gitDir} contains commondir pointing to ${common}; remove the unexpected commondir file or select a registered linked worktree.`);
  }
  return { requested, root: root ?? gitDir ?? requested };
}

/** A user's file or hook directory inside one of the checkouts counts as the repository's, since an agent can write it. */
async function classify(entries: readonly ConfigEntry[], requested: string, checkouts: readonly string[], home: string | undefined): Promise<ConfigEntry[]> {
  const roots = [...checkouts, ...(await Promise.all(checkouts.map(real)))];
  const inside = new Map<string, boolean>();
  const resolved: ConfigEntry[] = [];
  for (const entry of entries) {
    let { scope, value } = entry;
    let misplaced: string | undefined;
    if (userScope(entry) && entry.origin?.startsWith('file:') === true) {
      const file = resolve(requested, entry.origin.slice(5));
      if (!inside.has(file)) {
        const names = [file, await real(file), join(await real(dirname(file)), basename(file))];
        inside.set(file, roots.some((directory) => names.some((name) => within(directory, name))));
      }
      if (inside.get(file) === true) [scope, misplaced] = ['local', file];
    }
    if (entry.key === 'core.hookspath') {
      if (value.startsWith('~/') && home !== undefined) value = join(home, value.slice(2));
      if (isAbsolute(value)) {
        value = await real(value);
        if (roots.some((directory) => within(directory, value))) scope = 'local';
      }
    }
    resolved.push({ ...entry, scope, value, ...(misplaced === undefined ? {} : { misplaced }) });
  }
  return resolved;
}

const versions = new Map<string, Promise<string>>();

/**
 * The version of a Git binary, read once while it is good enough: after a failed reading or a refusal the next call
 * reads it again. Before 2.31 Git does not read the settings of `buildHostGit` from the environment, before 2.41 it
 * has no `--attr-source`.
 */
async function versionOf(file: string, guarded: boolean, read: () => Promise<GitOutput>): Promise<string> {
  const known = versions.get(file) ?? read().then(({ stdout }) => /^git version (\d+\.\d+[\w.]*)/.exec(stdout.toString())?.[1] ?? 'unknown');
  versions.set(file, known);
  try {
    const version = await known;
    if (!atLeast(version, 2, 31)) throw new Error(`Git ${version} at ${file} is too old: the app needs Git 2.31 or later.`);
    if (guarded && !atLeast(version, 2, 41)) throw new Error(`Git ${version} is too old for guarded calls: the app needs Git 2.41 or later.`);
    return version;
  } catch (error) {
    if (versions.get(file) === known) versions.delete(file);
    throw error;
  }
}

/** Runs Git in one repository and gives its text. */
type Ask = (args: string[]) => Promise<string>;

interface Nested {
  /** Folders whose files no patch of the outer repository holds. */
  readonly foreign: readonly string[];
  /** Indexed gitlinks whose folder is a repository. */
  readonly submodules: readonly { readonly path: string; readonly oid: string }[];
  /** Indexed gitlinks with an empty folder, or without one because a sparse checkout leaves them out. */
  readonly empty: readonly string[];
  /** Indexed gitlinks whose folder was removed or replaced. */
  readonly gone: readonly string[];
  /** Whether the index hides changes of a file from Git. */
  readonly hides: boolean;
}

/** What stands at the path of a gitlink. A path through a link or a file belongs to the outer repository. */
async function gitlinkFolder(root: string, path: string): Promise<'absent' | 'replaced' | 'empty' | 'files' | 'repository'> {
  let at = root;
  for (const step of path.split('/')) {
    at = join(at, step);
    const info = await lstat(at).catch(() => undefined);
    if (info === undefined) return 'absent';
    if (!info.isDirectory()) return 'replaced';
  }
  const names = await readdir(at).catch(() => undefined);
  if (names?.length === 0) return 'empty';
  return names?.includes('.git') === true ? 'repository' : 'files';
}

/**
 * The files of an `ls-files -v` listing that Git takes for unchanged without a look: a small letter marks
 * assume-unchanged, `S` and `s` skip-worktree. A sparse checkout marks what it leaves out with `S`, and Git itself
 * looks at such a file when it is there.
 */
async function hiddenFiles(rows: readonly string[], list: Ask): Promise<{ readonly assumed: readonly string[]; readonly skipped: readonly string[]; readonly sparse: boolean }> {
  const marked = (tag: RegExp): string[] => rows.filter((row) => tag.test(row)).map((row) => row.slice(2));
  const skipped = marked(/^[Ss] /);
  const sparse = skipped.length > 0 && (await list(['config', '--type=bool', '--default=false', '--get', 'core.sparseCheckout'])).trim() === 'true';
  return { sparse, assumed: marked(/^[a-z] /), skipped: sparse ? [] : skipped };
}

async function nestedRepositories(root: string, list: Ask): Promise<Nested> {
  const foreign = new Set<string>();
  const links = new Map<string, { readonly oid: string; readonly skipped: boolean }>();
  const rows = (await list(['ls-files', '-z', '-v', '-s', '-o', '--exclude-standard'])).split('\0');
  // Untracked files carry the tag `?`, and an untracked repository ends in `/`.
  for (const row of rows) {
    if (row.startsWith('? ') && row.endsWith('/')) foreign.add(row.slice(2, -1));
    const [, tag, oid, path] = /^([^?]) 160000 (\S+) \d\t(.*)$/s.exec(row) ?? [];
    if (tag !== undefined && oid !== undefined && path !== undefined) links.set(path, { oid, skipped: tag.toUpperCase() === 'S' });
  }
  const { assumed, skipped, sparse } = await hiddenFiles(rows, list);
  const submodules: { path: string; oid: string }[] = [];
  const [empty, gone]: [string[], string[]] = [[], []];
  for (const [path, link] of links) {
    const folder = await gitlinkFolder(root, path);
    if (folder === 'repository') submodules.push({ path, oid: link.oid });
    else if (folder === 'files') foreign.add(path);
    else if (folder === 'empty' || (folder === 'absent' && sparse && link.skipped)) empty.push(path);
    else gone.push(path);
  }
  return { foreign: [...foreign], submodules, empty, gone, hides: assumed.length + skipped.length > 0 };
}

/** Takes the marks of `hiddenFiles` away, so that a status and a patch show the changes of those files. */
export async function revealHidden(globals: readonly string[], options: HostExecOptions): Promise<void> {
  const ask: Ask = async (args) => (await hostGit([...globals, ...args], { ...options, maxBuffer: LISTING_BYTES })).stdout.toString();
  const { assumed, skipped } = await hiddenFiles((await ask(['ls-files', '-z', '-v'])).split('\0'), ask);
  for (const [option, paths] of [['--no-assume-unchanged', assumed], ['--no-skip-worktree', skipped]] as const) {
    for (let at = 0; at < paths.length; at += 500) await ask(['update-index', option, '--', ...paths.slice(at, at + 500)]);
  }
}

const failureText = (error: unknown): string => ((error as { stderr?: Buffer }).stderr?.toString() || (error as Error).message).trim();

/** Puts the guidance on the first reason of a failure, after any warning or hint. */
export function explain(error: unknown, sentence: string): void {
  const failure = error as Error & { stderr?: Buffer };
  const lines = failureText(error).split('\n');
  const at = lines.findIndex((line) => line.trim() !== '' && !/^(?:warning|hint):/i.test(line.trim()));
  const index = at < 0 ? 0 : at;
  const reason = lines[index] ?? '';
  lines[index] = `${reason}${/[.!?]$/.test(reason) ? '' : '.'} ${sentence}`;
  failure.message = lines.join('\n');
  failure.stderr = Buffer.from(`${failure.message}\n`);
}

/** Where a setting has to stand to count as one of the user. */
export const ownConfiguration = (misplaced: readonly string[] = []): string =>
  `your own Git configuration${misplaced.length === 0 ? '' : `, in a file outside the checkout (${misplaced.map((file) => JSON.stringify(file)).join(', ')} is in it, where an agent can write)`}`;

/** The options of a call without those that choose its repository. */
function settingsOf(globals: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < globals.length; i += 1) {
    const option = globals.slice(i, i + (['-C', '-c', '--attr-source'].includes(globals[i]!) ? 2 : 1));
    if (!/^(-C$|--git-dir=|--work-tree=)/.test(option[0]!)) kept.push(...option);
    i += option.length - 1;
  }
  return kept;
}

/**
 * `git worktree add` in steps. The checkout and the hook of the user run in the new worktree, where a conditional
 * include can name programs that the repository itself does not show, so each is a call of its own that lists the
 * configuration there. A step that fails leaves neither the worktree nor its branch, or the error names what stays.
 */
async function addWorktree(globals: readonly string[], command: readonly string[], options: HostExecOptions, version: string, { requested, root }: Repository, plainGit: Ask): Promise<GitOutput> {
  const at = command.indexOf('--');
  if (at < 0) throw new Error('git worktree add needs -- before the path.');
  const [path = '', commit = 'HEAD'] = command.slice(at + 1);
  const flags = command.slice(2, at);
  const named = flags.indexOf('-b');
  const branch = named < 0 ? undefined : flags.splice(named, 2)[1]!;
  const outside = (...args: string[]): Promise<GitOutput> => hostGit([...globals, ...args], options);
  const inside = (...args: string[]): Promise<GitOutput> => hostGit(['-C', resolve(requested, path), ...settingsOf(globals), ...args], options, [root]);
  // Git refuses a name that exists, so the branch that a failure removes is always the one made here.
  if (branch !== undefined) await outside('branch', '--', branch, commit);
  let made = false;
  try {
    await outside('worktree', 'add', '--quiet', '--no-checkout', ...flags, '--', path, branch ?? commit);
    made = true;
    const result = await inside('reset', '--hard', '--quiet', '--no-recurse-submodules');
    if (isGuarded(globals)) return result;
    const runsHooks = atLeast(version, 2, 36);
    let hooksPath = '';
    if (runsHooks) {
      const head = line((await inside('rev-parse', 'HEAD')).stdout.toString());
      ({ hooksPath = '' } = await inside('hook', 'run', '--ignore-missing', 'post-checkout', '--', '0'.repeat(head.length), head, '1'));
    }
    const ours: Ask = async (args) => (await inside(...args)).stdout.toString();
    return { ...result, runsHooks, leftOutHooks: await leftOutHooks(version, hooksPath, ours, (args) => plainGit(['-C', resolve(requested, path), ...args])) };
  } catch (error) {
    const left: string[] = [];
    if (made) await outside('worktree', 'remove', '--force', '--', path).catch(() => left.push(`the folder ${JSON.stringify(resolve(requested, path))}`));
    if (branch !== undefined) await outside('branch', '-D', '--', branch).catch(() => left.push(`the branch ${JSON.stringify(branch)}`));
    if (left.length > 0) explain(error, `The clean-up failed, so remove ${left.join(' and ')} yourself.`);
    throw error;
  }
}

/** Compares the post-checkout hooks of plain Git in a new worktree with those that a call of the app ran from the configuration and from `hooksPath`, which is empty when it ran none. */
export async function leftOutHooks(version: string, hooksPath: string, ours: Ask, plain: Ask): Promise<string[]> {
  const found: string[] = [];
  const file = line(await plain(['rev-parse', '--path-format=absolute', '--git-path', 'hooks/post-checkout']).catch(() => ''));
  if (file !== '' && (await real(dirname(file))) !== hooksPath && (await stat(file).catch(() => undefined))?.isFile() === true && (await access(file, constants.X_OK).then(() => true, () => false))) found.push(file);
  if (atLeast(version, 2, 54)) {
    // The status is 1 when there is none.
    const names = async (ask: Ask): Promise<string[]> => (await ask(['hook', 'list', '-z', '--show-scope', 'post-checkout']).catch(() => '')).split('\0').flatMap((row) => /^[a-z]+\t(?!disabled\t)(.*)$/s.exec(row)?.[1] ?? []);
    const ran = await names(ours);
    found.push(...(await names(plain)).filter((name) => !ran.includes(name)).map((name) => `hook.${name}.command`));
  }
  return found;
}

export class GitSettingsError extends Error {}

/**
 * The sole entry for Git processes on the host. Listing failures stop the operation. `checkouts` are more places,
 * beside the checkout of the call, where a file of the user counts as one that an agent can write. `confirm` runs right
 * before the command itself, after the calls that prepare it; when it throws, the command does not start.
 */
export async function hostGit(args: readonly string[], options: HostExecOptions & { readonly confirm?: (() => void) | undefined } = {}, checkouts: readonly string[] = []): Promise<GitOutput> {
  const tools = hostTools();
  const raw = (argv: readonly string[], env: NodeJS.ProcessEnv, maxBuffer = options.maxBuffer): Promise<GitOutput> =>
    new Promise((done, fail) => {
      tools.execFileBuffer('git', argv, { ...options, env, ...(maxBuffer === undefined ? {} : { maxBuffer }) }, (error, stdout, stderr) => (error === null ? done({ stdout, stderr }) : fail(Object.assign(error, { stdout, stderr }))), HOST_GIT);
    });
  const env = cleanGitEnv(options.env ?? {});
  const [globals, command] = splitGitArgs(args);
  if (command.length === 0) return raw(args, env);
  const version = await versionOf(tools.require('git', options.excluded ?? []), isGuarded(globals), () => raw(['--version'], env));

  const cwd = options.cwd ?? '/var/empty';
  const repository = await repositoryOf(globals, cwd);
  if (command[0] === 'worktree' && command[1] === 'add' && !command.includes('--no-checkout')) return addWorktree(globals, command, options, version, repository, async (argv) => (await raw(argv, env)).stdout.toString());
  const root = await real(repository.root);
  const list = async (from: readonly string[], requested: string, ...places: string[]): Promise<ConfigEntry[]> => {
    try {
      return classify(parseGitConfig((await raw([...from, 'config', '--includes', '--show-scope', '--show-origin', '--null', '--list'], env, LISTING_BYTES)).stdout), requested, [...places, ...checkouts], env['HOME']);
    } catch (error) {
      const failure = error as Error & { stderr?: Buffer };
      throw new GitSettingsError(failure.stderr?.toString() || failure.message);
    }
  };
  const entries = await list(globals, repository.requested, repository.root);
  // Without --force this command starts `git status` in the worktree that it removes, which reads the configuration that holds there.
  if (command[0] === 'worktree' && command[1] === 'remove' && !command.includes('--force')) {
    const target = resolve(repository.requested, command.at(-1)!);
    if (await exists(target)) entries.push(...(await list(['-C', target], target, (await repositoryOf(['-C', target], cwd)).root, repository.root)));
  }
  const prepare = (tail: readonly string[], exclude: readonly string[] = []) => buildHostGit([...globals, ...tail], env, entries, { version, root, exclude });
  const run = async (tail: readonly string[]): Promise<string> => {
    const call = prepare(tail);
    return (await raw(call.args, call.env, LISTING_BYTES)).stdout.toString();
  };

  if (entries.some(({ key }) => key === 'core.worktree') && globals.includes('-C') && !globals.some((arg) => arg.startsWith('--work-tree=')) && line(await run(['rev-parse', '--is-bare-repository'])) !== 'true') {
    const top = await realpath(line(await run(['rev-parse', '--show-toplevel'])));
    if (!within(top, await realpath(repository.requested))) throw new Error(`Repository top level ${top} is outside ${repository.requested}; remove core.worktree or select that checkout explicitly.`);
  }

  // `add` starts `git status` in the folder of a gitlink, so it gets no gitlink. A folder that is empty here can hold
  // a repository when Git comes to it, and so can the place of one that a sparse checkout leaves out. Without its entry
  // a missing one counts as removed, and a file in its place as new.
  const nested = command[0] === 'add' ? await nestedRepositories(root, run) : undefined;
  if (nested !== undefined && nested.gone.length > 0) await run(['update-index', '--force-remove', '--', ...nested.gone]);
  const call = prepare(command, nested === undefined ? [] : [...nested.foreign, ...nested.submodules.map(({ path }) => path), ...nested.empty]);
  const misplaced = [...new Set(entries.flatMap(({ key, misplaced: file }) => (file !== undefined && call.ignored.includes(key) ? [file] : [])))];
  try {
    options.confirm?.();
    const result = await raw(call.args, call.env);
    if (nested !== undefined && !command.includes('-N')) await recordSubmodules(root, nested.submodules, globals, options, run);
    return { ...result, ignored: call.ignored, misplaced, hooksPath: call.hooksPath };
  } catch (error) {
    // The checkout of a new worktree runs the filters of the user, and one such as Git LFS transfers files and can need these settings.
    const transfer = command[0] === 'fetch' ? 'fetch' : command[0] === 'reset' && !isGuarded(globals) ? 'checkout' : undefined;
    if (transfer !== undefined && call.ignored.length > 0) explain(error, `The app did not use these settings of the repository: ${call.ignored.join(', ')}. Set them in ${ownConfiguration(misplaced)} if the ${transfer} needs them.`);
    // A checkout that lacks a file or a folder ends in many ways, so there the configuration decides.
    if (entries.some(({ key }) => PARTIAL_CLONE.test(key)) && (command[0] === 'reset' || /lazy fetching disabled|promisor remote/.test(failureText(error)))) explain(error, 'The repository is a partial clone and can lack files of this commit; run git fetch --refetch --no-filter in it, then try again.');
    if (command[0] === 'fetch' && /transport '(?!https'|ssh'|file')[^']*' not allowed/.test(failureText(error))) explain(error, 'The app fetches over https, ssh and from local repositories; give the remote such an address with git remote set-url.');
    throw error;
  }
}

const attributesOf = (globals: readonly string[]): string[] => globals.filter((arg) => arg.startsWith('--attr-source='));

/** The Git directory of a repository inside a checkout, and the options that tie a call to both, whatever its `core.worktree` says. */
async function submoduleAt(folder: string, globals: readonly string[]): Promise<{ readonly directory: string; readonly options: readonly string[] }> {
  const entry = join(folder, '.git');
  const directory = await realpath((await stat(entry)).isDirectory() ? entry : await readGitPointer(entry));
  return { directory, options: ['-C', folder, `--git-dir=${directory}`, `--work-tree=${folder}`, ...attributesOf(globals)] };
}

/** The options of a call inside a submodule: an index file of the caller belongs to the outer repository. */
const insideOptions = (options: HostExecOptions): HostExecOptions => ({
  ...options,
  maxBuffer: LISTING_BYTES,
  env: { ...Object.fromEntries(Object.entries(options.env ?? {}).filter(([key]) => key !== 'GIT_INDEX_FILE')), GIT_OPTIONAL_LOCKS: '0' },
});

/** The commit of each submodule goes to the index of the outer repository, as `add` does it, read by a call that runs nothing of the submodule. */
async function recordSubmodules(root: string, submodules: Nested['submodules'], globals: readonly string[], options: HostExecOptions, run: (args: string[]) => Promise<string>): Promise<void> {
  const rows: string[] = [];
  for (const { path, oid } of submodules) {
    const head = await submoduleAt(join(root, path), globals)
      .then((submodule) => hostGit([...submodule.options, 'rev-parse', '--verify', 'HEAD^{commit}'], insideOptions(options)))
      .then(({ stdout }) => line(stdout.toString()), () => '');
    if (head !== oid && head.length === oid.length) rows.push('--cacheinfo', `160000,${head},${path}`);
  }
  if (rows.length > 0) await run(['update-index', ...rows]);
}

export interface NestedWork {
  /** The folders that hold something the patch does not. */
  readonly notCollected: readonly string[];
  /** Whether Git keeps a submodule for the worktree, checked out or not. */
  readonly submodules: boolean;
}

/** The commits of the gitlinks of a commit, by path. */
async function gitlinksOf(ask: Ask, commit: string): Promise<ReadonlyMap<string, string>> {
  const links = new Map<string, string>();
  for (const row of (await ask(['ls-tree', '-r', '-z', commit])).split('\0')) {
    const [, oid, path] = /^160000 commit (\S+)\t(.*)$/s.exec(row) ?? [];
    if (oid !== undefined && path !== undefined) links.set(path, oid);
  }
  return links;
}

/** Entries of a reflog that move a ref to a commit that was there before. */
const MOVED = /^(clone: |fetch\b|checkout: moving |reset: moving |branch: |(merge|pull)\b.*: Fast-forward$|(rebase|pull)\b[^:]*\((start|finish|abort)\): )/;
/** Entries of a remote-tracking branch that tell what the remote has. */
const FROM_REMOTE = /^(clone|fetch|pull|remote)\b|^update by push$/;
const TRACKING = 'refs/remotes/';

/**
 * Whether a repository holds a commit that no remote has and that `known` does not contain, also one that only a
 * reflog holds. A remote-tracking branch counts for the remote unless its reflog says that it got its commit another
 * way. A clone holds every tag of its upstream, and a reflog holds what a branch has left, so a commit that only they
 * hold counts when a reflog says that it was made here. Without the reflog of the clone nothing tells the two apart,
 * and the commit counts.
 */
async function hasOwnCommits(ask: Ask, known: readonly string[]): Promise<boolean> {
  // The newest entry of a ref comes first.
  const moves = (await ask(['log', '--walk-reflogs', '--all', '--format=%H%x00%gD%x00%gs'])).split('\n').flatMap((row) => {
    const [oid = '', selector = '', how = ''] = row.split('\0');
    return oid === '' ? [] : [{ oid, ref: selector.replace(/@\{[^}]*\}$/, ''), how }];
  });
  const tracking = new Map<string, boolean>();
  for (const { ref, how } of moves) if (ref.startsWith(TRACKING) && !tracking.has(ref)) tracking.set(ref, FROM_REMOTE.test(how));
  const own = [...tracking].flatMap(([ref, remote]) => (remote ? [] : [`--exclude=${ref.slice(TRACKING.length)}`]));
  const shared = moves.flatMap(({ oid, ref, how }) => (ref.startsWith(TRACKING) && FROM_REMOTE.test(how) ? [oid] : []));
  // --ignore-missing is for the commits after it: an unreadable HEAD fails.
  const settled = [...own, '--remotes', '--ignore-missing', ...new Set([...shared, ...known])];
  const outside = (await ask(['rev-list', '--all', '--reflog', 'HEAD', '--not', ...settled])).split('\n').filter((oid) => oid !== '');
  if (outside.length === 0) return false;
  if ((await ask(['rev-list', '--max-count=1', '--exclude=refs/tags/*', '--all', 'HEAD', '--not', '--tags', ...settled])) !== '') return true;
  if (!moves.some(({ how }) => how.startsWith('clone: '))) return true;
  const made = new Set(moves.filter(({ how }) => !MOVED.test(how)).map(({ oid }) => oid));
  return outside.some((oid) => made.has(oid));
}

/** A file changed in the worktree only, with the same mode, in the rows of `status --porcelain=v2 -z`. */
const EDITED = /^1 \.M N\.\.\. (\d{6}) \1 \1 \S+ \S+ (.*)$/s;
const INDEXED = /([^\0]*)\0 {2}ctime: (\d+):(\d+)\n {2}mtime: (\d+):(\d+)\n {2}dev: .*\n {2}uid: .*\n {2}size: (\d+)\t.*\n/g;

/**
 * Whether files that a status without filters calls changed are as Git last saw them. A file that went through a
 * filter of the user, such as Git LFS, never has the content that the index names, and in the second in which the
 * index was written Git compares the content. The times in the index are exact, so they decide.
 */
async function untouched(folder: string, paths: readonly string[], ask: Ask): Promise<boolean> {
  if (paths.length === 0) return true;
  const indexed = new Map<string, readonly bigint[]>();
  for (const [, path = '', ...numbers] of (await ask(['ls-files', '-z', '--debug'])).concat('\n').matchAll(INDEXED)) indexed.set(path, numbers.map(BigInt));
  for (const path of paths) {
    const info = await lstat(join(folder, path), { bigint: true });
    const [changed = 0n, changedNs = 0n, modified = 0n, modifiedNs = 0n, size = 0n] = indexed.get(path) ?? [];
    if (info.ctimeNs !== changed * 1_000_000_000n + changedNs || info.mtimeNs !== modified * 1_000_000_000n + modifiedNs || info.size !== size) return false;
  }
  return true;
}

/**
 * Looks for the folders of a checkout that hold something its patch against `base` does not: a repository that no
 * gitlink names, the files at a gitlink without a repository, and a submodule with changes or commits of its own.
 * A submodule that cannot be read counts as well. With `directory`, the Git directory of the checkout, the
 * repositories that Git keeps there for submodules count too, also those whose checkout or index entry is gone.
 * What comes after `NESTED_LIMIT` counts without a look.
 */
export async function nestedWork(globals: readonly string[], root: string, base: string, options: HostExecOptions, directory?: string): Promise<NestedWork> {
  const inside = insideOptions(options);
  const asking = (prefix: readonly string[], how: HostExecOptions = inside): Ask => async (args) => line((await hostGit([...prefix, ...args], how)).stdout.toString());
  const outer = asking(globals, { ...inside, env: { ...options.env, GIT_OPTIONAL_LOCKS: '0' } });
  let listed: Promise<ReadonlyMap<string, string>> | undefined;
  const recorded = (): Promise<ReadonlyMap<string, string>> => (listed ??= gitlinksOf(outer, base));
  /** The Git directories of the submodules that `look` asked about. */
  const asked = new Set<string>();
  let left = NESTED_LIMIT;

  const look = async (ask: Ask, checkout: string, links: ReadonlyMap<string, string>, { foreign, submodules }: Nested): Promise<string[]> => {
    const found = [...foreign];
    const known = [...new Set(links.values())];
    for (const { path } of submodules) {
      const folder = join(checkout, path);
      const settled = async (): Promise<boolean> => {
        if ((left -= 1) < 0) return false;
        const submodule = await submoduleAt(folder, globals);
        asked.add(submodule.directory);
        const child = asking(submodule.options);
        const status = (await child(['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'])).split('\0').filter((row) => row !== '');
        const head = status.map((row) => /^# branch\.oid ([0-9a-f]+)$/.exec(row)?.[1]).find((oid) => oid !== undefined);
        const changed = status.filter((row) => !row.startsWith('# ')).map((row) => EDITED.exec(row)?.[2]);
        if (head === undefined || changed.includes(undefined) || !(await untouched(folder, changed as string[], child)) || (await hasOwnCommits(child, known))) return false;
        const nested = await nestedRepositories(folder, child);
        if (nested.hides) return false;
        // The gitlinks of a deeper level count when the base records the commit that names them.
        const before = links.get(path) ?? (known.includes(head) ? head : undefined);
        const deeper = nested.submodules.length === 0 || before === undefined ? new Map<string, string>() : await gitlinksOf(child, before).catch(() => new Map<string, string>());
        return (await look(child, folder, deeper, nested)).length === 0;
      };
      if (!(await settled().catch(() => false))) found.push(path);
    }
    return found;
  };

  const nested = await nestedRepositories(root, outer);
  const notCollected = new Set(await look(outer, root, nested.submodules.length === 0 ? new Map() : await recorded(), nested));
  /** `folder` is `modules`, a folder on the way to a repository in it, or such a repository. A link is none of them. */
  const visit = async (folder: string, name: string): Promise<void> => {
    if ((await lstat(folder).catch(() => undefined))?.isDirectory() !== true) return void notCollected.add(folder);
    if (await exists(join(folder, 'HEAD'))) {
      const own = async (): Promise<boolean> => hasOwnCommits(asking([`--git-dir=${folder}`, `--work-tree=${folder}`, ...attributesOf(globals)]), [...(await recorded()).values()]);
      if (!asked.has(await realpath(folder)) && (await own().catch(() => true))) notCollected.add(name === '' ? folder : name);
      if (await exists(join(folder, 'modules'))) await visit(join(folder, 'modules'), `${name}/modules`);
      return;
    }
    const names: string[] = [];
    try {
      for await (const entry of await opendir(folder)) {
        if ((left -= 1) < 0) return void notCollected.add(folder);
        if (entry.isDirectory() || entry.name !== '.DS_Store') names.push(entry.name);
      }
    } catch {
      notCollected.add(folder);
    }
    for (const entry of names) await visit(join(folder, entry), name === '' ? entry : `${name}/${entry}`);
  };
  const modules = directory === undefined ? undefined : join(directory, 'modules');
  const kept = modules !== undefined && (await exists(modules));
  if (kept) await visit(modules, '');
  return { notCollected: [...notCollected].sort(), submodules: nested.submodules.length > 0 || kept };
}

/** What the user reads about the folders of `NestedWork.notCollected`; `worktree` is the one that stays because of them. */
export const notCollectedText = (paths: readonly string[], worktree?: string): string =>
  `not collected: nested repository: ${paths.slice(0, 10).map((path) => JSON.stringify(path)).join(', ')}${paths.length > 10 ? ' and more' : ''}. For a submodule, run git status in it: when that shows no change, a filter of yours, such as Git LFS, changed its files, and the app sees it as clean after that. Else push its commits, or use git clone --mirror on its Git directory to a place outside the worktree and verify the saved commits. Move a nested folder out only when it has its own .git directory; or remove that .git directory so its files count as the work of the agent${worktree === undefined ? '' : `. The worktree stays; when its work is safe, remove it with git worktree remove --force ${JSON.stringify(worktree)} in the repository`}`;
