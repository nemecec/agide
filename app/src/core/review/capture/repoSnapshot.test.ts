import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../../fixtures/tempTrees';
import { policySnapshot } from '../fakes/fixtures';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { NoSnapshotError, type ReviewSwarmFacts } from '../types';
import { InMemoryCaptureState } from './captureState';
import { GitCaptureService, repoDifferenceHash } from './GitCaptureService';
import { write } from './gitFixtures';
import type { GitExec } from './guardedGit';
import { compareSnapshots, countFiles, takeSnapshot, type Held, type RepoSnapshot, type WalkLimits } from './repoSnapshot';

/** One value of `git config --list`: the scope, the file that holds it, the key and the value. */
type Setting = readonly [scope: string, file: string, key: string, value: string];

let root: string;
let main: string;
let common: string;
let agent: string;
let home: string;
/** What Git lists for the repository. */
let settings: Setting[];
/** What Git lists for one file, as it does for the target of an include that does not apply. A file that is not here is broken. */
let files: Record<string, Setting[]>;
let refs: Record<string, string>;
/** The files of each commit, by path: the mode and the content. */
let commits: Record<string, Record<string, readonly [mode: string, content: string]>>;
/** The commit of the main checkout, and the commits of its line, each with its parents, that no branch or tag of the user holds. */
let head: string;
let outside: string;
/** The files that new commits change; undefined when Git cannot tell. */
let logged: readonly string[] | undefined;
/** What the listing of the settings fails with. */
let refusal: string | undefined;
/** The arguments of each call. */
let calls: (readonly string[])[];

const blob = (content: string): string => createHash('sha1').update(`blob ${content.length}\0${content}`).digest('hex');
/** Answers the Git calls of the snapshot from the tables above, so no test here starts a process. */
const exec: GitExec = async (args) => {
  calls.push(args);
  if (refusal !== undefined) throw new Error(refusal);
  const list = (rows: readonly Setting[]): string => rows.map(([scope, file, key, value]) => `${scope}\0file:${file}\0${key}\n${value}\0`).join('');
  const answer = (): string => {
    if (args.includes('--git-common-dir')) return `${common}\n`;
    if (args.includes('worktree')) return [main, agent].map((path) => `worktree ${path}\0HEAD ${'a'.repeat(40)}\0\0`).join('');
    if (args.includes('for-each-ref')) return Object.entries(refs).map(([ref, oid]) => `${ref}\0${oid}\n`).join('');
    if (args.includes('rev-parse')) return `${head}\n`;
    if (args.includes('rev-list')) return outside;
    if (args.includes('log')) {
      if (logged === undefined) throw new Error('fatal: bad object');
      return logged.map((path) => `${path}\0`).join('');
    }
    if (args.includes('ls-tree')) return Object.entries(commits[args.at(-1)!] ?? {}).map(([path, [mode, content]]) => `${mode} blob ${blob(content)}\t${path}\0`).join('');
    if (args.includes('--file')) {
      const rows = files[args[args.indexOf('--file') + 1]!];
      if (rows === undefined) throw new Error('fatal: bad config');
      return args.includes('--show-origin') ? list(rows) : rows.map(([, , key, value]) => `${key}\n${value}\0`).join('');
    }
    return args.includes('config') ? list(settings) : '';
  };
  return { stdout: Buffer.from(answer()) };
};
const take = (userConfigPaths: readonly string[] = []): Promise<RepoSnapshot> => takeSnapshot({ commonDir: common, userConfigPaths, exec });
/** What a comparison names after `change`. */
const armedBy = async (change: () => void): Promise<readonly string[]> => {
  const before = await take();
  change();
  return compareSnapshots(before, await take()).armed;
};
/** Commits the files of the main checkout, by path and mode, and checks the commit out. */
const commit = (oid: string, held: Record<string, readonly [mode: string, content: string]>): void => {
  commits[oid] = held;
  for (const path of Object.keys(commits[head] ?? {})) rmSync(join(main, path), { force: true });
  head = oid;
  for (const [path, [mode, content]] of Object.entries(held)) {
    if (mode === '120000') { mkdirSync(dirname(join(main, path)), { recursive: true }); symlinkSync(content, join(main, path)); }
    else write(join(main, path), content, mode === '100755' ? 0o755 : 0o644);
  }
};

beforeEach(() => {
  root = realpathSync(tempDir('snapshot'));
  main = join(root, 'repo');
  common = join(main, '.git');
  agent = join(root, 'agent');
  home = join(root, 'home');
  for (const path of [common, agent, home]) mkdirSync(path, { recursive: true });
  vi.stubEnv('HOME', home);
  settings = [];
  files = {};
  refs = { 'refs/heads/main': 'a'.repeat(40) };
  commits = {};
  head = '';
  outside = '';
  logged = [];
  refusal = undefined;
  calls = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTempDirs();
});

