import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { Git } from '../swarm/workspace/git';
import { atLeast, buildHostGit, parseGitConfig, type ConfigEntry, type GitPlace } from './gitSettings';
import { HOST_GIT, hostGit, notCollectedText, readGitLine } from './hostGit';
import { HostTools, setHostTools } from './hostTools';

const entry = (key: string, value: string, scope = 'local'): ConfigEntry => ({ key, value, scope });
const user = (key: string, value: string): ConfigEntry => entry(key, value, 'global');

interface Built {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly ignored: readonly string[];
  /** `key=value`, in the order in which Git reads them. */
  readonly settings: readonly string[];
}
function build(entries: readonly ConfigEntry[], args: readonly string[] = ['status'], env: NodeJS.ProcessEnv = {}, place: Partial<GitPlace> = {}): Built {
  const call = buildHostGit(args, env, entries, { version: '2.54.0', root: '/repo', ...place });
  const settings = Array.from({ length: Number(call.env['GIT_CONFIG_COUNT']) }, (_, i) => `${call.env[`GIT_CONFIG_KEY_${i}`]}=${call.env[`GIT_CONFIG_VALUE_${i}`]}`);
  return { ...call, settings };
}
const GUARDED = ['--attr-source=empty', 'status'];
/** The values that a call sets for a key, in order. */
const of = (built: Built, key: string): string[] => built.settings.filter((setting) => setting.startsWith(`${key}=`)).map((setting) => setting.slice(key.length + 1));

describe('the configuration listing', () => {
  it('is read with values of several lines, a key without a value and the source of each entry', () => {
    expect(parseGitConfig(Buffer.from('global\0file:/home/config\0filter..clean\nline\nbreak\0local\0file:.git/config\0core.bare\0'))).toEqual([
      { scope: 'global', origin: 'file:/home/config', key: 'filter..clean', value: 'line\nbreak' },
      { scope: 'local', origin: 'file:.git/config', key: 'core.bare', value: 'true' },
    ]);
  });
  it('is refused with a key that is not UTF-8, since no override could name it', () => {
    const listing = Buffer.concat([Buffer.from('local\0file:.git/config\0filter.'), Buffer.from([255]), Buffer.from('.clean\nprogram\0')]);
    expect(() => parseGitConfig(listing)).toThrow('not valid UTF-8');
  });
});

