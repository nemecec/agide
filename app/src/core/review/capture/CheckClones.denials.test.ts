import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDirs, tempDir } from '../../fixtures/tempTrees';
import { cloneDenialNote, cacheReadRules, CheckClones, CloneError, denialBelow, prune, type CheckClonesOptions } from './CheckClones';

afterEach(removeTempDirs);

const FILES = ['entry', '.env', 'a/.env', 'a/b/key.pem', 'a/b/key.pem.txt', 'c/Upper.PEM', 'd/server.pem/inner', 'e/credentials/key', 'e/token7', 'e/tokenx', 'private/one', 'private-notes/two', 'f/[id]/three', 'f/i/four'];

function tree(root: string, files: readonly string[] = FILES): string {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), 'x');
  }
  return root;
}

const listed = (root: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));

/** What a denial does to a clone of `FILES` from `cache`: the files it removes, or that the cache is refused. */
async function effect(pattern: string, cache: string): Promise<string[] | 'refused'> {
  const denial = denialBelow(pattern, [cache]);
  if (denial === 'covers') return 'refused';
  const clone = tree(tempDir('clone-denials'));
  await prune(clone, [denial]);
  const left = listed(clone);
  return FILES.filter((file) => !left.includes(file));
}

const NONE: string[] = [];
const PEM = ['a/b/key.pem', 'c/Upper.PEM', 'd/server.pem/inner'];

describe.each([
  ['macOS', '/Users/u', 'Library/Caches/pip'],
  ['Linux', '/home/u', '.cache/pip'],
])('a read denial and a cache on %s', (_system, home, pip) => {
  const npm = '.npm/_cacache';
  it.each<[string, string, string[] | 'refused']>([
    // A pattern that matches at any depth removes what it matches.
    ['**/.env', npm, ['.env', 'a/.env']],
    ['**/.env', pip, ['.env', 'a/.env']],
    ['**/*.pem', npm, PEM],
    ['**/*.pem', pip, PEM],
    ['**/*.pem/**', npm, PEM],
    ['**/a/**/.env', npm, ['a/.env']],
    ['**/a/**/*.pem', npm, ['a/b/key.pem']],
    ['.npm/**/b', npm, ['a/b/key.pem', 'a/b/key.pem.txt']],
    ['**/credentials', npm, ['e/credentials/key']],
    ['**/e/token?', npm, ['e/token7', 'e/tokenx']],
    ['**/e/token[0-9]', npm, ['e/token7']],
    ['**/e/token[A-b]', npm, ['e/tokenx']],
    ['**/e/token[a-f]', npm, NONE],
    ['**/e/token[W-Z]', npm, ['e/tokenx']],
    ['**/f/[id]', npm, ['f/[id]/three', 'f/i/four']],
    ['.npm/*/private-*', npm, ['private-notes/two']],
    ['.npm/_cacache/private-*', npm, ['private-notes/two']],
    ['.npm/_cacache/*', npm, FILES],
    ['**/entry*', npm, ['entry']],
    // A `*` stands for one level.
    ['.npm/*/.env', npm, ['.env']],
    ['*/.env', npm, NONE],
    ['*.pem', npm, NONE],
    ['private-*', npm, NONE],
    ['private-*', pip, NONE],
    ['*cacache', npm, NONE],
    ['work/**/.env', npm, NONE],
    // One that matches the cache or a directory above it refuses the cache.
    ['.npm/**', npm, 'refused'],
    ['.npm/**', pip, NONE],
    ['.npm/_cacache/**', npm, 'refused'],
    ['.*', npm, 'refused'],
    ['**', npm, 'refused'],
    ['**', pip, 'refused'],
    ['**/**', npm, 'refused'],
    ['*', npm, 'refused'],
    ['*/_cacache', npm, 'refused'],
    ['**/_cacache', npm, 'refused'],
    ['**/*cache*', npm, 'refused'],
    ['.np?', npm, 'refused'],
    ['.[a-n]pm', npm, 'refused'],
    ['.[o-z]pm', npm, NONE],
    // A path without a wildcard refuses the cache it holds and the cache that holds it.
    ['.npm', npm, 'refused'],
    ['.npm', pip, NONE],
    ['.npm/_cacache', npm, 'refused'],
    ['.npm/_cacache/private', npm, 'refused'],
    ['.npm/_cacache-old', npm, NONE],
    ['.np', npm, NONE],
    // Letter case tells no two names apart.
    ['.NPM', npm, 'refused'],
    ['.N*', npm, 'refused'],
    ['**/.ENV', npm, ['.env', 'a/.env']],
    ['**/*.Pem', npm, PEM],
    ['**/UPPER.pem', npm, ['c/Upper.PEM']],
    // A form that is not understood refuses each cache that its fixed text can reach.
    ['**.pem', npm, 'refused'],
    ['.npm/_cacache/a**', npm, 'refused'],
    ['.npm/_cacache/[z-a]', npm, 'refused'],
    ['**/[]', npm, 'refused'],
    ['**/[a', npm, 'refused'],
    ['**/x[+-9]y', npm, 'refused'],
    ['**/[a/b]', npm, 'refused'],
    ['.NPM/***/x', npm, 'refused'],
    ['work/a**b', npm, NONE],
    ['work/[z-a]/.env', npm, NONE],
  ])('%s and %s', async (pattern, cache, expected) => {
    expect(await effect(`${home}/${pattern}`, `${home}/${cache}`), 'the removed files, or the refusal').toEqual(expected);
  });

  it('refuses every cache for the root and a pattern over everything', async () => {
    for (const pattern of ['/', '/**', '/*', `${home}`, `/*/u/**`]) expect(await effect(pattern, `${home}/${npm}`), pattern).toBe('refused');
  });
});

