import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { within } from '../../isolation/gitSettings';
import { GuardedGit, type GitExec } from './guardedGit';

/**
 * What an agent can change in the shared repository from its worktree and that makes the user's own git run its
 * program later, or moves the user's branches (0040 section 17): the configuration files, the hooks directory,
 * `info/attributes`, the targets of `core.hooksPath` and `core.attributesFile`, and the refs, plus the user-level
 * Claude files a reviewer would load.
 */

export interface RepoSnapshot {
  readonly commonDir: string;
  /** The main checkout, which the paths in `places` are relative to. */
  readonly checkout?: string;
  readonly configHash: string;
  /** The hooks directory and the targets of `core.hooksPath`. */
  readonly hooksHash: string;
  /** `info/attributes` and the targets of `core.attributesFile`. */
  readonly infoAttributesHash: string;
  /** The files behind these three hashes; a snapshot of another version can have none. */
  readonly places?: Readonly<Partial<Record<ArmedKind, Places>>>;
  /** `refs/heads/*`, `refs/tags/*` and `refs/replace/*` tips (a replace ref changes what the user's git shows for an object); the branches and refs the app creates for agents are left out. */
  readonly refs: Readonly<Record<string, string>>;
  readonly userConfigHash: string;
}

export interface RefChange {
  readonly ref: string;
  readonly change: 'created' | 'moved' | 'deleted';
  readonly old?: string;
  readonly new?: string;
}

/** The hashes whose change arms the user's git, by the name that a reason gives them. */
const ARMED = { config: 'configHash', hooks: 'hooksHash', attributes: 'infoAttributesHash' } as const;
type ArmedKind = keyof typeof ARMED;

/**
 * The hash of each file by its path, relative to the main checkout where it lies there, with an `x` before the hash of
 * an executable file. A file that is as the commit of the main checkout holds it has `=`, its mode and its object id.
 */
type Places = Readonly<Record<string, string>>;

export interface SnapshotDifference {
  /** Which of `config`, `hooks`, `attributes` changed, or `commondir`. */
  readonly armed: readonly string[];
  /** The files of `armed` that changed. */
  readonly armedFiles: readonly string[];
  /** The content hash now held by each name in `armed`, so a second change of the same kind is told apart from the first. */
  readonly armedContent: Readonly<Record<string, string>>;
  /** Why the app cannot ask Git about the repository; `armed` then holds what the files alone show. */
  readonly unreadable?: string;
  readonly refs: readonly RefChange[];
  /** Hooks, attributes and included files that the new commits of `refs` change. */
  readonly committedFiles: readonly string[];
  /** Hooks, attributes and included files that a checkout in the main checkout changed: they are as its commit holds them. */
  readonly checkedOutFiles: readonly string[];
  readonly userConfigChanged: boolean;
  /** The user-level content hash now, set when `userConfigChanged`. */
  readonly userConfigContent: string | undefined;
}

/**
 * The version of every hash of a snapshot. It goes up when one of them counts other things, such as another list of
 * user-level files, or counts in another way, so that a saved hash of an earlier version does not read as a change.
 */
const VERSION = 'v3:';
const HASHES = ['configHash', 'hooksHash', 'infoAttributesHash', 'userConfigHash'] as const;

/** A saved snapshot with the hashes of `current` in the place of those of another version. */
export function inThisVersion<T extends RepoSnapshot>(saved: T, current: RepoSnapshot): T {
  const older = HASHES.filter((name) => !saved[name].startsWith(VERSION));
  if (older.length === 0) return saved;
  const places = Object.entries(ARMED).filter(([, hash]) => older.includes(hash)).map(([name]) => [name, current.places?.[name as ArmedKind]]);
  return { ...saved, ...(current.checkout === undefined ? {} : { checkout: current.checkout }), ...Object.fromEntries(older.map((name) => [name, current[name]])), places: { ...saved.places, ...Object.fromEntries(places) } };
}

const sha256 = (parts: Iterable<string | Buffer>): string => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part).update('\0');
  return hash.digest('hex');
};

export interface WalkLimits {
  /** The bytes of one file that is read, and of all of them. */
  readonly file: number;
  readonly bytes: number;
  /** The entries whose content is read, and the entries that are looked at. */
  readonly entries: number;
  readonly last: number;
}

