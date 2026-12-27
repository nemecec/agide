import { isAbsolute, relative } from 'node:path';

/** One line of `git config --list`: the key has a lower-case section and variable, the scope says which file gave it. */
export interface ConfigEntry {
  readonly scope: string;
  readonly key: string;
  readonly value: string;
  /** `file:<path>`, relative to the directory of the call, or another source. */
  readonly origin?: string;
  /** The file of the user that gave the entry, when it counts as the repository's because of its place. */
  readonly misplaced?: string;
}

type Setting = readonly [key: string, value: string];

/** The settings of every call. A gitlink is compared by its commit only, so Git starts nothing inside a submodule. */
const FIXED: readonly Setting[] = [
  ['core.fsmonitor', 'false'],
  ['core.alternateRefsCommand', 'true'],
  ['core.pager', 'cat'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['log.showSignature', 'false'],
  ['merge.verifySignatures', 'false'],
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
  ['submodule.recurse', 'false'],
  ['fetch.recurseSubmodules', 'false'],
  ['diff.ignoreSubmodules', 'dirty'],
  ['diff.submodule', 'short'],
  ['status.submoduleSummary', 'false'],
];

const DRIVERS = /^(filter\..*\.(clean|smudge|process|required)|merge\..*\.driver|diff\..*\.(command|textconv))$/s;
const LFS_PROGRAMS = /^lfs\.(extension\.|customtransfer\.|.*standalonetransferagent$)/s;
/** The keys that make a repository a partial clone. */
export const PARTIAL_CLONE = /^(remote\..*\.(promisor|partialclonefilter)|extensions\.partialclone)$/s;
/** Keys that make a fetch read an address of the repository, or switch off a check of what a credential helper gets, with what Git does without them. */
const FETCH_DEFAULTS: readonly (readonly [key: RegExp, standard: string])[] = [
  [/^fetch\.(bundleuri|uriprotocols)$/, ''],
  [/^credential\.(.*\.)?(protectprotocol|sanitizeprompt)$/s, 'true'],
];
/** A file that Git reads at a fetch and quotes in its messages. Git reads every value of the key, so none can replace the one of the repository. */
const SKIP_LIST = 'fetch.fsck.skiplist';

/** `http` keys that only tune a transfer, choose the TLS library, or belong to a server. */
const HTTP_HARMLESS = new Set([
  ...['postbuffer', 'version', 'lowspeedlimit', 'lowspeedtime', 'maxrequests', 'minsessions', 'noepsv', 'keepaliveidle', 'keepaliveinterval', 'keepalivecount', 'maxretries', 'retryafter', 'maxretrytime'],
  ...['sslbackend', 'getanyfile', 'uploadpack', 'receivepack', 'uploadarchive'],
]);
const HTTP_LISTS = new Set(['extraheader', 'curloptresolve']);
/**
 * What Git does without the key, for the `http` keys that send something, trust something or name a file. For the
 * keys that name a certificate, a key or a bundle no value means "not set": the empty name fails the transfer.
 */
const HTTP_DEFAULTS = new Map([
  ['cookiefile', ''],
  ['delegation', 'none'],
  ['emptyauth', 'auto'],
  ['followredirects', 'initial'],
  ['pinnedpubkey', ''],
  ['proactiveauth', 'none'],
  ['proxyauthmethod', 'anyauth'],
  ['proxysslcainfo', ''],
  ['proxysslcert', ''],
  ['proxysslcertpasswordprotected', 'false'],
  ['proxysslkey', ''],
  ['savecookies', 'false'],
  ['schannelcheckrevoke', 'true'],
  ['schannelusesslcainfo', 'false'],
  ['sslcainfo', ''],
  ['sslcapath', ''],
  ['sslcert', ''],
  ['sslcertpasswordprotected', 'false'],
  ['sslcerttype', 'PEM'],
  ['sslcipherlist', ''],
  ['sslkey', ''],
  ['sslkeytype', 'PEM'],
  ['ssltry', 'false'],
  ['sslverify', 'true'],
  ['sslversion', ''],
]);

/** The proxy that Git takes from the environment for an https remote when no configuration names one. */
const environmentProxy = (env: NodeJS.ProcessEnv): string => env['https_proxy'] ?? env['HTTPS_PROXY'] ?? env['all_proxy'] ?? env['ALL_PROXY'] ?? '';
const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export const within = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path));
};