it('compares every spelling of the cache', async () => {
  const denial = denialBelow('/home/u/.npm/**/.env', ['/disk/npm/_cacache', '/home/u/.npm/_cacache']);
  const clone = tree(tempDir('clone-spellings'), ['a/.env', 'entry']);
  await prune(clone, [denial as Exclude<typeof denial, 'covers'>]);
  expect(listed(clone), 'the match under the second spelling is gone').toEqual(['entry']);
  expect(denialBelow('/home/u/.npm', ['/disk/npm/_cacache', '/home/u/.npm/_cacache']), 'a denial of the second spelling').toBe('covers');
});

it('finds a name in its other Unicode form and lets a wildcard stand for any length outside ASCII', async () => {
  for (const pattern of ['k\u00e9y', 'ke\u0301y', 'K\u00c9Y', 'k?y', 'k??y', 'k*y', 'ke*y', '[k]?y']) {
    const clone = tree(tempDir('clone-unicode'), ['ke\u0301y', 'other']);
    const denial = denialBelow(`/home/u/**/${pattern}`, ['/home/u/.npm']);
    await prune(clone, [denial as Exclude<typeof denial, 'covers'>]);
    expect(listed(clone), pattern).toEqual(['other']);
  }
});

it('matches a name with many wildcards in a time that does not grow with their number', async () => {
  const clone = tree(tempDir('clone-stars'), ['a'.repeat(250)]);
  const denial = denialBelow(`/home/u/**/${'*a'.repeat(60)}*b`, ['/home/u/.npm']);
  const started = performance.now();
  await prune(clone, [denial as Exclude<typeof denial, 'covers'>]);
  expect(listed(clone), 'the name does not match').toHaveLength(1);
  expect(performance.now() - started, 'milliseconds').toBeLessThan(1_000);
});