describe('repository configuration snapshot', () => {
  it('hashes repository origins and include targets while excluding external user origins', async () => {
    const local = join(common, 'config'); const included = join(root, 'included'); const global = join(root, 'global'); const inside = join(main, 'global-include');
    write(local, 'local'); write(included, 'include'); write(global, 'global'); write(inside, 'inside');
    settings = [['global', global, 'demo.key', 'value'], ['global', inside, 'demo.key', 'value'], ['local', local, 'include.path', included]];
    const first = await take();
    write(global, 'user edit'); expect((await take()).configHash).toBe(first.configHash);
    write(included, 'include edit'); const second = await take(); expect(second.configHash).not.toBe(first.configHash);
    write(inside, 'inside edit'); expect((await take()).configHash).not.toBe(second.configHash);
  });

  it('counts the configuration of a linked worktree that is no copy of the main one, and no new worktree', async () => {
    const mainFile = join(common, 'config.worktree'); const linked = join(common, 'worktrees/agent/config.worktree');
    const sparse: Setting = ['command', '', 'core.sparsecheckout', 'true'];
    write(mainFile, 'main');
    files = { [mainFile]: [['command', '', 'core.bare', 'true'], sparse, ['command', '', 'core.worktree', '../main']] };
    expect(await armedBy(() => write(join(common, 'worktrees/agent/HEAD'), 'ref: refs/heads/agide/agent\n')), 'a new worktree').toEqual([]);
    expect(await armedBy(() => { write(linked, 'copy'); files[linked] = [sparse]; }), 'the copy that Git makes for a new worktree').toEqual([]);
    expect(await armedBy(() => { write(linked, 'more'); files[linked] = [sparse, ['command', '', 'core.fsmonitor', 'run']]; }), 'a setting that the main worktree does not have').toEqual(['config']);
    expect(await armedBy(() => { write(linked, 'less'); files[linked] = []; }), 'a copy that lost a setting').toEqual(['config']);
    expect(await armedBy(() => { write(linked, 'broken'); delete files[linked]; }), 'a file that Git cannot read').toEqual(['config']);
    expect(await armedBy(() => write(mainFile, 'other')), 'the configuration of the main worktree').toEqual(['config']);
    rmSync(mainFile);
    expect(await armedBy(() => write(join(common, 'worktrees/second/config.worktree'), 'any')), 'a linked file without one of the main worktree').toEqual(['config']);
  });

  it('asks Git once for the equal copies of the worktrees of a sparse checkout', async () => {
    const paths = ['a', 'b', 'c'].map((name) => join(common, 'worktrees', name, 'config.worktree'));
    write(join(common, 'config.worktree'), 'main');
    files = { [join(common, 'config.worktree')]: [['command', '', 'core.sparsecheckout', 'true']] };
    for (const path of paths) { write(path, 'copy'); files[path] = [['command', '', 'core.sparsecheckout', 'true']]; }
    await take();
    expect(calls.filter((args) => args.includes('--file')).length, 'one call for the main worktree and one for the copies').toBe(2);
    expect(await armedBy(() => { write(paths[2]!, 'other'); files[paths[2]!] = []; }), 'one copy differs').toEqual(['config']);
  });

  it('follows an include whose condition does not hold, with the files and the targets that it names', async () => {
    const outer = join(root, 'later.cfg'); const inner = join(root, 'inner.cfg');
    write(outer, 'outer'); write(inner, 'inner'); write(join(main, 'later-hooks', 'pre-commit'), 'one');
    settings = [['local', join(common, 'config'), 'includeif.onbranch:later.path', outer]];
    files = { [outer]: [['command', outer, 'include.path', 'inner.cfg']], [inner]: [['command', inner, 'core.hookspath', 'later-hooks']] };
    expect(await armedBy(() => write(inner, 'inner edit')), 'a file that the included file includes').toEqual(['config']);
    expect(await armedBy(() => write(join(main, 'later-hooks', 'pre-commit'), 'two')), 'the hooks that the included file names').toEqual(['hooks']);
    const applied: Setting[] = [['local', outer, 'include.path', 'inner.cfg'], ['local', inner, 'core.hookspath', 'later-hooks']];
    expect(await armedBy(() => (settings = [...settings, ...applied])), 'the user checks out the branch of the condition').toEqual([]);
  });

  it('ends when included files include each other', async () => {
    const first = join(root, 'first.cfg'); const second = join(root, 'second.cfg');
    write(first, 'first'); write(second, 'second');
    settings = [['local', join(common, 'config'), 'includeif.onbranch:later.path', first]];
    files = { [first]: [['command', first, 'include.path', second]], [second]: [['command', second, 'include.path', first]] };
    expect(await armedBy(() => write(second, 'second edit')), 'the second file').toEqual(['config']);
  });
});