const USER_LIMITS: WalkLimits = { file: 8 * 1024 * 1024, bytes: 64 * 1024 * 1024, entries: 20_000, last: 60_000 };
const REPO_LIMITS: WalkLimits = { file: 8 * 1024 * 1024, bytes: 16 * 1024 * 1024, entries: 2_000, last: 20_000 };

/** What a commit holds at a path: a folder by its names, or a file, link or submodule. */
export type Held = ReadonlyMap<string, Held> | { readonly mode: string; readonly oid: string };

/** The commit that the files of the main checkout are compared with. */
export interface CheckedOut {
  at(path: string): Promise<Held | undefined>;
}

/** The files of one hash that a snapshot lists; the hash covers the ones after them too. */
const PLACES = 500;
const LINK = '120000';

interface Walk {
  entries: number;
  bytes: number;
  readonly limits: WalkLimits;
  /** Set for the files of a repository. */
  readonly checkedOut: CheckedOut | undefined;
  readonly places: Map<string, string>;
  /** Real paths of the directories being walked, so a link back into the walk ends it. */
  readonly open: Set<string>;
}

/** Lists a file and gives its hash back. */
function counted(walk: Walk, path: string, hash: string, executable = false): string {
  if (walk.places.size < PLACES) walk.places.set(path, executable ? `x${hash}` : hash);
  return hash;
}

/** What is not read counts by its mode, size and times. An agent cannot set `ctime`, and a copy changes it, so what can be read counts by its content alone. */
const unread = (info: Stats): string => sha256(['unread', ...[info.mode, info.size, info.mtimeMs, info.ctimeMs].map(String)]);