export function atLeast(version: string, major: number, minor: number): boolean {
  const [first = 0, second = 0] = version.split('.').map(Number);
  return first > major || (first === major && second >= minor);
}

export function splitGitArgs(args: readonly string[]): [globals: string[], command: string[]] {
  let at = 0;
  while (at < args.length && args[at]!.startsWith('-')) at += ['-C', '-c', '--attr-source', '--git-dir', '--work-tree'].includes(args[at]!) ? 2 : 1;
  return [args.slice(0, at), args.slice(at)];
}

const OF_ANOTHER_CALL =
  /^GIT_(CONFIG(_(COUNT|KEY_.*|VALUE_.*|PARAMETERS))?|DIR|WORK_TREE|IMPLICIT_WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|INTERNAL_SUPER_PREFIX|SHALLOW_FILE|ATTR_SOURCE|(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS|EXEC_PATH|PROXY_COMMAND|EXTERNAL_DIFF)$/s;

/**
 * The environment without the variables that name a repository, a setting or a program in place of the call. Git sets
 * most of them for its own children, so an app that starts from a hook or an alias has them; an index stays when the
 * caller names it. Every commit is read as it is: a replacement ref or a graft of the repository could show other
 * files or parents.
 */
export const cleanGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(env).filter(([key, value]) => !OF_ANOTHER_CALL.test(key) && (key !== 'GIT_INDEX_FILE' || value !== process.env['GIT_INDEX_FILE']))),
  GIT_NO_REPLACE_OBJECTS: '1',
  // No file can have this name; Git reads /dev/null itself as a graft file and prints a hint about it.
  GIT_GRAFT_FILE: '/dev/null/none',
});

/** Reads `git config --show-scope --show-origin --null --list`. */
export function parseGitConfig(listing: Buffer): ConfigEntry[] {
  const cells = listing.toString('latin1').split('\0');
  const text = (cell: string): string => Buffer.from(cell, 'latin1').toString('utf8');
  const entries: ConfigEntry[] = [];
  for (let i = 0; i + 2 < cells.length; i += 3) {
    const cell = cells[i + 2]!;
    const at = cell.indexOf('\n');
    const name = at < 0 ? cell : cell.slice(0, at);
    const key = text(name);
    if (Buffer.from(key, 'utf8').toString('latin1') !== name) throw new Error('Repository configuration key is not valid UTF-8; remove the invalid key before using Git.');
    entries.push({ scope: cells[i]!, key, value: at < 0 ? 'true' : text(cell.slice(at + 1)), origin: text(cells[i + 1]!) });
  }
  return entries;
}

export const userScope = (entry: ConfigEntry): boolean => !['local', 'worktree', 'command', 'submodule'].includes(entry.scope);

export interface GitPlace {
  readonly version: string;
  /** The top level of the checkout or the bare repository; a hook directory of the user inside it does not count. */
  readonly root: string;
  /** Paths that `add` leaves out. */
  readonly exclude?: readonly string[];
}

/**
 * The pathspecs that leave out a path and what is below it. Git compares every folder that it ignores with the plain
 * start of each pathspec, an exclusion included, and `add` fails for a match. A pattern that begins with an escaped
 * character has no plain start.
 */
function excluding(path: string): string[] {
  const pattern = `:(exclude,top,glob)${path.replace(/^.|[*?[\\]/gs, '\\$&')}`;
  return [pattern, `${pattern}/**`];
}

/**
 * The arguments and the environment of one Git call. Every setting goes through `GIT_CONFIG_COUNT`, the caller's `-c`
 * values first, so that no value of the repository or of the caller comes after the ones set here; a child that Git
 * starts in another directory reads them as well.
 *
 * A call with `--attr-source` is guarded: it works on files of an agent, so no program runs, not even one of the user.
 * A plain call keeps the programs that the user's own configuration names and leaves out those of the repository.
 */