describe('the settings of every call', () => {
  it('switch off each program that Git starts by itself', () => {
    expect(build([]).settings).toEqual(
      expect.arrayContaining([
        ...['core.fsmonitor=false', 'core.alternateRefsCommand=true', 'core.pager=cat', 'gc.auto=0', 'maintenance.auto=false', 'log.showSignature=false', 'merge.verifySignatures=false', 'commit.gpgsign=false', 'tag.gpgsign=false'],
        ...['submodule.recurse=false', 'fetch.recurseSubmodules=false', 'diff.ignoreSubmodules=dirty', 'diff.submodule=short', 'status.submoduleSummary=false'],
      ]),
    );
    expect(build([]).env, 'a call that fetches nothing').toMatchObject({ GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'https:ssh', GIT_TERMINAL_PROMPT: '0' });
  });
  it('compare a submodule by its commit and start no external diff', () => {
    expect(build([], ['status', '--porcelain']).args).toEqual(['status', '--ignore-submodules=dirty', '--porcelain']);
    expect(build([], ['diff', 'HEAD']).args).toEqual(['diff', '--ignore-submodules=dirty', '--no-ext-diff', 'HEAD']);
  });
  it('come after the settings of the caller, which leave the command line', () => {
    const built = build([entry('hook.x.command', 'program')], ['-C', '/repo', '-c', 'core.fsmonitor=caller', '--attr-source=empty', 'add', '-A']);
    expect(built.args, 'the arguments without -c').toEqual(['-C', '/repo', '--attr-source=empty', 'add', '-A']);
    expect(of(built, 'core.fsmonitor'), 'the last value counts').toEqual(['caller', 'false']);
  });
  it('replace inherited variables that name a setting, a repository or a program', () => {
    const { env } = build([], ['status'], { GIT_CONFIG: '/other', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_99: 'x', GIT_CONFIG_PARAMETERS: 'x', GIT_CONFIG_GLOBAL: '/global', GIT_DIR: '/other', GIT_WORK_TREE: '/other', GIT_COMMON_DIR: '/other', GIT_EXEC_PATH: '/other', GIT_PROXY_COMMAND: 'x', GIT_EXTERNAL_DIFF: 'x', GIT_INDEX_FILE: '/index', HOME: '/home' });
    for (const name of ['GIT_CONFIG', 'GIT_CONFIG_KEY_99', 'GIT_CONFIG_PARAMETERS', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_EXEC_PATH', 'GIT_PROXY_COMMAND', 'GIT_EXTERNAL_DIFF']) expect(env, `${name} is not handed on`).not.toHaveProperty(name);
    expect(env).toMatchObject({ GIT_INDEX_FILE: '/index', HOME: '/home', GIT_CONFIG_GLOBAL: '/global' });
  });
  it.each([[['status']], [GUARDED]])('read every commit as it is: %s', (args) => {
    const { env } = build([], args, { GIT_GRAFT_FILE: '/grafts' });
    expect(env).toMatchObject({ GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/none' });
  });
});

describe('drivers and hooks', () => {
  it.each(['filter..clean', 'filter.a=b.smudge', 'filter.a\u2028b.process', 'merge..driver', 'diff.driver.textconv', 'diff.a\rb.command'])('%s is the one of the user in a plain call and empty in a guarded call', (key) => {
    expect(of(build([user(key, 'user'), entry(key, 'repository')]), key), 'both name it').toEqual(['user']);
    expect(of(build([entry(key, 'repository')]), key), 'only the repository names it').toEqual(['']);
    expect(of(build([user(key, 'user')], GUARDED), key), 'a guarded call').toEqual(['']);
  });
  it.each(['system', 'unknown'])('a value of the scope %s is one of the user', (scope) => {
    expect(of(build([entry('filter.x.clean', 'user', scope)]), 'filter.x.clean')).toEqual(['user']);
  });
  it.each(['worktree', 'command', 'submodule'])('a value of the scope %s is one of the repository', (scope) => {
    expect(of(build([entry('filter.x.clean', 'program', scope)]), 'filter.x.clean')).toEqual(['']);
  });
  it('a filter that is left out is not required', () => {
    expect(of(build([entry('filter.x.required', 'true')]), 'filter.x.required')).toEqual(['false']);
    expect(of(build([user('filter.x.required', 'true')]), 'filter.x.required')).toEqual(['true']);
  });
  it('a filter of the repository counts as left out when the user does not name the same program', () => {
    const { ignored } = build([user('filter.a.smudge', 'same'), entry('filter.a.smudge', 'same'), user('filter.b.smudge', 'user'), entry('filter.b.smudge', 'program'), entry('filter.c.smudge', 'program')]);
    expect(ignored).toEqual(['filter.b.smudge', 'filter.c.smudge']);
  });
  it('a driver that nobody names stays unnamed', () => {
    expect(of(build([user('filter.x.clean', 'user')]), 'filter.x.process')).toEqual([]);
  });
  it.each(['lfs.extension.x.clean', 'lfs.customtransfer.x.path', 'lfs.standalonetransferagent', 'lfs.https://host.standalonetransferagent'])('%s of the repository is replaced', (key) => {
    expect(of(build([entry(key, 'program')]), key)).toEqual(['']);
    expect(of(build([user(key, 'user'), entry(key, 'program')]), key)).toEqual(['user']);
    expect(of(build([user(key, 'user')]), key), 'the value of the user alone needs no setting').toEqual([]);
  });
  it('a hook in the configuration runs in a plain call when the user alone names it', () => {
    const own = [user('hook.x.command', 'user'), user('hook.x.event', 'post-checkout')];
    expect(of(build(own), 'hook.x.enabled'), 'a plain call').toEqual([]);
    expect(of(build([...own, entry('hook.x.event', 'post-checkout')]), 'hook.x.enabled'), 'a key of it comes from the repository').toEqual(['false']);
    expect(of(build([entry('hook.a.b.command', 'program')]), 'hook.a.b.enabled'), 'the repository names it').toEqual(['false']);
    expect(of(build(own, GUARDED), 'hook.x.enabled'), 'a guarded call').toEqual(['false']);
  });
  it('the hook directory is the one of the user in a plain call, when it lies outside the checkout', () => {
    expect(of(build([user('core.hookspath', '/user/hooks'), entry('core.hookspath', '/other')]), 'core.hooksPath')).toEqual(['/user/hooks']);
    expect(of(build([user('core.hookspath', '/user/hooks')], GUARDED), 'core.hooksPath'), 'a guarded call').toEqual(['/dev/null']);
    for (const path of ['.hooks', '/repo/hooks', '/repo']) expect(of(build([user('core.hookspath', path)]), 'core.hooksPath'), path).toEqual(['/dev/null']);
    expect(of(build([]), 'core.hooksPath'), 'nobody names one').toEqual(['/dev/null']);
  });
});

describe('credentials, ssh and askpass', () => {
  it('credential helpers are reset and those of the user filled in again in their order', () => {
    const built = build([user('credential.helper', 'first'), user('credential.https://host.helper', 'second'), entry('credential.helper', 'repository'), entry('credential.https://evil.helper', 'repository')]);
    expect(built.settings.filter((setting) => setting.startsWith('credential.'))).toEqual(['credential.helper=', 'credential.helper=', 'credential.https://host.helper=', 'credential.https://evil.helper=', 'credential.helper=first', 'credential.https://host.helper=second']);
    expect(built.ignored).toEqual(expect.arrayContaining(['credential.helper', 'credential.https://evil.helper']));
  });
  it('without a key of the repository the variables of the user stand and none is added', () => {
    const variables = { GIT_SSH: '/user/ssh', SSH_ASKPASS: '/user/ask' };
    const { env } = build([user('core.sshcommand', 'user-ssh'), user('core.askpass', 'user-ask')], ['fetch'], variables);
    expect(env).toMatchObject(variables);
    expect(env).not.toHaveProperty('GIT_SSH_COMMAND');
    expect(env).not.toHaveProperty('GIT_ASKPASS');
  });
  it.each<[string, NodeJS.ProcessEnv, ConfigEntry[], string]>([
    ['the variable of the user', { GIT_SSH_COMMAND: 'variable', GIT_SSH: '/user/ssh' }, [user('core.sshcommand', 'user-ssh')], 'variable'],
    ['the configuration of the user', { GIT_SSH: '/user/ssh' }, [user('core.sshcommand', 'user-ssh')], 'user-ssh'],
    ['the program in GIT_SSH, quoted', { GIT_SSH: "/user's ssh" }, [], "'/user'\\''s ssh'"],
    ['ssh', {}, [], 'ssh'],
  ])('core.sshCommand of the repository gives way to %s', (_, variables, own, expected) => {
    const { env, ignored } = build([...own, entry('core.sshcommand', 'program')], ['fetch'], variables);
    expect(env['GIT_SSH_COMMAND']).toBe(expected);
    expect(ignored).toContain('core.sshcommand');
  });
  it.each<[string, NodeJS.ProcessEnv, ConfigEntry[], string]>([
    ['the variable of the user', { GIT_ASKPASS: 'variable', SSH_ASKPASS: '/user/ask' }, [user('core.askpass', 'user-ask')], 'variable'],
    ['the configuration of the user', { SSH_ASKPASS: '/user/ask' }, [user('core.askpass', 'user-ask')], 'user-ask'],
    ['SSH_ASKPASS', { SSH_ASKPASS: '/user/ask' }, [], '/user/ask'],
    ['no program', {}, [], ''],
  ])('core.askPass of the repository gives way to %s', (_, variables, own, expected) => {
    const { env, ignored } = build([...own, entry('core.askpass', 'program')], ['fetch'], variables);
    expect(env['GIT_ASKPASS']).toBe(expected);
    expect(ignored).toContain('core.askpass');
  });
});

describe('fetch', () => {
  const fetch = (entries: readonly ConfigEntry[], env: NodeJS.ProcessEnv = {}, place: Partial<GitPlace> = {}): Built => build(entries, ['fetch', '--end-of-options', 'origin'], env, place);

  it('starts the upload program of the user or the one of Git', () => {
    expect(fetch([]).args).toEqual(['fetch', '--upload-pack=git-upload-pack', '--no-recurse-submodules', '--no-auto-maintenance', '--end-of-options', 'origin']);
    const built = fetch([user('remote.origin.uploadpack', 'user'), entry('remote.origin.uploadpack', 'program')]);
    expect(built.args).toContain('--upload-pack=user');
    expect(built.ignored).toContain('remote.origin.uploadpack');
  });
  it('is refused for a remote helper of the fetched remote only', () => {
    expect(() => fetch([entry('remote.origin.vcs', 'program')])).toThrow('remote.origin.vcs');
    expect(() => build([entry('remote.origin.vcs', 'program')], ['fetch']), 'origin is the remote of a call that names none').toThrow('remote.origin.vcs');
    expect(() => fetch([entry('remote.other.vcs', 'program'), user('remote.origin.vcs', 'user')])).not.toThrow();
    expect(() => build([entry('remote.origin.vcs', 'program')], ['status']), 'another command').not.toThrow();
  });
  it('is refused for a name that is a group of remotes', () => {
    expect(() => fetch([entry('remotes.origin', 'one two')])).toThrow('group of remotes');
    expect(() => fetch([entry('remotes.other', 'one two')])).not.toThrow();
  });
  it.each(['http.postbuffer', 'http.version', 'http.lowspeedlimit', 'http.keepaliveidle', 'http.https://host.maxretries', 'http.sslbackend', 'url.https://host/.insteadof', 'url.https://host/.pushinsteadof'])('leaves %s of the repository alone', (key) => {
    const built = fetch([entry(key, 'value')]);
    expect(of(built, key)).toEqual([]);
    expect(built.ignored).toEqual([]);
  });
  it.each([
    ['http.sslverify', 'true'],
    ['http.https://host/a.b.sslverify', 'true'],
    ['http.cookiefile', ''],
    ['http.savecookies', 'false'],
    ['http.followredirects', 'initial'],
    ['http.useragent', 'git/2.54.0'],
    ['http.sslcainfo', ''],
    ['http.emptyauth', 'auto'],
  ])('%s of the repository gives way to the user, else to the default of Git', (key, standard) => {
    const general = `http.${key.slice(key.lastIndexOf('.') + 1)}`;
    expect(of(fetch([entry(key, 'repository')]), key), 'no value of the user').toEqual([standard]);
    expect(of(fetch([user(general, 'general'), entry(key, 'repository')]), key), 'a general value of the user').toEqual(['general']);
    expect(of(fetch([user(general, 'general'), user(key, 'exact'), entry(key, 'repository')]), key), 'a value of the user for the same spelling').toEqual(['exact']);
    expect(fetch([entry(key, 'repository')]).ignored).toEqual([key]);
    expect(of(fetch([user(key, 'user')]), key), 'the value of the user alone needs no setting').toEqual([]);
  });
  it.each(['extraheader', 'curloptresolve'])('the list http.%s is reset and filled with the values of the user for that address or for all', (name) => {
    const entries = [user(`http.${name}`, 'one'), user(`http.${name}`, 'two'), user(`http.https://other.${name}`, 'secret'), entry(`http.https://host.${name}`, 'repository'), user(`http.https://host.${name}`, 'three')];
    const built = fetch(entries);
    expect(of(built, `http.https://host.${name}`)).toEqual(['', 'one', 'two', 'three']);
    expect(built.ignored).toEqual([`http.https://host.${name}`]);
  });
  it('the proxy of the repository gives way to the one of the user, else to the one of the environment', () => {
    const env = { https_proxy: 'environment' };
    expect(of(fetch([entry('http.proxy', 'repository')], env), 'http.proxy')).toEqual(['environment']);
    expect(of(fetch([entry('http.proxy', 'repository')]), 'http.proxy')).toEqual(['']);
    expect(of(fetch([user('http.proxy', 'user'), entry('http.proxy', 'repository')], env), 'http.proxy')).toEqual(['user']);
    expect(of(fetch([user('http.proxy', 'user'), entry('remote.origin.proxy', 'repository')], env), 'remote.origin.proxy')).toEqual(['user']);
    expect(of(fetch([entry('remote.origin.proxy', 'repository')], env), 'remote.origin.proxy')).toEqual(['environment']);
    expect(of(fetch([user('remote.origin.proxy', 'exact'), user('http.proxy', 'user'), entry('remote.origin.proxy', 'repository')]), 'remote.origin.proxy')).toEqual(['exact']);
    expect(of(fetch([entry('remote.origin.proxyauthmethod', 'basic')]), 'remote.origin.proxyauthmethod')).toEqual(['anyauth']);
  });
  it('an unknown http key of the repository stops a fetch and no other command', () => {
    expect(() => fetch([entry('http.https://host.brandnew', 'value')])).toThrow('http.https://host.brandnew');
    expect(() => fetch([user('http.brandnew', 'value')])).not.toThrow();
    expect(() => build([entry('http.brandnew', 'value')])).not.toThrow();
  });
  it('the checkout and the fetch of a plain call get missing objects from a promisor remote that a fetch accepts as it stands', () => {
    const promisor = [entry('remote.origin.promisor', 'true'), entry('remote.origin.partialclonefilter', 'blob:none')];
    const reset = (entries: readonly ConfigEntry[], globals: readonly string[] = [], version = '2.54.0'): NodeJS.ProcessEnv => build(entries, [...globals, 'reset', '--hard'], { GIT_NO_LAZY_FETCH: '0' }, { version }).env;
    for (const env of [reset(promisor), fetch(promisor, { GIT_NO_LAZY_FETCH: '0' }).env]) {
      expect(env['GIT_ALLOW_PROTOCOL']).toBe('https:ssh:file');
      expect(env, 'any value would let the upload program of a local remote fetch lazily').not.toHaveProperty('GIT_NO_LAZY_FETCH');
    }
    expect(reset([user('remote.origin.uploadpack', 'user'), ...promisor]), 'the upload program of the user').not.toHaveProperty('GIT_NO_LAZY_FETCH');
    for (const version of ['2.44.1', '2.45.0']) expect([reset(promisor, [], version)['GIT_ALLOW_PROTOCOL'], fetch(promisor, {}, { version }).env['GIT_ALLOW_PROTOCOL']], `Git ${version}, whose upload program can fetch lazily`).toEqual(['https:ssh', 'https:ssh']);
    for (const planted of [entry('remote.origin.uploadpack', 'program'), entry('remote.origin.vcs', 'ext'), entry('remotes.origin', 'one two'), entry('http.brandnew', 'x'), entry('fetch.fsck.skiplist', '/file'), entry('extensions.partialclone', 'other'), entry('remote.other.promisor', 'true'), entry('remote.--upload-pack=program.promisor', 'true')]) {
      const blocked = planted.key === 'extensions.partialclone' || planted.key === 'remote.other.promisor' ? [planted, entry('remote.other.uploadpack', 'program')] : [planted];
      expect(reset([...promisor, ...blocked])['GIT_NO_LAZY_FETCH'], planted.key).toBe('1');
      expect(reset([...promisor, ...blocked], [], '2.44.1')['GIT_ALLOW_PROTOCOL'], `${planted.key} with an old Git`).toBe('');
    }
    expect(reset(promisor, ['--attr-source=empty'])['GIT_NO_LAZY_FETCH'], 'a guarded call').toBe('1');
    expect(build(promisor, ['status']).env['GIT_NO_LAZY_FETCH'], 'another command').toBe('1');
    expect(reset([])['GIT_NO_LAZY_FETCH'], 'a full clone').toBe('1');
    expect(build(promisor, ['show', 'HEAD:a']).env, 'a look at one file').not.toHaveProperty('GIT_NO_LAZY_FETCH');
  });
  it('no transport is allowed in a guarded call, nor in an old Git with a promisor remote', () => {
    const promisor = [entry('remote.origin.promisor', 'true')];
    expect(build(promisor, ['status'], {}, { version: '2.44.1' })).toMatchObject({ env: { GIT_ALLOW_PROTOCOL: '' }, ignored: ['remote.origin.promisor'] });
    expect(build(promisor, ['status']).env['GIT_ALLOW_PROTOCOL']).toBe('https:ssh');
    expect(fetch([], {}, { version: '2.44.1' }).env['GIT_ALLOW_PROTOCOL']).toBe('https:ssh:file');
    expect(build([], GUARDED).env['GIT_ALLOW_PROTOCOL']).toBe('');
  });
  it('a transport that the user forbids stays forbidden, and the repository allows none', () => {
    const allowed = (...entries: ConfigEntry[]): string | undefined => fetch(entries).env['GIT_ALLOW_PROTOCOL'];
    expect(allowed(user('protocol.file.allow', 'never'))).toBe('https:ssh');
    expect(allowed(user('protocol.allow', 'never'), user('protocol.https.allow', 'always'))).toBe('https');
    expect(allowed(user('protocol.file.allow', 'never'), entry('protocol.file.allow', 'always'), entry('protocol.ext.allow', 'always')), 'the repository asks for more').toBe('https:ssh');
    expect(allowed(entry('protocol.allow', 'never')), 'the repository asks for less').toBe('https:ssh:file');
  });
  it.each([
    ['fetch.bundleuri', ''],
    ['fetch.uriprotocols', ''],
    ['credential.protectprotocol', 'true'],
    ['credential.https://host.sanitizeprompt', 'true'],
  ])('%s of the repository gives way to the user, else to what Git does without it', (key, standard) => {
    const built = fetch([entry(key, 'repository')]);
    expect([of(built, key), built.ignored]).toEqual([[standard], [key]]);
    expect(of(fetch([user(key, 'user'), entry(key, 'repository')]), key), 'both name it').toEqual(['user']);
    expect(of(fetch([user(key, 'user')]), key), 'the value of the user alone needs no setting').toEqual([]);
    expect(of(build([entry(key, 'repository')], ['reset', '--hard']), key), 'a checkout that can fetch').toEqual([standard]);
  });
  it('is refused for a list of objects that the repository names, since Git quotes a line of that file', () => {
    expect(() => fetch([user('fetch.fsck.skiplist', '/user'), entry('fetch.fsck.skiplist', '/file')])).toThrow('fetch.fsck.skiplist, which names a file');
    expect(() => fetch([user('fetch.fsck.skiplist', '/user')])).not.toThrow();
    expect(() => build([entry('fetch.fsck.skiplist', '/file')])).not.toThrow();
  });
});

describe('merge', () => {
  it('takes no options that a branch names in the configuration', () => {
    const entries = [user('branch.main.mergeoptions', '--squash'), entry('branch.a=b.mergeoptions', '--no-ff')];
    expect(of(build(entries, ['merge', '--ff-only', 'x']), 'branch.main.mergeoptions'), 'an option of the user').toEqual(['']);
    expect(build(entries, ['merge', '--ff-only', 'x']).settings, 'a name with =').toContain('branch.a=b.mergeoptions=');
    expect(of(build(entries), 'branch.main.mergeoptions'), 'another command').toEqual([]);
  });
});

describe('add', () => {
  it('leaves nested repositories out by their exact paths from the top level, with no plain start that Git compares with an ignored folder', () => {
    const out = (pattern: string): string[] => [`:(exclude,top,glob)${pattern}`, `:(exclude,top,glob)${pattern}/**`];
    expect(build([], ['add', '-A'], {}, { exclude: ['space ü\nline', '*[a]?\\b'] }).args).toEqual(['add', '-A', '--', '.', ...out('\\space ü\nline'), ...out('\\*\\[a]\\?\\\\b')]);
    expect(build([], ['add', '-A'], {}, { exclude: [] }).args).toEqual(['add', '-A']);
    expect(build([], ['add', '--', 'a'], {}, { exclude: ['b'] }).args).toEqual(['add', '--', 'a', ...out('\\b')]);
  });
});

describe('the program and what the app reads itself', () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
    removeTempDirs();
  });

  it.each(['git', 'GIT', '/usr/bin/GIT'])('%s starts through hostGit only', async (binary) => {
    const tools = new HostTools({ excluded: () => [] });
    await expect(tools.run(binary, ['--version'])).rejects.toThrow('Host Git must run through hostGit');
  });
  it('compares versions by their numbers', () => {
    expect([atLeast('2.31.0', 2, 31), atLeast('2.9.5', 2, 31), atLeast('3.0', 2, 31), atLeast('2.47.3', 2, 45), atLeast('unknown', 2, 31)]).toEqual([true, false, true, true, false]);
  });
  it('reads a small regular file and refuses a FIFO, a large file and a directory without waiting', async () => {
    const root = realpathSync(tempDir('git-line'));
    writeFileSync(join(root, 'small'), 'value with spaces \n');
    writeFileSync(join(root, 'large'), 'x'.repeat(9_000));
    execFileSync('mkfifo', [join(root, 'fifo')]);
    expect(await readGitLine(join(root, 'small'))).toBe('value with spaces ');
    for (const name of ['large', 'fifo', '.']) await expect(readGitLine(join(root, name)), name).rejects.toThrow('not a small regular file');
  });
  it('names the folders of a collection in one line and cuts a long list', () => {
    expect(notCollectedText(['a\nb'])).toContain('"a\\nb"');
    const long = notCollectedText(Array.from({ length: 12 }, (_, i) => `n${i}`));
    expect(long).toContain('"n9" and more');
    expect(long).not.toContain('n10');
    expect(notCollectedText(['a'], '/work/one'), 'the worktree that stays').toContain('git worktree remove --force "/work/one"');
  });
  describe('the version of Git', () => {
    /** A stand-in whose answer to `--version` is the text of a file; without the file it fails. */
    const standIn = (): { readonly root: string; readonly says: (version: string | undefined) => void; readonly calls: () => string[] } => {
      const root = realpathSync(tempDir('git-version'));
      const [log, answer] = [join(root, 'log'), join(root, 'answer')];
      writeFileSync(join(root, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\n[ "$1" = --version ] || exit 0\n[ -f '${answer}' ] || { echo 'agree to the license first' >&2; exit 69; }\ncat '${answer}'\n`);
      chmodSync(join(root, 'git'), 0o755);
      restore = setHostTools(new HostTools({ excluded: () => [], appPath: root }));
      return {
        root,
        says: (version) => (version === undefined ? rmSync(answer, { force: true }) : writeFileSync(answer, `git version ${version}\n`)),
        calls: () => readFileSync(log, 'utf8').trim().split('\n'),
      };
    };
    const plain = (cwd: string): Promise<unknown> => hostGit(['-C', cwd, 'status'], { env: {} });
    const guarded = (cwd: string): Promise<unknown> => hostGit(['--attr-source=empty', 'status'], { cwd, env: {} });

    it('is read once while it is good enough', async () => {
      const { root, says, calls } = standIn();
      says('2.41.0');
      for (const call of [plain, guarded, plain]) await call(root);
      expect(calls().filter((line) => line === '--version')).toHaveLength(1);
    });
    it('is read again after a refusal, so an upgrade needs no restart', async () => {
      const { root, says, calls } = standIn();
      says('2.30.9');
      await expect(plain(root)).rejects.toThrow(/Git 2\.30\.9 .* needs Git 2\.31/);
      expect(calls(), 'nothing but the version was asked').toEqual(['--version']);
      says('2.40.0');
      await plain(root);
      await expect(guarded(root)).rejects.toThrow('Git 2.40.0 is too old for guarded calls: the app needs Git 2.41 or later.');
      says('2.41.0');
      await guarded(root);
    });
    it('is read again after a reading that failed', async () => {
      const { root, says } = standIn();
      says(undefined);
      await expect(plain(root)).rejects.toMatchObject({ stderr: Buffer.from('agree to the license first\n') });
      says('2.54.0');
      await plain(root);
    });
  });
  it('guards the check of a patch in a temporary index', async () => {
    const seen: string[][] = [];
    const git = new Git(async (_binary, args) => {
      seen.push([...args]);
      return { stdout: '' };
    });
    await git.verifyPatch('/repo', 'base', '/patch');
    expect(seen).toHaveLength(2);
    for (const args of seen) expect(args).toContain('--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });
  it('keeps the host Git capability inside its execution boundary', () => {
    const violations: string[] = [];
    const walk = (dir: string): void => {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, file.name);
        if (file.isDirectory()) walk(path);
        else if (file.name.endsWith('.ts') && !file.name.endsWith('.test.ts') && !['hostGit.ts', 'hostTools.ts'].includes(file.name) && /\bHOST_GIT\b|'host Git'/.test(readFileSync(path, 'utf8'))) violations.push(path);
      }
    };
    walk(join(import.meta.dirname, '../..'));
    expect(violations).toEqual([]);
  });
  it('gives two loaded copies of the module the same capability', async () => {
    vi.resetModules();
    const copy = await import('./hostGit');
    expect(copy.hostGit, 'the module is loaded a second time').not.toBe(hostGit);
    expect(copy.HOST_GIT, 'the capability of both copies').toBe(HOST_GIT);
  });
});

it('reads the fetch remote after the separator with an empty refmap', () => {
  const args = ['fetch', '--quiet', '--no-write-fetch-head', '--no-tags', '--refmap=', '--', '-remote', '+refs/pull/1/head:refs/agide/start/folder'];
  const result = build([user('remote.-remote.uploadpack', 'user-upload')], args);
  expect(result.args).toContain('--upload-pack=user-upload');
  expect(result.args.slice(-3)).toEqual(['--', '-remote', '+refs/pull/1/head:refs/agide/start/folder']);
  expect(() => build([entry('remote.-remote.vcs', 'helper')], args)).toThrow('remote.-remote.vcs');
});