describe('the targets of core.hooksPath and core.attributesFile', () => {
  const HOOK = '#!/bin/sh\n';
  const local = (key: string, value: string): Setting => ['local', join(common, 'config'), key, value];

  it.each<[string, (value: () => string) => Setting, () => string]>([
    ['a path relative to the main checkout', () => local('core.hookspath', '.husky'), () => join(main, '.husky')],
    ['an absolute path', () => local('core.hookspath', join(root, 'elsewhere')), () => join(root, 'elsewhere')],
    ['a path below ~', () => local('core.hookspath', '~/team-hooks'), () => join(home, 'team-hooks')],
    ['a path in the configuration of the worktree', () => ['worktree', join(common, 'config.worktree'), 'core.hookspath', '.husky'], () => join(main, '.husky')],
    ['a path of the user in the main checkout', () => ['global', join(home, '.gitconfig'), 'core.hookspath', '.githooks'], () => join(main, '.githooks')],
  ])('a hook changed at %s counts', async (_, setting, directory) => {
    settings = [setting(directory)];
    write(join(directory(), 'pre-commit'), HOOK, 0o755);
    expect(await armedBy(() => write(join(directory(), 'pre-commit'), `${HOOK}echo\n`)), 'the content of a hook').toEqual(['hooks']);
    expect(await armedBy(() => write(join(directory(), 'pre-push'), HOOK, 0o755)), 'a new hook').toEqual(['hooks']);
    expect(await armedBy(() => rmSync(directory(), { recursive: true })), 'the directory is gone').toEqual(['hooks']);
  });

  it.each(['team-attributes', join('~', 'team-attributes')])('a change of the attributes file %s counts', async (value) => {
    settings = [local('core.attributesfile', value)];
    const file = join(value.startsWith('~') ? home : main, 'team-attributes');
    write(file, '*.txt text\n');
    expect(await armedBy(() => write(file, '*.txt filter=other\n'))).toEqual(['attributes']);
  });

  it('an edit of the hooks in the worktree of an agent changes nothing', async () => {
    settings = [local('core.hookspath', '.husky'), local('core.attributesfile', '.attributes')];
    for (const checkout of [main, agent]) { write(join(checkout, '.husky/pre-commit'), HOOK, 0o755); write(join(checkout, '.attributes'), '*.txt text\n'); }
    expect(await armedBy(() => { write(join(agent, '.husky/pre-commit'), `${HOOK}echo\n`); write(join(agent, '.husky/pre-push'), HOOK, 0o755); write(join(agent, '.attributes'), '*.txt filter=other\n'); })).toEqual([]);
  });

  it('the hooks and attributes that the user keeps outside the repository do not count', async () => {
    settings = [['global', join(home, '.gitconfig'), 'core.hookspath', '~/hooks'], ['global', join(home, '.gitconfig'), 'core.attributesfile', join(home, 'attributes')]];
    expect(await armedBy(() => { write(join(home, 'hooks/pre-commit'), HOOK, 0o755); write(join(home, 'attributes'), '*.txt text\n'); })).toEqual([]);
  });

  it('the last core.worktree names the main checkout of a submodule', async () => {
    settings = [local('core.worktree', '../../other'), local('core.worktree', '../../sub'), local('core.hookspath', '.husky')];
    expect(await armedBy(() => write(join(root, 'sub/.husky/pre-commit'), HOOK, 0o755))).toEqual(['hooks']);
  });

  it('an empty core.hooksPath names nothing', async () => {
    settings = [local('core.hookspath', '')];
    expect(await armedBy(() => write(join(main, 'src/a.ts'), 'edit\n')), 'a file of the main checkout').toEqual([]);
  });

  it('a target that cannot be read or is no file ends no comparison', async () => {
    const locked = join(root, 'locked');
    write(join(locked, 'pre-commit'), HOOK, 0o755);
    settings = [local('core.hookspath', '/dev/null'), local('core.hookspath', locked), local('core.attributesfile', join(root, 'missing')), local('core.attributesfile', '')];
    chmodSync(join(locked, 'pre-commit'), 0);
    expect(await armedBy(() => undefined), 'a hook without the right to read it').toEqual([]);
    chmodSync(locked, 0);
    expect(await armedBy(() => undefined), 'a directory without the right to list it').toEqual([]);
    expect(await armedBy(() => { chmodSync(locked, 0o700); rmSync(locked, { recursive: true }); }), 'that directory is gone').toEqual(['hooks']);
  });
});