/** The object id that Git gives to a file with this content. */
const blobId = (content: Buffer, length: number): string => createHash(length === 64 ? 'sha256' : 'sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

/** The object id of a file or link when the commit of the main checkout holds it with this mode and content. */
async function heldAs(walk: Walk, path: string, mode: string, content: Buffer): Promise<string | undefined> {
  const held = await walk.checkedOut?.at(path);
  return held !== undefined && 'oid' in held && held.mode === mode && held.oid === blobId(content, held.oid.length) ? held.oid : undefined;
}

/** The place that a path leads to, also when nothing is there, and the links on the way. */
async function wayOf(path: string): Promise<{ readonly place: string; readonly links: readonly { readonly path: string; readonly to: string }[] }> {
  const links: { path: string; to: string }[] = [];
  const left = path.split('/');
  let at = '/';
  while (left.length > 0 && links.length < 40) {
    const next = join(at, left.shift()!);
    const to = await readlink(next).catch(() => undefined);
    if (to === undefined) at = next;
    else {
      links.push({ path: next, to });
      left.unshift(...to.split('/'));
      if (isAbsolute(to)) at = '/';
    }
  }
  return { place: at, links };
}

/**
 * The hash of a file or directory by content, following links (skill installers and dotfile setups link user-level
 * files, and a link in the hooks directory runs the file it points to), or undefined when nothing there counts.
 *
 * A file of the main checkout counts only where it differs from the commit that is checked out, so a checkout, a pull
 * or a merge changes nothing here. A link that is not the one of the commit counts by the place that it leads to.
 */
async function hashFollowing(path: string, walk: Walk): Promise<string | undefined> {
  const real = await realpath(path).catch(() => undefined);
  if (walk.checkedOut === undefined || real === path) return real === undefined ? undefined : hashReal(real, walk);
  const { place, links } = await wayOf(path);
  const gone = async (): Promise<string | undefined> => ((await walk.checkedOut!.at(place)) === undefined ? undefined : counted(walk, place, 'missing'));
  const content = await (real === undefined ? gone() : hashReal(real, walk));
  for (const link of links) {
    if ((await heldAs(walk, link.path, LINK, Buffer.from(link.to))) !== undefined) continue;
    counted(walk, path, sha256(['link', place]), real !== undefined);
    return sha256(['link', place, content ?? '']);
  }
  return content;
}

/**
 * The same for a path without links. Past the limits, and without the right to read it, a file or directory is
 * `unread`. The files of a directory come before its directories: Git starts only the hooks that lie in the hooks
 * directory itself.
 */
async function hashReal(real: string, walk: Walk): Promise<string | undefined> {
  const { limits } = walk;
  const info = await stat(real).catch(() => undefined);
  if (info === undefined) return undefined;
  if (info.isDirectory()) {
    if (walk.open.has(real)) return 'loop';
    const found = await readdir(real, { withFileTypes: true }).catch(() => undefined);
    if (found === undefined) return counted(walk, real, unread(info));
    const names = [false, true].flatMap((directories) => found.filter((entry) => entry.isDirectory() === directories).map((entry) => entry.name).sort());
    const held = await walk.checkedOut?.at(real);
    const missing = new Set(held instanceof Map ? (held.keys() as Iterable<string>) : []);
    for (const name of names) missing.delete(name);
    walk.open.add(real);
    const parts: string[] = [];
    for (const name of [...missing, ...names]) {
      if (++walk.entries > limits.last) {
        parts.push(counted(walk, real, unread(info)));
        break;
      }
      const hash = missing.has(name) ? counted(walk, join(real, name), 'missing') : await hashFollowing(join(real, name), walk);
      if (hash !== undefined) parts.push(name, hash);
    }
    walk.open.delete(real);
    return parts.length === 0 ? undefined : sha256(['dir', ...parts]);
  }
  if (!info.isFile()) return counted(walk, real, sha256(['other', String(info.mode)]));
  const executable = (info.mode & 0o111) !== 0;
  if (walk.entries > limits.entries || info.size > limits.file || walk.bytes + info.size > limits.bytes) return counted(walk, real, unread(info), executable);
  const content = await readFile(real).catch(() => undefined);
  if (content === undefined) return counted(walk, real, unread(info), executable);
  walk.bytes += info.size;
  const mode = executable ? '100755' : '100644';
  const oid = await heldAs(walk, real, mode, content);
  if (oid === undefined) return counted(walk, real, sha256(['file', executable ? 'x' : '-', content]), executable);
  counted(walk, real, `=${mode} ${oid}`);
  return undefined;
}

const NO_CHECKOUT: CheckedOut = { at: async () => undefined };

export async function countFiles(paths: readonly string[], limits: WalkLimits, checkedOut?: CheckedOut): Promise<{ readonly hash: string; readonly places: ReadonlyMap<string, string> }> {
  const parts: string[] = [];
  const places = new Map<string, string>();
  for (const path of paths) {
    const hash = await hashFollowing(path, { entries: 0, bytes: 0, limits, checkedOut, places, open: new Set() });
    if (hash !== undefined) parts.push(path, hash);
  }
  return { hash: VERSION + sha256(parts), places };
}

/** Git reads the parents of a commit from the commit graph without a check, and an agent can write that file. */
const NO_COMMIT_GRAPH = ['-c', 'core.commitGraph=false'] as const;

/**
 * The commit of the main checkout, read when the first file of the checkout is compared. An agent with access to the
 * Git directory can point HEAD at a commit of its own, so the commit is the newest one of HEAD's line that a branch or
 * tag of the user holds; a move of those is `repo.ref_moved`. Without such a commit every file counts by its content.
 */
function filesOfHead(git: GuardedGit, root: string): CheckedOut {
  const commit = async (): Promise<string> => {
    const head = (await git.text(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    const outside = (await git.text([...NO_COMMIT_GRAPH, 'rev-list', '--first-parent', '--parents', head, '--not', '--exclude=agide/*', '--branches', '--tags'])).trim();
    // The last row is the oldest commit of the line that no ref holds, followed by its parents.
    return outside === '' ? head : (outside.split('\n').at(-1)!.split(' ')[1] ?? '');
  };
  const read = async (): Promise<Held> => {
    const tree = new Map<string, Held>();
    for (const row of (await git.text(['ls-tree', '-r', '-z', '--full-tree', await commit()])).split('\0')) {
      const [, mode, oid, path] = /^(\d+) \S+ (\S+)\t(.*)$/s.exec(row) ?? [];
      if (mode === undefined || oid === undefined || path === undefined) continue;
      const names = path.split('/');
      const name = names.pop()!;
      let folder = tree;
      for (const step of names) {
        const next = (folder.get(step) as Map<string, Held> | undefined) ?? new Map<string, Held>();
        folder.set(step, next);
        folder = next;
      }
      folder.set(name, { mode, oid });
    }
    return tree;
  };
  let files: Promise<Held> | undefined;
  return {
    at: async (path) => {
      if (!within(root, path) || within(git.gitDir, path)) return undefined;
      let held: Held | undefined = await (files ??= read().catch(() => new Map<string, Held>()));
      for (const name of relative(root, path).split('/')) if (name !== '') held = held instanceof Map ? (held as ReadonlyMap<string, Held>).get(name) : undefined;
      return held;
    },
  };
}

interface Setting {
  readonly scope: string;
  /** The file that holds the setting. */
  readonly file: string;
  readonly key: string;
  readonly value: string;
}

/** The settings that Git lists, without those of the command line and the environment. */
async function settingsOf(git: GuardedGit, source: readonly string[]): Promise<Setting[]> {
  const cells = (await git.text(['config', ...source, '--show-origin', '--show-scope', '--null', '--list'])).split('\0');
  const settings: Setting[] = [];
  for (let i = 0; i + 2 < cells.length; i += 3) {
    const [scope, origin, entry] = cells.slice(i, i + 3) as [string, string, string];
    const at = entry.indexOf('\n');
    if (origin.startsWith('file:') && at >= 0) settings.push({ scope, file: resolve(origin.slice(5)), key: entry.slice(0, at), value: entry.slice(at + 1) });
  }
  return settings;
}

/**
 * The configuration files of linked worktrees that count. Git gives each worktree that it adds a copy of the file of
 * the main worktree without `core.bare` and `core.worktree`, so a file with the same settings changes nothing.
 */
async function worktreeConfigs(git: GuardedGit): Promise<string[]> {
  const folder = join(git.gitDir, 'worktrees');
  const names = (await readdir(folder).catch(() => [] as string[])).sort();
  // The worktrees of a sparse checkout have equal copies, so Git is asked once for a content.
  const lists = new Map<string, Promise<string[] | undefined>>();
  const listed = async (path: string): Promise<string[] | undefined> => {
    if (!(await stat(path).then((info) => info.isFile(), () => false))) return undefined;
    const content = await readFile(path, 'latin1').catch(() => undefined);
    if (content === undefined) return undefined;
    const list = lists.get(content) ?? git.text(['config', '--file', path, '--null', '--list']).then((text) => text.split('\0'), () => undefined);
    lists.set(content, list);
    return list;
  };
  let main: Promise<string[] | undefined> | undefined;
  const counts: string[] = [];
  for (const path of names.map((name) => join(folder, name, 'config.worktree'))) {
    if (await lstat(path).then(() => false, () => true)) continue;
    const copy = (await (main ??= listed(join(git.gitDir, 'config.worktree'))))?.filter((setting) => !/^core\.(bare|worktree)(\n|$)/.test(setting));
    if (copy === undefined || (await listed(path))?.join('\0') !== copy.join('\0')) counts.push(path);
  }
  return counts;
}

interface RepoPaths {
  /** The main checkout. */
  readonly checkout: string;
  readonly config: readonly string[];
  readonly hooks: readonly string[];
  readonly attributes: readonly string[];
}

/**
 * The files that a snapshot counts besides the ones with a fixed place. A setting belongs to the repository when Git
 * reads it there or when its file lies in the repository, and so does the target of a setting of the user that lies in
 * the repository. An include counts with everything that it names, also while its condition does not hold: a checkout
 * of another branch changes the condition and nothing else.
 */
async function repositoryPaths(git: GuardedGit): Promise<RepoPaths> {
  const worktrees = (await git.text(['worktree', 'list', '--porcelain', '-z'])).split('\0').filter((cell) => cell.startsWith('worktree ')).map((cell) => cell.slice(9));
  const roots = await Promise.all([git.gitDir, ...worktrees].map((path) => realpath(path).catch(() => resolve(path))));
  const inRepository = async (path: string): Promise<boolean> => {
    const real = await realpath(path).catch(() => path);
    return roots.some((root) => within(root, real));
  };
  const target = (value: string, from: string): string => (value.startsWith('~/') ? join(homedir(), value.slice(2)) : resolve(from, value));

  const own: Setting[] = [];
  const ofUser: Setting[] = [];
  for (const setting of await settingsOf(git, ['--includes'])) (['local', 'worktree'].includes(setting.scope) || (await inRepository(setting.file)) ? own : ofUser).push(setting);
  // The path that Git lists for the main worktree of a submodule is its Git directory.
  const worktree = own.findLast(({ key }) => key === 'core.worktree')?.value;
  const checkout = worktree === undefined ? (worktrees[0] ?? git.gitDir) : resolve(git.gitDir, worktree);

  const config = new Set(own.map(({ file }) => file));
  for (const { file, key, value } of own) {
    const included = target(value, dirname(file));
    if (!/^(include|includeif\..*)\.path$/s.test(key) || config.has(included)) continue;
    config.add(included);
    if (await stat(included).then((info) => info.isFile(), () => false)) own.push(...(await settingsOf(git, ['--file', included]).catch(() => [])));
  }
  const targets = async (name: string): Promise<string[]> => {
    const named = (settings: readonly Setting[]): string[] => settings.filter(({ key, value }) => key === name && value !== '').map(({ value }) => target(value, checkout));
    const paths = new Set(named(own));
    for (const path of named(ofUser)) if (await inRepository(path)) paths.add(path);
    return [...paths].sort();
  };
  return { checkout, config: [...config].sort(), hooks: await targets('core.hookspath'), attributes: await targets('core.attributesfile') };
}

const AGENT_REF = /^refs\/heads\/agide\//;

export interface SnapshotInput {
  readonly commonDir: string;
  readonly userConfigPaths: readonly string[];
  readonly exec?: GitExec;
}

const gitOf = ({ commonDir, exec }: SnapshotInput): Promise<GuardedGit> => GuardedGit.open(commonDir, { ...(exec === undefined ? {} : { exec }) });

export const takeSnapshot = async (input: SnapshotInput): Promise<RepoSnapshot> => (await readRepository(input)).snapshot;

/** The snapshot, and the files and folders of the main checkout that it counts, which a commit can change. */
export async function readRepository(input: SnapshotInput): Promise<{ readonly snapshot: RepoSnapshot; readonly tracked: readonly string[] }> {
  const { commonDir } = input;
  const git = await gitOf(input);
  const { checkout, ...paths } = await repositoryPaths(git);
  const root = await realpath(checkout).catch(() => checkout);
  // A bare repository, and one with a separate Git directory and no core.worktree, has no main checkout that Git names.
  const checkedOut = within(commonDir, root) ? undefined : filesOfHead(git, root);
  const count = async (files: readonly string[]): Promise<{ readonly hash: string; readonly places: Places }> => {
    const { hash, places } = await countFiles(files, REPO_LIMITS, checkedOut ?? NO_CHECKOUT);
    return { hash, places: Object.fromEntries([...places].map(([path, value]) => [within(root, path) ? relative(root, path) : path, value])) };
  };
  const config = await count([join(commonDir, 'config'), join(commonDir, 'config.worktree'), ...(await worktreeConfigs(git)), ...paths.config]);
  const hooks = await count([join(commonDir, 'hooks'), ...paths.hooks]);
  const attributes = await count([join(commonDir, 'info', 'attributes'), ...paths.attributes]);
  // The branches come last: one that moved while the files were compared with its commit shows as moved.
  const listing = await git.latin1(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags', 'refs/replace']);
  const refs: Record<string, string> = {};
  for (const line of listing.split('\n')) {
    const [ref, oid] = line.split('\0');
    if (ref !== undefined && oid !== undefined && !AGENT_REF.test(ref)) refs[ref] = oid;
  }
  const tracked = new Set<string>();
  if (checkedOut !== undefined) {
    const inCheckout = (path: string): boolean => within(root, path) && !within(commonDir, path);
    for (const path of Object.values(paths).flat()) {
      const { place, links } = await wayOf(path);
      for (const step of [place, ...links.map((link) => link.path)]) if (inCheckout(step)) tracked.add(relative(root, step) || '.');
    }
    // A link in the hooks directory leads to files outside those folders.
    for (const { places } of [config, hooks, attributes]) for (const path of Object.keys(places)) if (inCheckout(resolve(root, path))) tracked.add(relative(root, resolve(root, path)));
  }
  const snapshot: RepoSnapshot = {
    commonDir,
    checkout: root,
    configHash: config.hash,
    hooksHash: hooks.hash,
    infoAttributesHash: attributes.hash,
    places: { config: config.places, hooks: hooks.places, attributes: attributes.places },
    refs,
    userConfigHash: (await countFiles(input.userConfigPaths, USER_LIMITS)).hash,
  };
  return { snapshot, tracked: [...tracked].sort() };
}

const USER_REF = /^refs\/(heads|tags)\//;

/**
 * The files of `tracked` that the commits of moved and new branches and tags change, compared with the commits that the
 * refs of the saved snapshot hold. A commit of a ref makes its hooks count as checked out (`filesOfHead`), so the reason
 * about the ref names them. Each new commit counts, not only the last one, since HEAD can name any of them. When Git
 * cannot tell, all of `tracked` counts.
 */
export async function filesOfNewCommits(input: SnapshotInput, before: RepoSnapshot['refs'], changes: readonly RefChange[], tracked: readonly string[]): Promise<readonly string[]> {
  const tips = changes.flatMap((change) => (change.new !== undefined && USER_REF.test(change.ref) ? [change.new] : []));
  if (tips.length === 0 || tracked.length === 0) return [];
  const held = Object.entries(before).flatMap(([ref, oid]) => (USER_REF.test(ref) ? [oid] : []));
  const git = await gitOf(input);
  // `--ignore-missing` counts for the commits after it: a commit of the saved snapshot can be gone, a missing new one is an error.
  const log = ['--literal-pathspecs', ...NO_COMMIT_GRAPH, '-c', 'log.showRoot=true', 'log', '--format=', '--name-only', '-z', '--full-history', '--diff-merges=first-parent', ...new Set(tips), '--ignore-missing', '--not', ...new Set(held), '--', ...tracked];
  const names = await git.text(log).then((text) => text.split('\0').filter((name) => name.trim() !== ''), () => tracked);
  return first([...new Set(names)].sort(), isHook);
}

/** The hooks that Git starts by the name of a file (githooks). */
const HOOK_NAMES = new Set(
  'applypatch-msg commit-msg fsmonitor-watchman p4-changelist p4-post-changelist p4-pre-submit p4-prepare-changelist post-applypatch post-checkout post-commit post-index-change post-merge post-receive post-rewrite post-update pre-applypatch pre-auto-gc pre-commit pre-merge-commit pre-push pre-rebase pre-receive prepare-commit-msg proc-receive push-to-checkout reference-transaction sendemail-validate update'.split(' '),
);

const isHook = (path: string): boolean => HOOK_NAMES.has(basename(path));

/** Puts some entries of a list to its front: a reason and an alert name the first ones only, and anybody can make many. */
const first = <T>(list: readonly T[], matters: (entry: T) => boolean): T[] => [...list.filter(matters), ...list.filter((entry) => !matters(entry))];

const UNCHANGED: SnapshotDifference = { armed: [], armedFiles: [], armedContent: {}, refs: [], committedFiles: [], checkedOutFiles: [], userConfigChanged: false, userConfigContent: undefined };

/**
 * The difference of a repository whose Git directory holds a `commondir` file: Git reads another repository through it,
 * with the programs that one names. The app refuses each Git call there, so nothing else is compared.
 */
export async function redirected(commonDir: string): Promise<SnapshotDifference | undefined> {
  const file = join(commonDir, 'commondir');
  return (await lstat(file).then(() => true, () => false)) ? { ...UNCHANGED, armed: ['commondir'], armedFiles: [file] } : undefined;
}

/** The files with a fixed place in a Git directory, by the hash that counts them. No checkout changes them. */
const GIT_FILES: Readonly<Record<ArmedKind, readonly string[]>> = { config: ['config', 'config.worktree'], hooks: ['hooks'], attributes: [join('info', 'attributes')] };

/**
 * What the files of a repository show without Git, for a comparison that failed: a changed configuration can be the
 * cause, and Git itself reads some of those that the app refuses. The files of the Git directory and the configuration
 * files of the saved snapshot are compared with it, or nothing is when it does not list them.
 */
export async function compareFiles(before: RepoSnapshot): Promise<SnapshotDifference | undefined> {
  const { commonDir, checkout } = before;
  if (checkout === undefined) return undefined;
  const armed: string[] = [];
  const armedFiles: string[] = [];
  const armedContent: Record<string, string> = {};
  for (const [name, fixed] of Object.entries(GIT_FILES) as [ArmedKind, readonly string[]][]) {
    const saved = before.places?.[name];
    if (saved === undefined || !before[ARMED[name]].startsWith(VERSION)) continue;
    const all = Object.keys(saved).length < PLACES;
    const counts = (path: string): boolean => (name === 'config' || within(commonDir, resolve(checkout, path))) && (all || path in saved);
    const nameOf = (path: string): string => (within(checkout, path) ? relative(checkout, path) : path);
    const heldBefore: CheckedOut = {
      at: async (path) => {
        const [, mode, oid] = /^=(\S+) (\S+)$/.exec(saved[nameOf(path)] ?? '') ?? [];
        return mode === undefined || oid === undefined ? undefined : { mode, oid };
      },
    };
    const listed = Object.keys(saved).filter(counts).map((path) => resolve(checkout, path));
    const { places } = await countFiles([...new Set([...fixed.map((path) => join(commonDir, path)), ...listed])], REPO_LIMITS, heldBefore);
    const now = new Map([...places].map(([path, value]) => [nameOf(path), value]));
    const changed = [...new Set([...Object.keys(saved), ...now.keys()])].filter((path) => counts(path) && (now.get(path) ?? 'missing') !== (saved[path] ?? 'missing')).sort();
    if (changed.length === 0) continue;
    armed.push(name);
    armedFiles.push(...changed);
    armedContent[name] = sha256(changed.flatMap((path) => [path, now.get(path) ?? 'missing']));
  }
  return armed.length === 0 ? undefined : { ...UNCHANGED, armed, armedFiles: first(armedFiles, isHook), armedContent };
}

export function compareSnapshots(before: RepoSnapshot, after: RepoSnapshot): SnapshotDifference {
  const armed: string[] = [];
  const armedFiles: string[] = [];
  /** The hooks among them that Git starts. */
  const started = new Set<string>();
  const checkedOutFiles: string[] = [];
  const armedContent: Record<string, string> = {};
  for (const [name, hash] of Object.entries(ARMED) as [ArmedKind, (typeof ARMED)[ArmedKind]][]) {
    const lists = [before.places?.[name], after.places?.[name]];
    const [was, now] = lists.map((places) => places ?? {}) as [Places, Places];
    const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((path) => was[path] !== now[path]).sort();
    // A file that is gone is as the commit holds it when it was so before.
    const checkedOut = (path: string): boolean => (now[path] ?? was[path])!.startsWith('=');
    checkedOutFiles.push(...changed.filter(checkedOut));
    const edited = changed.filter((path) => !checkedOut(path));
    // The hash also changes when the user commits or drops an edit of their own; complete lists tell that apart.
    const complete = lists.every((places) => places !== undefined && Object.keys(places).length < PLACES);
    if (before[hash] === after[hash] || (complete && edited.length === 0)) continue;
    armed.push(name);
    armedFiles.push(...edited);
    if (name === 'hooks') for (const path of edited) if (isHook(path) && now[path]?.startsWith('x') === true) started.add(path);
    armedContent[name] = after[hash];
  }
  const refs: RefChange[] = [];
  for (const ref of [...new Set([...Object.keys(before.refs), ...Object.keys(after.refs)])].sort()) {
    const old = before.refs[ref];
    const now = after.refs[ref];
    if (old === now) continue;
    if (old === undefined) refs.push({ ref, change: 'created', new: now! });
    else if (now === undefined) refs.push({ ref, change: 'deleted', old });
    else refs.push({ ref, change: 'moved', old, new: now });
  }
  const userConfigChanged = before.userConfigHash !== after.userConfigHash;
  return { armed, armedFiles: first(armedFiles, (path) => started.has(path)), armedContent, refs: first(refs, ({ change }) => change !== 'created'), committedFiles: [], checkedOutFiles, userConfigChanged, userConfigContent: userConfigChanged ? after.userConfigHash : undefined };
}