describe('the clones of a run under read denials', () => {
  function rig(patch: Partial<CheckClonesOptions> = {}) {
    const root = realpathSync(tempDir('clone-denied'));
    const home = join(root, 'home');
    const cache = tree(join(home, '.npm', '_cacache'));
    const denied: string[] = [];
    const clones = new CheckClones({
      root: join(root, 'clones'),
      clone: async (source, destination) => cpSync(source, destination, { recursive: true }),
      probe: async () => undefined,
      readPolicy: () => ({ denied, writable: [], complete: true }),
      ...patch,
    });
    const project = { markers: new Set(['package.json']), words: new Set<string>(), programs: new Set<string>() };
    return { root, home, cache, denied, clones, create: (id = 'run') => clones.create(id, { host: { home, env: {} }, project, current: {}, signal: new AbortController().signal }) };
  }
  const refused = (promise: Promise<unknown>): Promise<CloneError> => promise.then(() => Promise.reject(new Error('expected a refusal')), (error: unknown) => error as CloneError);

  it('hold no match of a pattern, and the cache keeps it', async () => {
    const r = rig();
    r.denied.push(join(r.home, '**', '.env'), join(r.home, '**', '*.pem'), join(r.home, 'private-*'));
    const run = await r.create();
    const removed = ['.env', 'a/.env', ...PEM];
    expect(listed(join(run.directory, 'npm', '_cacache')).sort(), 'the clone').toEqual(FILES.filter((file) => !removed.includes(file)).sort());
    expect(run.files, 'the count of the files that remain').toBe(FILES.length - removed.length);
    expect(run.deniedEntries).toBe(5);
    expect(cloneDenialNote(run)).toContain('extraDenyRead removed 5');
    expect(listed(r.cache).sort(), 'the cache').toEqual([...FILES].sort());
  });

  it('hold no directory with the name of a credential file that a pattern denies, and no credential file in another letter case', async () => {
    const r = rig();
    tree(r.cache, ['g/Gradle.properties', 'g/.NPMRC', 'g/.SSH/key', 'g/kept']);
    r.denied.push(join(r.home, '**', 'credentials'));
    const left = listed(join((await r.create()).directory, 'npm', '_cacache'));
    expect(left.filter((file) => file.startsWith('g/') || file.startsWith('e/credentials')), 'the credentials').toEqual(['g/kept']);
  });

  it('hold a directory with the name of a credential file that no pattern denies', async () => {
    const r = rig();
    expect(listed(join((await r.create()).directory, 'npm', '_cacache')), 'a package named credentials').toContain('e/credentials/key');
  });

  it('are refused when a match cannot be removed', async () => {
    const r = rig({ removeTree: async (path) => (path.endsWith('.env') ? Promise.reject(new Error('EPERM: operation not permitted')) : rmSync(path, { recursive: true, force: true })) });
    r.denied.push(join(r.home, '**', '.env'));
    const error = await refused(r.create());
    expect(error, 'the refusal').toBeInstanceOf(CloneError);
    expect([error.message, error.detail], 'the reason and the text for the log').toEqual(['a file that a check may not read could not be removed from a cache clone', '.env: EPERM: operation not permitted']);
    expect(readdirSync(join(r.root, 'clones')), 'no clone stays').toEqual([]);
  });

  it('name the denial and the setting in the log only', async () => {
    const r = rig();
    const denial = join(r.home, '.n*');
    r.denied.push(denial);
    const error = await refused(r.create());
    expect(error.message, 'the reason').toBe('the npm cache is unavailable: it overlaps a denied read location');
    expect(error.detail, 'the text for the log').toContain(`the read denial ${denial} applies to the cache ${r.cache}; extraDenyRead`);
  });

  it('follow each link on the way of the cache for the denials', async () => {
    const r = rig();
    const middle = join(r.root, 'middle');
    renameSync(join(r.home, '.npm'), join(r.root, 'disk'));
    mkdirSync(middle);
    symlinkSync(join(r.root, 'disk'), join(middle, 'npm'));
    symlinkSync(join(middle, 'npm'), join(r.home, '.npm'));
    r.denied.push(join(middle, '**', '.env'));
    expect(listed(join((await r.create()).directory, 'npm', '_cacache')).filter((file) => file.endsWith('.env')), 'matches under the place between the links').toEqual([]);
    r.denied.push(join(middle, 'n*'));
    expect((await refused(r.create('again'))).message, 'a pattern over the place between the links').toContain('overlaps a denied read location');
  });

  it('refuse a denial that is no absolute path and a pattern that goes up', () => {
    const r = rig();
    for (const denied of ['**/.env', '~/**/.env', '/elsewhere/*/../x', '/elsewhere/**/../../x']) expect(cacheReadRules(r.cache, r.cache, { denied: [denied], writable: [], complete: true }).refusal, denied).toBe('it overlaps a denied read location');
  });
});

it('removes matches from a read-only directory', async () => {
  const clone = tree(tempDir('clone-read-only'), ['module/testdata/key.pem', 'module/testdata/config.toml', 'module/testdata/kept']);
  chmodSync(join(clone, 'module', 'testdata'), 0o555);
  const denial = denialBelow('/home/u/**/*.pem', ['/home/u/go/pkg/mod']);
  const modes: number[] = [];
  const remaining = await prune(clone, [denial as Exclude<typeof denial, 'covers'>], async (path) => {
    modes.push(statSync(dirname(path)).mode & 0o700);
    rmSync(path);
  });
  expect([listed(clone), remaining], 'what remains, and its count').toEqual([['module/testdata/kept'], 1]);
  expect(modes, 'the directory of each removed file is writable').toEqual([0o700, 0o700]);
});

it.runIf(process.platform === 'linux')('refuses a clone with a match whose name is not valid UTF-8', async () => {
  const clone = tempDir('clone-invalid-name');
  const name = Buffer.concat([Buffer.from(`${clone}/`), Buffer.from([0xff]), Buffer.from('.pem')]);
  writeFileSync(name, 'x');
  const denial = denialBelow('/home/u/**/*.pem', ['/home/u/.npm']);
  await expect(prune(clone, [denial as Exclude<typeof denial, 'covers'>]), 'the removal').rejects.toBeInstanceOf(CloneError);
  expect(existsSync(name), 'the file that could not be named').toBe(true);
});


it('counts denied subtrees separately from default exclusions', async () => {
  const root = tree(tempDir('clone-denial-count'), ['private/a', 'private/b', 'keep', '.npmrc']);
  const denied = denialBelow('/cache/private*', ['/cache']);
  if (denied === 'covers') throw new Error('Expected a subtree denial');
  const removed = { deniedEntries: 0 };
  expect(await prune(root, [denied], undefined, removed)).toBe(1);
  expect(removed.deniedEntries).toBe(1);
  expect(cloneDenialNote(removed)).toBe('note: extraDenyRead removed 1 files or subtrees from cache clones\n');
  expect(cloneDenialNote({ deniedEntries: 0 })).toBe('');
});