describe('the files of the commit that is checked out', () => {
  const HOOK = '.husky/pre-commit';
  const [first, second, theirs] = ['1', '2', '3'].map((digit) => digit.repeat(40)) as [string, string, string];
  const difference = async (change: () => void): Promise<{ readonly armed: readonly string[]; readonly armedFiles: readonly string[]; readonly checkedOutFiles: readonly string[] }> => {
    const before = await take();
    change();
    const { armed, armedFiles, checkedOutFiles } = compareSnapshots(before, await take());
    return { armed, armedFiles, checkedOutFiles };
  };
  const none = { armed: [], armedFiles: [], checkedOutFiles: [] };
  beforeEach(() => {
    settings = [['local', join(common, 'config'), 'core.hookspath', '.husky'], ['local', join(common, 'config'), 'core.attributesfile', '.attributes'], ['local', join(common, 'config'), 'include.path', join(main, '.gitconfig')]];
    commit(first, { [HOOK]: ['100755', 'one'], '.attributes': ['100644', 'one'], '.gitconfig': ['100644', 'one'] });
  });

  it('do not count when a checkout, a pull or a merge changes them, and are named', async () => {
    expect(await difference(() => commit(second, { [HOOK]: ['100755', 'two'], '.attributes': ['100644', 'two'], '.gitconfig': ['100644', 'two'], '.husky/lib/run': ['100644', 'new'] })), 'other content and a new file').toEqual({ ...none, checkedOutFiles: ['.gitconfig', '.husky/lib/run', HOOK, '.attributes'] });
    expect(await difference(() => commit(first, {})), 'a commit without them').toMatchObject({ armed: [] });
  });

  it.each<[string, () => void, string]>([
    ['another content', () => write(join(main, HOOK), 'edited'), HOOK],
    ['another mode', () => chmodSync(join(main, HOOK), 0o644), HOOK],
    ['a file that the commit does not hold', () => write(join(main, '.husky/pre-push'), 'new', 0o755), '.husky/pre-push'],
    ['no file where the commit holds one', () => rmSync(join(main, HOOK)), HOOK],
    ['no folder where the commit holds one', () => rmSync(join(main, '.husky'), { recursive: true }), '.husky'],
    ['a link in the place of the file', () => { rmSync(join(main, HOOK)); write(join(main, 'src/run'), 'one', 0o755); symlinkSync('../src/run', join(main, HOOK)); }, HOOK],
  ])('count with %s', async (_, change, path) => {
    const found = await difference(change);
    expect(found.armed).toEqual(['hooks']);
    expect(found.armedFiles, 'the name of the file').toContain(path);
  });

  it('count while an edit of the user stands, and no more when the user commits it', async () => {
    expect(await difference(() => write(join(main, HOOK), 'edited', 0o755)), 'the edit').toEqual({ ...none, armed: ['hooks'], armedFiles: [HOOK] });
    expect(await difference(() => { commits[first] = { ...commits[first], [HOOK]: ['100755', 'edited'] }; }), 'the commit of the edit').toEqual({ ...none, checkedOutFiles: [HOOK] });
  });

  it('count with the hooks that Git starts named first, and moved branches before new ones', async () => {
    const before = await take();
    for (const name of ['aaa', 'aab', 'pre-commit', 'pre-push']) write(join(main, '.husky', name), 'edited', 0o755);
    write(join(main, '.husky/commit-msg'), 'not executable');
    write(join(common, 'config'), 'edited');
    refs = { 'refs/heads/a1': first, 'refs/heads/a2': first, 'refs/heads/main': second };
    const found = compareSnapshots(before, await take());
    expect(found.armedFiles).toEqual([HOOK, '.husky/pre-push', '.git/config', '.husky/aaa', '.husky/aab', '.husky/commit-msg']);
    expect(found.refs.map(({ ref, change }) => `${ref} ${change}`)).toEqual(['refs/heads/main moved', 'refs/heads/a1 created', 'refs/heads/a2 created']);
  });

  it('count by a hash alone past the files that a snapshot lists', async () => {
    const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`.husky/${String(i).padStart(3, '0')}`, ['100644', 'same'] as const]));
    commit(second, many);
    expect(await difference(() => commit(first, { ...many, '.husky/900': ['100644', 'new'] })), 'a checkout').toMatchObject({ armed: [] });
    expect(await difference(() => write(join(main, '.husky/950'), 'new', 0o755)), 'a hook after the last one that is listed').toMatchObject({ armed: ['hooks'], armedFiles: [] });
  });

  it('are those of the newest commit that a branch or tag of the user holds, so a commit of an agent in HEAD hides nothing', async () => {
    commits[theirs] = { ...commits[first], [HOOK]: ['100755', 'planted'] };
    expect(await difference(() => { head = theirs; outside = `${theirs} ${first}\n`; }), 'HEAD alone, as while the user rebases').toEqual(none);
    expect(await difference(() => write(join(main, HOOK), 'planted')), 'the hook of that commit').toEqual({ ...none, armed: ['hooks'], armedFiles: [HOOK] });
    const merge = 'e'.repeat(40);
    commits[merge] = commits[theirs]!;
    head = merge;
    for (const [parents, rows] of [['the user and the agent', `${merge} ${first} ${theirs}\n`], ['the agent and the user', `${merge} ${theirs} ${first}\n${theirs} ${first}\n`]] as const) {
      write(join(main, HOOK), 'one', 0o755);
      outside = rows;
      expect(await difference(() => write(join(main, HOOK), 'planted', 0o755)), `a merge commit in HEAD with the parents ${parents}`).toEqual({ ...none, armed: ['hooks'], armedFiles: [HOOK] });
    }
    head = theirs;
    outside = `${theirs}\n`;
    expect(await difference(() => write(join(main, '.attributes'), 'edit')), 'a commit without a line to one of the user').toEqual({ ...none, armed: ['attributes'], armedFiles: ['.attributes'] });
  });

  it('are the ones behind a link, which counts by where it leads unless the commit holds it', async () => {
    const link = join(common, 'hooks/pre-commit');
    const tools = (content: string, to: string): Record<string, readonly [string, string]> => ({ 'tools/a/run': ['100755', content], 'tools/b/run': ['100755', content], 'tools/now': ['120000', to] });
    commit(first, tools('one', 'a'));
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync('../../tools/now/run', link);
    expect(await difference(() => commit(second, tools('two', 'a'))), 'a checkout changes the script').toMatchObject({ armed: [] });
    expect(await difference(() => commit(first, {})), 'a checkout takes the script away').toMatchObject({ armed: ['hooks'], armedFiles: ['.git/hooks/pre-commit'] });
    commit(second, tools('two', 'a'));
    expect(await difference(() => write(join(main, 'tools/a/run'), 'edited', 0o755)), 'an edit of the script').toEqual({ ...none, armed: ['hooks'], armedFiles: ['tools/a/run'] });
    commit(first, tools('one', 'a'));
    expect(await difference(() => { rmSync(link); symlinkSync('../../tools/b/run', link); }), 'the link leads to another script of the commit').toMatchObject({ armed: ['hooks'], armedFiles: ['.git/hooks/pre-commit'] });
    settings = [['local', join(common, 'config'), 'core.hookspath', 'tools/now']];
    expect(await difference(() => commit(second, tools('one', 'b'))), 'a checkout changes the link that the setting names').toMatchObject({ armed: [] });
    expect(await difference(() => { rmSync(join(main, 'tools/now')); symlinkSync('a', join(main, 'tools/now')); }), 'the same link by hand').toMatchObject({ armed: ['hooks'] });
  });

  it('do not excuse a file of the Git directory', async () => {
    commit(second, { '.git/hooks/pre-commit': ['100755', 'one'] });
    rmSync(join(common, 'hooks/pre-commit'));
    expect(await difference(() => write(join(common, 'hooks/pre-commit'), 'one', 0o755)), 'a commit with such a path').toMatchObject({ armed: ['hooks'], armedFiles: ['.git/hooks/pre-commit'] });
  });

  it('count by their content in a repository without a commit', async () => {
    commits = {};
    expect(await difference(() => write(join(main, HOOK), 'edited', 0o755))).toEqual({ ...none, armed: ['hooks'], armedFiles: [HOOK] });
  });
});