export function buildHostGit(args: readonly string[], env: NodeJS.ProcessEnv, entries: readonly ConfigEntry[], place: GitPlace): { args: string[]; env: NodeJS.ProcessEnv; ignored: string[]; hooksPath: string } {
  const [globals, [command = '', ...rest]] = splitGitArgs(args);
  const guarded = globals.some((arg) => arg.startsWith('--attr-source'));
  const user = new Map(entries.filter(userScope).map(({ key, value }) => [key, value]));
  const repository = new Map(entries.filter((entry) => !userScope(entry)).map(({ key, value }) => [key, value]));
  const settings: Setting[] = [];
  const ignored = new Set<string>();
  const replace = (key: string, value: string): void => {
    settings.push([key, value]);
    if (repository.has(key) && repository.get(key) !== value) ignored.add(key);
  };

  /** A fetch stops at such a setting, and a checkout gets no missing files. */
  let refused = false;
  const refuse = (key: string, why: string): void => {
    if (command === 'fetch') throw new Error(`Fetch refused the repository setting ${key}, ${why}`);
    refused = true;
  };
  const replaceHttp = (key: string, name: string): void => {
    if (HTTP_HARMLESS.has(name)) return;
    const general = `http.${name}`;
    if (HTTP_LISTS.has(name)) {
      replace(key, '');
      for (const entry of entries) if (userScope(entry) && (entry.key === key || entry.key === general)) settings.push([key, entry.value]);
      return;
    }
    const standard = name === 'proxy' ? environmentProxy(env) : name === 'useragent' ? `git/${place.version}` : HTTP_DEFAULTS.get(name);
    if (standard !== undefined) replace(key, user.get(key) ?? user.get(general) ?? standard);
    else refuse(key, "which the app does not know; remove it from the repository's configuration or set it in your own.");
  };

  const hooksOff = new Set<string>();
  for (const key of new Set(entries.map((entry) => entry.key))) {
    const hook = /^hook\.(.*)\.[^.]+$/s.exec(key)?.[1];
    if (hook !== undefined && (guarded || repository.has(key))) hooksOff.add(hook);
    // Options of the branch, such as --squash, can keep a merge from moving it.
    if (command === 'merge' && /^branch\..*\.mergeoptions$/s.test(key)) replace(key, '');
    if (DRIVERS.test(key)) replace(key, (guarded ? undefined : user.get(key)) ?? (key.endsWith('.required') ? 'false' : ''));
    if (!repository.has(key)) continue;
    if (LFS_PROGRAMS.test(key)) replace(key, user.get(key) ?? '');
    const http = /^http\.(?:.*\.)?([^.]+)$/s.exec(key)?.[1];
    if (http !== undefined) replaceHttp(key, http);
    const proxy = /^remote\..*\.(proxy|proxyauthmethod)$/s.exec(key)?.[1];
    if (proxy !== undefined) replace(key, user.get(key) ?? user.get(`http.${proxy}`) ?? (proxy === 'proxy' ? environmentProxy(env) : 'anyauth'));
    const standard = FETCH_DEFAULTS.find(([pattern]) => pattern.test(key))?.[1];
    if (standard !== undefined) replace(key, user.get(key) ?? standard);
    if (key === SKIP_LIST) refuse(key, "which names a file to read; remove it from the repository's configuration.");
  }
  for (const name of hooksOff) settings.push([`hook.${name}.enabled`, 'false']);

  // An empty helper resets the whole list that Git has read so far, helpers for one URL included.
  settings.push(['credential.helper', '']);
  const helpers = entries.filter(({ key }) => /^credential\.(.*\.)?helper$/s.test(key));
  for (const key of new Set(helpers.map((entry) => entry.key))) replace(key, '');
  for (const entry of helpers) if (userScope(entry)) settings.push([entry.key, entry.value]);

  const hooks = user.get('core.hookspath');
  const hooksPath = !guarded && hooks !== undefined && isAbsolute(hooks) && !within(place.root, hooks) ? hooks : '/dev/null';
  settings.push(['core.hooksPath', hooksPath]);
  // Git then looks at a file that a sparse checkout leaves out and the agent has put there.
  if (guarded) settings.push(['sparse.expectFilesOutsideOfPatterns', 'false']);

  const programs: NodeJS.ProcessEnv = {};
  if (repository.has('core.sshcommand')) {
    ignored.add('core.sshcommand');
    programs['GIT_SSH_COMMAND'] = env['GIT_SSH_COMMAND'] ?? user.get('core.sshcommand') ?? (env['GIT_SSH'] === undefined ? 'ssh' : quoted(env['GIT_SSH']));
  }
  if (repository.has('core.askpass')) {
    ignored.add('core.askpass');
    programs['GIT_ASKPASS'] = env['GIT_ASKPASS'] ?? user.get('core.askpass') ?? env['SSH_ASKPASS'] ?? '';
  }

  // In a partial clone the checkout of a new worktree and a look at one file need content that only a promisor remote
  // has, and a fetch can need the older version of a file. The fetch that Git starts for them takes these settings
  // and no option of ours, so what `fetch` below refuses or replaces with an option rules it out.
  const remotes = entries.filter(({ key }) => PARTIAL_CLONE.test(key)).map(({ key, value }) => (key === 'extensions.partialclone' ? value : key.slice('remote.'.length, key.lastIndexOf('.'))));
  const plainRemote = (name: string): boolean => !name.startsWith('-') && ![`remote.${name}.uploadpack`, `remote.${name}.vcs`, `remotes.${name}`].some((key) => repository.has(key)) && !user.has(`remotes.${name}`);
  const lazyFetch = ['reset', 'fetch', 'show'].includes(command) && !guarded && !refused && remotes.length > 0 && remotes.every(plainRemote);
  // Git from 2.45 knows GIT_NO_LAZY_FETCH. An older one fetches a missing object from a promisor remote unless no transport is allowed.
  const promisors = lazyFetch || atLeast(place.version, 2, 45) ? [] : [...repository.keys()].filter((key) => PARTIAL_CLONE.test(key));
  for (const key of promisors) ignored.add(key);
  // A repository in the place of a local remote can name a program for a remote of its own. Its upload program fetches
  // nothing from there unless GIT_NO_LAZY_FETCH is in the environment, so a call that may fetch lazily leaves the
  // variable out. Not every Git before 2.46 has that protection; there such a call takes no local remote.
  const local = lazyFetch ? atLeast(place.version, 2, 46) : command === 'fetch';
  // A hook of the user inherits the list, where `file` would allow the local submodules that Git refuses by itself.
  const transports = ['https', 'ssh', ...(local ? ['file'] : [])].filter((name) => (user.get(`protocol.${name}.allow`) ?? user.get('protocol.allow')) !== 'never');

  const flags = command === 'status' ? ['--ignore-submodules=dirty'] : command === 'diff' ? ['--ignore-submodules=dirty', '--no-ext-diff'] : [];
  if (command === 'fetch') {
    const at = rest.findIndex((arg) => arg === '--' || arg === '--end-of-options');
    const remote = (at < 0 ? rest.find((arg) => !arg.startsWith('-')) : rest[at + 1]) ?? 'origin';
    if (repository.has(`remote.${remote}.vcs`)) throw new Error(`Fetch refused the remote helper that the repository names in remote.${remote}.vcs; remove the setting and use a supported remote URL.`);
    // Git takes the first remote.<name>.uploadpack it reads, so only the flag replaces it, and a fetch of a group drops the flag.
    if (user.has(`remotes.${remote}`) || repository.has(`remotes.${remote}`)) throw new Error(`Fetch refused ${remote}, which remotes.${remote} makes a group of remotes; remove or rename the group.`);
    if (repository.has(`remote.${remote}.uploadpack`)) ignored.add(`remote.${remote}.uploadpack`);
    flags.push(`--upload-pack=${user.get(`remote.${remote}.uploadpack`) ?? 'git-upload-pack'}`, '--no-recurse-submodules', '--no-auto-maintenance');
  }
  const exclude = place.exclude ?? [];
  if (command === 'add' && exclude.length > 0) {
    if (!rest.includes('--')) rest.push('--');
    if (rest.at(-1) === '--') rest.push('.');
    rest.push(...exclude.flatMap(excluding));
  }

  const caller: Setting[] = [];
  const options: string[] = [];
  for (let i = 0; i < globals.length; i += 1) {
    if (globals[i] !== '-c') {
      options.push(globals[i]!);
      continue;
    }
    i += 1;
    const value = globals[i]!;
    const at = value.indexOf('=');
    caller.push(at < 0 ? [value, 'true'] : [value.slice(0, at), value.slice(at + 1)]);
  }
  const all = [...caller, ...FIXED, ...settings];
  const { GIT_NO_LAZY_FETCH: _, ...inherited } = cleanGitEnv(env);
  const configuration = Object.fromEntries(all.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]));
  return {
    args: [...options, command, ...flags, ...rest],
    env: { ...inherited, ...programs, ...configuration, GIT_CONFIG_COUNT: String(all.length), ...(lazyFetch ? {} : { GIT_NO_LAZY_FETCH: '1' }), GIT_ALLOW_PROTOCOL: guarded || promisors.length > 0 ? '' : transports.join(':'), GIT_TERMINAL_PROMPT: '0' },
    ignored: [...ignored],
    hooksPath,
  };
}