describe('the limits of the hash', () => {
  const LIMITS = { file: 100, bytes: 250, entries: 5, last: 12 };
  const hashFiles = async (paths: readonly string[], limits: WalkLimits): Promise<string> => (await countFiles(paths, limits)).hash;
  const AT = 1_700_000_000;
  let hooks: string;
  /** Writes `content` with the same modification time each time. */
  const put = (name: string, content: string): void => { write(join(hooks, name), content); utimesSync(join(hooks, name), AT, AT); };
  const changes = async (change: () => void): Promise<boolean> => {
    const before = await hashFiles([hooks], LIMITS);
    expect(await hashFiles([hooks], LIMITS), 'the hash of the same state').toBe(before);
    // The clock that stamps a file moves in steps of some milliseconds.
    await new Promise((done) => setTimeout(done, 20));
    change();
    return (await hashFiles([hooks], LIMITS)) !== before;
  };
  beforeEach(() => {
    hooks = join(common, 'hooks');
    mkdirSync(hooks);
  });

  it('a small file counts when it becomes executable', async () => {
    put('pre-commit', 'one');
    expect(await changes(() => chmodSync(join(hooks, 'pre-commit'), 0o755)), 'a hook that Git starts').toBe(true);
    expect(await changes(() => chmodSync(join(hooks, 'pre-commit'), 0o700)), 'a mode that makes no difference to Git').toBe(false);
  });

  it('a file over the limit counts its changes at the same length and time, and its mode', async () => {
    put('pre-commit', 'a'.repeat(101));
    expect(await changes(() => put('pre-commit', 'b'.repeat(101))), 'another content').toBe(true);
    expect(await changes(() => chmodSync(join(hooks, 'pre-commit'), 0o755)), 'an executable file').toBe(true);
  });

  it('a small file is read after large ones, up to the limit of all bytes', async () => {
    for (const name of ['a1', 'a2', 'a3']) put(name, 'a'.repeat(101));
    for (const name of ['b1', 'b2', 'b3']) put(name, 'b'.repeat(99));
    const before = await hashFiles([hooks], { ...LIMITS, entries: 20 });
    put('b1', 'b'.repeat(99));
    expect(await hashFiles([hooks], { ...LIMITS, entries: 20 }), 'the same content written again in a file that is read').toBe(before);
    put('b3', 'c'.repeat(99));
    expect(await hashFiles([hooks], { ...LIMITS, entries: 20 }), 'another content in the file past the limit of all bytes').not.toBe(before);
    put('b3', 'b'.repeat(99));
    expect(await hashFiles([hooks], { ...LIMITS, entries: 20 }), 'the first content written again in that file, which is not read').not.toBe(before);
  });

  it('a directory with very many entries has a hash', async () => {
    const held = new Map<string, Held>(Array.from({ length: 100_000 }, (_, i) => [String(i), { mode: '100644', oid: 'a'.repeat(40) }]));
    const count = (names: ReadonlyMap<string, Held>): Promise<{ readonly hash: string }> => countFiles([hooks], { ...LIMITS, last: 200_000 }, { at: async (path) => (path === hooks ? names : undefined) });
    const before = (await count(held)).hash;
    held.delete('0');
    expect((await count(held)).hash, 'one entry less').not.toBe(before);
  });

  it('files past the number of entries that are read count their changes', async () => {
    for (let i = 0; i < 6; i += 1) put(`a${i}`, 'a');
    put('pre-commit', 'one');
    expect(await changes(() => put('pre-commit', 'two')), 'another content at the same length and time').toBe(true);
    expect(await changes(() => put('pre-push', 'new')), 'a new file').toBe(true);
  });

  it('past the last entry a directory counts what comes and goes, and its own files come before its directories', async () => {
    for (let i = 0; i < 20; i += 1) put(join('a', `${i}`), 'a');
    put('pre-commit', 'one');
    expect(await changes(() => put('pre-commit', 'two')), 'a hook next to a directory with many files').toBe(true);
    expect(await changes(() => put(join('a', 'x'), 'new')), 'a file added to that directory').toBe(true);
    expect(await changes(() => rmSync(join(hooks, 'a', 'x'))), 'a file removed from it').toBe(true);
  });

  it('a file deep below the directory counts', async () => {
    const deep = Array.from({ length: 40 }, (_, i) => `d${i}`).join('/');
    write(join(hooks, deep, 'lib'), 'one');
    const before = await hashFiles([hooks], { ...LIMITS, entries: 100, last: 200 });
    write(join(hooks, deep, 'lib'), 'two');
    expect(await hashFiles([hooks], { ...LIMITS, entries: 100, last: 200 })).not.toBe(before);
  });

  it('a link back into the walk ends it, and a second link to a directory does not', async () => {
    put('pre-commit', 'one');
    symlinkSync(hooks, join(hooks, 'again'));
    expect(await changes(() => put('pre-commit', 'two'))).toBe(true);
    write(join(root, 'lib/run'), 'lib');
    symlinkSync(join(root, 'lib'), join(hooks, 'lib'));
    symlinkSync(join(root, 'lib'), join(hooks, 'lib2'));
    expect(await changes(() => { rmSync(join(hooks, 'lib2')); symlinkSync(hooks, join(hooks, 'lib2')); }), 'the second link leads back').toBe(true);
  });

  it('a copy and a restore of an ordinary repository change nothing', async () => {
    write(join(common, 'hooks/pre-commit'), '#!/bin/sh\n', 0o755); write(join(common, 'hooks/lib/run'), 'echo\n'); write(join(common, 'config'), '[core]\n');
    settings = [['local', join(common, 'config'), 'core.hookspath', '.husky']];
    write(join(main, '.husky/pre-commit'), '#!/bin/sh\n', 0o755);
    const times = statSync(join(common, 'hooks/pre-commit'));
    expect(await armedBy(() => { renameSync(main, join(root, 'backup')); cpSync(join(root, 'backup'), main, { recursive: true }); })).toEqual([]);
    expect(statSync(join(common, 'hooks/pre-commit')).ctimeMs, 'the copy has other times').not.toBe(times.ctimeMs);
  });
});

describe('the saved snapshot of a swarm', () => {
  const VALUES = ['configHash', 'hooksHash', 'infoAttributesHash', 'userConfigHash'] as const;
  let state: InMemoryCaptureState;
  let service: GitCaptureService;
  let user: string;
  const reasons = async (): Promise<unknown[]> => (await service.compareRepo('sw1')).map((reason) => [reason.id, ...((reason.evidence['changed'] as unknown) instanceof Array ? (reason.evidence['changed'] as string[]) : [])]);

  beforeEach(async () => {
    state = new InMemoryCaptureState();
    user = join(home, 'CLAUDE.md');
    write(user, 'user instructions\n');
    write(join(common, 'config'), '[core]\n');
    write(join(main, '.husky/pre-commit'), 'one', 0o755);
    settings = [['local', join(common, 'config'), 'core.hookspath', '.husky']];
    const facts = { swarm: () => ({ goal: 'goal', repository: { path: main, baseCommit: 'a'.repeat(40) }, agents: [] }), callerSessionOf: () => undefined } as unknown as ReviewSwarmFacts;
    service = new GitCaptureService({ facts, store: new InMemoryChangesetStore(), loader: { load: async () => policySnapshot() }, state, dataDir: join(root, 'data'), userConfigPaths: () => [user], exec });
    await service.prepare('sw1');
  });

  it.each(VALUES)('takes the present %s as the baseline of an earlier version, once, and compares the rest', async (name) => {
    state.putSnapshot({ ...state.snapshot('sw1')!, [name]: 'v2:counted-in-another-way' });
    refs = { ...refs, 'refs/heads/other': 'b'.repeat(40) };
    expect(await reasons(), 'the refs are compared, the value is not').toEqual([['repo.ref_moved']]);
    for (const change of [() => write(join(common, 'config'), '[core]\n\tbare = false\n'), () => write(join(main, '.husky/pre-commit'), 'two'), () => write(join(common, 'info/attributes'), '*.txt text\n'), () => write(user, 'other instructions\n')]) change();
    expect(await reasons(), 'every value is compared from then on').toEqual([['repo.armed', 'config', 'hooks', 'attributes'], ['repo.ref_moved'], ['reviewer.user_config_changed']]);
  });

  it('an earlier version of one value leaves the others compared', async () => {
    state.putSnapshot({ ...state.snapshot('sw1')!, configHash: 'v2:counted-in-another-way' });
    write(join(main, '.husky/pre-commit'), 'two');
    expect(await reasons()).toEqual([['repo.armed', 'hooks']]);
  });

  it('without the lists of the files each changed value counts', async () => {
    const { places: _places, ...rest } = state.snapshot('sw1')!;
    state.putSnapshot(rest);
    expect(await reasons(), 'nothing changed').toEqual([]);
    rmSync(join(main, '.husky/pre-commit'));
    expect(await reasons(), 'a hook is gone').toEqual([['repo.armed', 'hooks']]);
  });

  it('accepts a moved branch from an alert that is older than the version', async () => {
    refs = { 'refs/heads/main': 'b'.repeat(40) };
    const shown = repoDifferenceHash(await service.compareRepo('sw1'));
    const { configHash: _config, ...rest } = state.snapshot('sw1')!;
    state.putSnapshot({ ...rest, configHash: 'v2:counted-in-another-way' });
    await service.acceptRepoChange('sw1', shown);
    expect(await reasons(), 'nothing differs from the accepted state').toEqual([]);
  });

  it('a merge by the app moves its branch and hides no other change', async () => {
    const [old, tip] = ['a'.repeat(40), 'b'.repeat(40)];
    commit(old, { '.husky/pre-commit': ['100755', 'one'] });
    await service.prepare('sw1');
    commit(tip, { '.husky/pre-commit': ['100755', 'two'] });
    refs = { 'refs/heads/main': tip };
    write(join(common, 'hooks/pre-push'), 'planted during the merge', 0o755);
    expect(await service.refreshRef('sw1', 'refs/heads/main', old, tip)).toBe(true);
    const found = await service.compareRepo('sw1');
    expect(found.map((reason) => [reason.id, reason.evidence['files']]), 'the hook of the merge is no change').toEqual([['repo.armed', ['.git/hooks/pre-push']]]);
  });

  it('names the hooks that came with a moved branch, and gives the reason the same hash after another checkout', async () => {
    commit('a'.repeat(40), { '.husky/pre-commit': ['100755', 'one'] });
    await service.prepare('sw1');
    commit('b'.repeat(40), { '.husky/pre-commit': ['100755', 'two'] });
    refs = { 'refs/heads/main': 'b'.repeat(40) };
    const moved = await service.compareRepo('sw1');
    expect(moved.map((reason) => [reason.id, reason.evidence['files']])).toEqual([['repo.ref_moved', ['.husky/pre-commit']]]);
    commit('c'.repeat(40), { '.husky/pre-commit': ['100755', 'one'] });
    const later = await service.compareRepo('sw1');
    expect([later[0]?.evidence['files'], repoDifferenceHash(later)], 'the user checks out another branch').toEqual([undefined, repoDifferenceHash(moved)]);
  });

  it('names the hooks of new commits also while the checkout does not hold them, and gives another hook another hash', async () => {
    const [old, tip] = ['a'.repeat(40), 'b'.repeat(40)];
    commit(old, { '.husky/pre-commit': ['100755', 'one'] });
    await service.prepare('sw1');
    refs = { 'refs/heads/main': old, 'refs/tags/v9': tip, 'refs/replace/1': 'c'.repeat(40) };
    logged = ['.husky/lib', '.husky/pre-commit'];
    const found = await service.compareRepo('sw1');
    expect(found.map((reason) => [reason.id, reason.evidence['committed'], reason.evidence['files']])).toEqual([['repo.ref_moved', ['.husky/pre-commit', '.husky/lib'], undefined]]);
    const call = calls.find((args) => args.includes('log'))!;
    expect([call.slice(call.indexOf('--diff-merges=first-parent') + 1)], 'the new commits without those of the saved branches, in the folder of the hooks').toEqual([[tip, '--ignore-missing', '--not', old, '--', '.husky', '.husky/pre-commit']]);
    logged = ['.husky/pre-push'];
    expect(repoDifferenceHash(await service.compareRepo('sw1')), 'an accept covers the files that the alert names').not.toBe(repoDifferenceHash(found));
    logged = undefined;
    expect((await service.compareRepo('sw1')).map((reason) => reason.evidence['committed']), 'Git cannot read a new commit').toEqual([['.husky/pre-commit', '.husky']]);
  });

  it('a repository that Git cannot read after a change of its configuration has a changed configuration', async () => {
    const included = join(main, '.gitconfig');
    settings = [...settings, ['local', join(common, 'config'), 'include.path', included]];
    commit('a'.repeat(40), { '.gitconfig': ['100644', 'one'], '.husky/pre-commit': ['100755', 'one'] });
    await service.prepare('sw1');
    refusal = 'Repository configuration key is not valid UTF-8';
    write(join(main, '.husky/pre-commit'), 'as another commit has it', 0o755);
    await expect(service.compareRepo('sw1'), 'only a tracked hook differs, as after a checkout').rejects.toThrow(refusal);
    write(join(common, 'config'), 'a key that is not valid');
    write(join(common, 'hooks/pre-commit'), 'planted', 0o755);
    const [armed, ...others] = await service.compareRepo('sw1');
    expect([others, armed?.id, armed?.evidence['changed'], armed?.evidence['files'], armed?.evidence['unreadable']]).toEqual([[], 'repo.armed', ['config', 'hooks'], ['.git/hooks/pre-commit', '.git/config'], refusal]);
    await expect(service.acceptRepoChange('sw1', repoDifferenceHash([armed!])), 'the accept says what to do').rejects.toThrow('restore or correct .git/hooks/pre-commit, .git/config');
    write(join(common, 'config'), '[core]\n');
    rmSync(join(common, 'hooks'), { recursive: true });
    write(included, 'two');
    expect((await service.compareRepo('sw1')).map((reason) => reason.evidence['files']), 'a file that the configuration includes').toEqual([['.gitconfig']]);
    state.putSnapshot({ ...state.snapshot('sw1')!, configHash: 'v2:counted-in-another-way' });
    await expect(service.compareRepo('sw1'), 'a snapshot of another version says nothing').rejects.toThrow(refusal);
  });

  it('the first comparison after an update keeps a branch that a merge of the app moved meanwhile', async () => {
    const [old, tip] = ['a'.repeat(40), 'b'.repeat(40)];
    state.putSnapshot({ ...state.snapshot('sw1')!, configHash: 'v2:counted-in-another-way' });
    const comparison = service.compareRepo('sw1');
    refs = { 'refs/heads/main': tip };
    expect(await service.refreshRef('sw1', 'refs/heads/main', old, tip)).toBe(true);
    await comparison;
    expect(await reasons(), 'the next comparison').toEqual([]);
  });

  it('a swarm without a snapshot is told apart from a comparison that failed', async () => {
    await expect(service.compareRepo('other')).rejects.toBeInstanceOf(NoSnapshotError);
    refusal = 'the call timed out';
    await expect(service.compareRepo('sw1'), 'nothing changed').rejects.not.toBeInstanceOf(NoSnapshotError);
  });
});
