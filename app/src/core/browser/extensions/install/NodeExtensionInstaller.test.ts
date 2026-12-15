import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../../../store/Store';
import { EXTENSION_CATALOG } from '../catalog';
import { newDeveloperKey, sharedDeveloperKey } from '../developerKeyFixture';
import { FIXTURE_FILES, describeExtensionInstallerContract, fixtureManifest, type InstallerHarness } from '../extensionInstallerContract';
import { pendingRow, refusedRow } from '../extensionStoreContract';
import { DEFAULT_EXTENSION_SETTINGS, type ResolvedExtensionSettings } from '../settings';
import { SqliteExtensionStore } from '../store/SqliteExtensionStore';
import { DAMAGED_RECORD, ExtensionError, isDamaged, type ExtensionVersion } from '../types';
import { NodeBrowserData } from './browserFolderFixture';
import { NodeExtensionInstaller } from './NodeExtensionInstaller';
import { removeTrees } from '../../../fixtures/tempTrees';
import { sharedSigningKey } from './verifiedContentsFixture';

/** A test can make the look at a path fail with an error of the system. */
const faults = vi.hoisted(() => ({ lstat: undefined as ((path: string) => Error | undefined) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = (async (...args: Parameters<typeof original.lstat>) => {
    const error = faults.lstat?.(String(args[0]));
    if (error !== undefined) throw error;
    return original.lstat(...args);
  }) as typeof original.lstat;
  return { ...original, lstat };
});

const LIMITS = { maxFiles: 20, maxBytes: 10_000 };
const makeFifo = (path: string): void => void execFileSync('/usr/bin/mkfifo', [path]);

const bases: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  faults.lstat = undefined;
  try {
    for (const close of closers.splice(0)) close();
  } finally {
    removeTrees(...bases.splice(0));
  }
});

/** Makes a directory tree writable and removes it, for a folder that the store locked. */
function removeLockedSync(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) removeLockedSync(join(path, name));
  }
  rmSync(path, { recursive: true, force: true });
}

function filesUnder(directory: string, prefix = ''): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? filesUnder(join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))
    .sort();
}

interface Parts {
  readonly base: string;
  readonly dataDir: string;
  readonly db: Database;
  readonly store: SqliteExtensionStore;
  readonly browsers: NodeBrowserData;
  readonly installer: NodeExtensionInstaller;
  readonly developer: ReturnType<typeof sharedDeveloperKey>;
  readonly second: ReturnType<typeof newDeveloperKey> | undefined;
  readonly storeRoot: string;
  setSettings(change: Partial<ResolvedExtensionSettings>): void;
}

function parts(options: { readonly withSecondExtension?: boolean } = {}): Parts {
  const base = mkdtempSync(join(tmpdir(), 'agide-ext-node-'));
  bases.push(base);
  const developer = sharedDeveloperKey();
  const second = options.withSecondExtension === true ? newDeveloperKey() : undefined;
  const dataDir = join(base, 'data');
  mkdirSync(dataDir);
  const db = openStore(':memory:');
  closers.push(() => db.close());
  const store = new SqliteExtensionStore(db);
  const browsers = new NodeBrowserData({ chrome: join(base, 'Chrome'), ardia: join(base, 'Ardia') }, developer.id, sharedSigningKey(), { makeFifo });
  let settings: ResolvedExtensionSettings = DEFAULT_EXTENSION_SETTINGS;
  const now = Date.parse('2026-12-04T08:00:00.000Z');
  const installer = new NodeExtensionInstaller({
    store,
    dataDir,
    roots: browsers.roots(),
    settings: () => settings,
    now: () => new Date(now),
    catalog: [{ ...EXTENSION_CATALOG[0]!, id: developer.id }, ...(second === undefined ? [] : [{ ...EXTENSION_CATALOG[0]!, id: second.id }])],
    limits: LIMITS,
    webStoreKey: sharedSigningKey().spki,
  });
  return {
    base,
    dataDir,
    db,
    store,
    browsers,
    installer,
    developer,
    second,
    storeRoot: join(dataDir, 'browser-extensions'),
    setSettings: (change) => {
      settings = { ...settings, ...change };
    },
  };
}

function harness(): InstallerHarness {
  const p = parts();
  const folder = (row: ExtensionVersion): string => join(p.dataDir, row.dir);
  const incomingDir = join(p.storeRoot, '.incoming');
  return {
    installer: p.installer,
    store: p.store,
    extensionId: p.developer.id,
    developerKey: p.developer.base64,
    browsers: p.browsers,
    limits: LIMITS,
    setSettings: p.setSettings,
    storedFiles: (row) => filesUnder(folder(row)),
    readStored: (row, path) => {
      const file = join(folder(row), path);
      return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    },
    tamper: (row, path, text) => {
      const file = join(folder(row), path);
      for (let directory = dirname(file); directory.startsWith(folder(row)); directory = dirname(directory)) chmodSync(directory, 0o755);
      if (existsSync(file)) chmodSync(file, 0o644);
      writeFileSync(file, text);
    },
    deleteFolder: (row) => removeLockedSync(folder(row)),
    incoming: () => (existsSync(incomingDir) ? readdirSync(incomingDir).map((name) => `.incoming/${name}`).sort() : []),
    leaveIncomingLeftover: () => {
      const left = join(incomingDir, 'crashed');
      mkdirSync(join(left, 'extracted', 'sub'), { recursive: true });
      writeFileSync(join(left, 'package.crx'), 'x');
      writeFileSync(join(left, 'extracted', 'sub', 'a.js'), 'x');
      chmodSync(join(left, 'package.crx'), 0o444);
      chmodSync(join(left, 'extracted', 'sub', 'a.js'), 0o444);
      chmodSync(join(left, 'extracted', 'sub'), 0o555);
      chmodSync(join(left, 'extracted'), 0o555);
    },
    close: () => removeLockedSync(p.base),
  };
}

describeExtensionInstallerContract('NodeExtensionInstaller', harness);

describe('NodeExtensionInstaller: the files on disk', () => {
  const importVersion = async (p: Parts, version: string, over: { readonly profileFolder?: string; readonly files?: Record<string, string>; readonly id?: string; readonly key?: string } = {}) => {
    const id = over.id ?? p.developer.id;
    const profileFolder = over.profileFolder ?? 'Default';
    p.browsers.add({
      extensionId: id,
      profileFolder,
      version,
      writtenAt: '2026-11-10T08:00:00.000Z',
      files: { 'manifest.json': fixtureManifest(version, { key: over.key ?? p.developer.base64 }), ...(over.files ?? FIXTURE_FILES) },
    });
    return p.installer.importFromProfile({ browser: 'chrome', extensionId: id, profileFolder, version });
  };
  const approve = (p: Parts, row: ExtensionVersion) => p.installer.approve({ extensionId: row.extensionId, version: row.version, treeHash: row.treeHash, acceptedPermissions: [] });
  const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
    try {
      await run();
    } catch (error) {
      if (error instanceof ExtensionError) return `${error.code}${error.reason === undefined ? '' : `:${error.reason}`}`;
      throw error;
    }
    return undefined;
  };
  const folderOf = (p: Parts, row: ExtensionVersion): string => join(p.dataDir, row.dir);

  describe('the store folder', () => {
    it('keeps a version under its id as <version>-<12 hex of the tree hash>, with files 0444 and directories 0555', async () => {
      const p = parts();
      const row = await importVersion(p, '2.0');
      const folder = folderOf(p, row);
      expect(folder, 'the folder').toBe(join(p.storeRoot, p.developer.id, `2.0-${row.treeHash.slice(0, 12)}`));
      expect(lstatSync(folder).mode & 0o777, 'the folder').toBe(0o555);
      expect(lstatSync(join(folder, 'overlay')).mode & 0o777, 'a subfolder').toBe(0o555);
      expect(lstatSync(join(folder, 'background.js')).mode & 0o777, 'a file').toBe(0o444);
      expect(lstatSync(join(folder, 'overlay', 'menu.html')).mode & 0o777, 'a file in a subfolder').toBe(0o444);
    });

    it('keeps the store and the staging folder to the user alone', async () => {
      const p = parts();
      await importVersion(p, '2.0');
      expect(lstatSync(p.storeRoot).mode & 0o077, 'the store folder: nothing for group or others').toBe(0);
      expect(lstatSync(join(p.storeRoot, '.incoming')).mode & 0o777, 'the staging folder').toBe(0o700);
      expect(lstatSync(join(p.storeRoot, p.developer.id)).mode & 0o077, 'the extension folder').toBe(0);
    });

    it('leaves nothing in .incoming after an import, a refused import and a refused copy', async () => {
      const p = parts();
      await importVersion(p, '1.0');
      await importVersion(p, '1.1', { key: Buffer.from('another key').toString('base64') });
      p.browsers.add({ profileFolder: 'Default', version: '1.2', files: { 'manifest.json': fixtureManifest('1.2', { key: p.developer.base64 }), ...FIXTURE_FILES, 'link.js': { link: '/etc/passwd' } } });
      expect(await codeOf(() => p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.2' })), 'a link refuses the copy').toBe('refused:not_regular');
      expect(readdirSync(join(p.storeRoot, '.incoming')), 'the staging folder is empty').toEqual([]);
    });

    it('reads the manifest hash and the size from the files that were kept', async () => {
      const p = parts();
      const row = await importVersion(p, '2.0');
      const kept = filesUnder(folderOf(p, row));
      expect(kept, 'no source map and no _metadata in the folder').not.toContain('popup.js.map');
      expect(kept.some((path) => path.startsWith('_metadata/')), 'no _metadata').toBe(false);
      const bytes = kept.reduce((sum, path) => sum + readFileSync(join(folderOf(p, row), path)).length, 0);
      expect(row.bytes, 'the size of what is kept').toBe(bytes);
    });

    it('refuses a record of the files that is present and unusable, as a refused row with no folder', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '2.0', contents: 'absent', files: { 'manifest.json': fixtureManifest('2.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      mkdirSync(join(p.browsers.directoryOf('Default', '2.0'), '_metadata'));
      writeFileSync(join(p.browsers.directoryOf('Default', '2.0'), '_metadata', 'verified_contents.json'), 'not JSON');
      const row = await p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '2.0' });
      expect(row, 'refused').toMatchObject({ state: 'refused', verification: 'none', refusal: expect.stringContaining('verified_contents.json') });
      expect(existsSync(folderOf(p, row)), 'no folder').toBe(false);
    });

    it('does not follow a link in place of the version folder, and says Chrome has no such version', async () => {
      const p = parts();
      await importVersion(p, '2.0', { profileFolder: 'Real' });
      mkdirSync(join(p.browsers.dirOf('chrome'), 'Linked', 'Extensions', p.developer.id), { recursive: true });
      symlinkSync(p.browsers.directoryOf('Real', '2.0'), join(p.browsers.dirOf('chrome'), 'Linked', 'Extensions', p.developer.id, '2.0_0'));
      expect(await codeOf(() => p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Linked', version: '2.0' })), 'a link').toBe('not_found');
      expect(await codeOf(() => p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: '..', version: '2.0' })), 'a profile name that is a path').toBe('not_found');
    });

    it('copies an Ardia version into the store with the files of the Ardia folder', async () => {
      const p = parts();
      p.browsers.add({ browser: 'ardia', profileFolder: 'Profile 1', version: '3.0', writtenAt: '2026-11-12T08:00:00.000Z', files: { 'manifest.json': fixtureManifest('3.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const row = await p.installer.importFromProfile({ browser: 'ardia', extensionId: p.developer.id, profileFolder: 'Profile 1', version: '3.0' });
      expect(row, 'the row').toMatchObject({ state: 'pending', source: { kind: 'ardia_profile', profile: 'Profile 1', writtenAt: '2026-11-12T08:00:00.000Z' } });
      expect(readFileSync(join(folderOf(p, row), 'background.js'), 'utf8'), 'a file of the Ardia folder').toBe(FIXTURE_FILES['background.js']);
    });

    it('says a browser without a data folder has no such version', async () => {
      const p = parts();
      p.browsers.add({ browser: 'ardia', profileFolder: 'Default', version: '3.0', files: { 'manifest.json': fixtureManifest('3.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const chromeOnly = new NodeExtensionInstaller({ store: p.store, dataDir: p.dataDir, roots: [{ browser: 'chrome', dir: p.browsers.dirOf('chrome') }], settings: () => DEFAULT_EXTENSION_SETTINGS, now: () => new Date(), catalog: [{ ...EXTENSION_CATALOG[0]!, id: p.developer.id }] });
      const error = await chromeOnly.importFromProfile({ browser: 'ardia', extensionId: p.developer.id, profileFolder: 'Default', version: '3.0' }).catch((failure: unknown) => failure);
      expect([(error as ExtensionError).code, (error as ExtensionError).message], 'no Ardia folder is given').toEqual(['not_found', 'Ardia has no such version of the extension.']);
      expect(await chromeOnly.scan(), 'the scan reads the given folders only').toEqual([]);
    });
  });

  describe('operations that change the store', () => {
    it('runs two imports one after the other, so the later version replaces the earlier pending one with no conflict', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      p.browsers.add({ profileFolder: 'Default', version: '2.0', files: { 'manifest.json': fixtureManifest('2.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const request = (version: string) => ({ browser: 'chrome' as const, extensionId: p.developer.id, profileFolder: 'Default', version });
      const [first, second] = await Promise.all([p.installer.importFromProfile(request('1.0')), p.installer.importFromProfile(request('2.0'))]);
      expect([first.state, second.state], 'both imports finish').toEqual(['pending', 'pending']);
      expect(p.store.list().map((row) => row.version), 'the later one is the pending row').toEqual(['2.0']);
      expect(readdirSync(join(p.storeRoot, p.developer.id)), 'one folder is kept').toEqual([`2.0-${second.treeHash.slice(0, 12)}`]);
    });

    it('runs an approval and a discard that were started together in the order they were started', async () => {
      const p = parts();
      const row = await importVersion(p, '1.0');
      const results = await Promise.allSettled([approve(p, row), p.installer.discard({ extensionId: row.extensionId, version: row.version, treeHash: row.treeHash })]);
      expect(results.map((result) => result.status), 'the approval first, so the discard of an approved row is a conflict').toEqual(['fulfilled', 'rejected']);
      expect(p.store.approved(p.developer.id)?.version, 'the approved row stays').toBe('1.0');
      expect(existsSync(folderOf(p, row)), 'and so does its folder').toBe(true);
    });

    it('refuses to approve a pending version whose files changed on disk since the import, and keeps it pending', async () => {
      const p = parts();
      const row = await importVersion(p, '1.0');
      const file = join(folderOf(p, row), 'background.js');
      chmodSync(folderOf(p, row), 0o755);
      chmodSync(file, 0o644);
      writeFileSync(file, '// changed after the import\n');
      expect(await codeOf(() => approve(p, row)), 'a conflict').toBe('conflict');
      expect(p.store.pending(p.developer.id)?.version, 'still pending').toBe('1.0');
      expect(p.store.approved(p.developer.id), 'not approved').toBeUndefined();
    });

    it('answers not_found for a version other than the pending one before it looks at the folder', async () => {
      const p = parts();
      const row = await importVersion(p, '1.0');
      removeLockedSync(folderOf(p, row));
      expect(await codeOf(() => p.installer.approve({ extensionId: row.extensionId, version: '1.1', treeHash: row.treeHash, acceptedPermissions: [] })), 'no such version waits').toBe('not_found');
    });

    it('refuses to approve a pending version whose folder is gone', async () => {
      const p = parts();
      const row = await importVersion(p, '1.0');
      removeLockedSync(folderOf(p, row));
      expect(await codeOf(() => approve(p, row)), 'a conflict').toBe('conflict');
      expect(p.store.pending(p.developer.id)?.state, 'still pending').toBe('pending');
    });

    it('refuses to roll back to a previous version whose files changed on disk, and leaves both rows as they are', async () => {
      const p = parts();
      const first = await approve(p, await importVersion(p, '1.0'));
      await approve(p, await importVersion(p, '2.0'));
      const file = join(folderOf(p, first), 'background.js');
      chmodSync(folderOf(p, first), 0o755);
      chmodSync(file, 0o644);
      writeFileSync(file, '// changed\n');
      expect(await codeOf(() => p.installer.rollback(p.developer.id)), 'a conflict').toBe('conflict');
      expect([p.store.approved(p.developer.id)?.version, p.store.previous(p.developer.id)?.version], 'the states are unchanged').toEqual(['2.0', '1.0']);
    });

    it('refuses to roll back when there is no previous version', async () => {
      const p = parts();
      await approve(p, await importVersion(p, '1.0'));
      expect(await codeOf(() => p.installer.rollback(p.developer.id)), 'nothing to roll back to').toBe('conflict');
    });

    it('removes the folders of a changed copy when a newer version is approved', async () => {
      const p = parts();
      const first = await approve(p, await importVersion(p, '1.0'));
      const file = join(folderOf(p, first), 'background.js');
      chmodSync(folderOf(p, first), 0o755);
      chmodSync(file, 0o644);
      writeFileSync(file, '// changed\n');
      expect((await p.installer.startChecks()).changed.map((row) => row.version), 'the copy is marked changed').toEqual(['1.0']);
      await approve(p, await importVersion(p, '2.0'));
      expect(existsSync(folderOf(p, first)), 'the changed copy\'s folder is removed with its row').toBe(false);
      expect(p.store.list().map((row) => row.version), 'only the new version remains').toEqual(['2.0']);
    });

    it('removes the folder of a changed copy when the same files are imported again and refused, so the refused row leaves no folder behind', async () => {
      const p = parts();
      const first = await approve(p, await importVersion(p, '1.0'));
      const file = join(folderOf(p, first), 'background.js');
      chmodSync(folderOf(p, first), 0o755);
      chmodSync(file, 0o644);
      writeFileSync(file, '// changed\n');
      await p.installer.startChecks();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES }, contents: 'bad_signature' });
      const again = await p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.0' });
      expect([again.state, again.treeHash], 'a refused row of the same files').toEqual(['refused', first.treeHash]);
      expect(p.store.list().map((row) => row.state), 'the changed row is replaced').toEqual(['refused']);
      expect(existsSync(folderOf(p, first)), 'the folder of the changed copy is gone').toBe(false);
    });

    it('removes the whole folder of an extension, including a folder that no row names, and leaves another extension alone', async () => {
      const p = parts({ withSecondExtension: true });
      const other = await importVersion(p, '1.0', { id: p.second!.id, key: p.second!.base64 });
      await approve(p, other);
      const first = await approve(p, await importVersion(p, '1.0'));
      mkdirSync(join(p.storeRoot, p.developer.id, '9.9-aaaaaaaaaaaa'));
      writeFileSync(join(p.storeRoot, p.developer.id, '9.9-aaaaaaaaaaaa', 'orphan.js'), 'x');
      await p.installer.remove(p.developer.id);
      expect(existsSync(join(p.storeRoot, p.developer.id)), 'the extension\'s folder is gone with the orphan').toBe(false);
      expect(p.store.list(p.developer.id), 'its rows are gone').toEqual([]);
      expect(existsSync(folderOf(p, first)), 'its approved folder is gone').toBe(false);
      expect(existsSync(folderOf(p, other)), 'the other extension\'s folder stays').toBe(true);
      expect(p.store.list(p.second!.id).map((row) => row.state), 'and its row').toEqual(['approved']);
    });

    it('removes an extension that has no folder on disk, and one that has no rows', async () => {
      const p = parts();
      await expect(p.installer.remove(p.developer.id), 'nothing there').resolves.toBeUndefined();
      const row = await importVersion(p, '1.0');
      removeLockedSync(folderOf(p, row));
      await expect(p.installer.remove(p.developer.id), 'a row without a folder').resolves.toBeUndefined();
      expect(p.store.list(), 'the row is gone').toEqual([]);
    });

    it('refuses to remove an id that is not an extension id, so a name cannot reach another folder', async () => {
      const p = parts();
      mkdirSync(join(p.base, 'victim'));
      writeFileSync(join(p.base, 'victim', 'keep.txt'), 'keep');
      expect(await codeOf(() => p.installer.remove('../../victim')), 'a path').toBe('invalid_input');
      expect(await codeOf(() => p.installer.remove('')), 'an empty id').toBe('invalid_input');
      expect(existsSync(join(p.base, 'victim', 'keep.txt')), 'the other folder is untouched').toBe(true);
    });

    it('does not delete outside the store when a row\'s dir says so: the folder is computed from the row\'s fields', async () => {
      const p = parts();
      mkdirSync(join(p.base, 'victim'));
      writeFileSync(join(p.base, 'victim', 'keep.txt'), 'keep');
      p.store.insert(pendingRow({ extensionId: p.developer.id, version: '1.0', dir: '../../victim', treeSeed: 'c' }));
      await p.installer.discard({ extensionId: p.developer.id, version: '1.0', treeHash: 'c'.repeat(64) });
      expect(existsSync(join(p.base, 'victim', 'keep.txt')), 'the folder that dir named is untouched').toBe(true);
      expect(p.store.list(), 'the row is discarded').toEqual([]);
    });

    it('stops the import with an unavailable error when the move fails and nothing is at the target, and leaves nothing behind', async () => {
      const p = parts();
      await importVersion(p, '1.0');
      const extensionFolder = join(p.storeRoot, p.developer.id);
      chmodSync(extensionFolder, 0o500);
      try {
        expect(await codeOf(() => importVersion(p, '2.0')), 'the move is refused').toBe('unavailable');
      } finally {
        chmodSync(extensionFolder, 0o700);
      }
      expect(readdirSync(join(p.storeRoot, '.incoming')), 'the staging folder is empty').toEqual([]);
      expect(p.store.list().map((row) => row.version), 'no row for the version that failed').toEqual(['1.0']);
    });

    it('imports again a version whose folder an earlier crash left under its name with no row', async () => {
      const p = parts();
      const first = await importVersion(p, '1.0');
      p.store.discard(first.extensionId, first.version, first.treeHash);
      expect(existsSync(folderOf(p, first)), 'the folder is left without a row').toBe(true);
      const again = await p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.0' });
      expect(again.state, 'a pending row').toBe('pending');
      expect(filesUnder(folderOf(p, again)).length, 'the folder holds the files').toBeGreaterThan(0);
    });

    it('refuses an import whose folder name is taken by another version of the same row prefix, and keeps both', async () => {
      const p = parts();
      const real = await importVersion(p, '1.0');
      p.store.discard(real.extensionId, real.version, real.treeHash);
      removeLockedSync(folderOf(p, real));
      const lookalike = `${real.treeHash.slice(0, 12)}${'0'.repeat(52)}`;
      p.store.insert(pendingRow({ extensionId: p.developer.id, version: '1.0', treeSeed: 'd', treeHash: lookalike, dir: real.dir }));
      p.store.approve(p.developer.id, '1.0', lookalike, '2026-12-04T09:00:00.000Z');
      mkdirSync(folderOf(p, real), { recursive: true });
      writeFileSync(join(folderOf(p, real), 'marker.txt'), 'the approved folder');
      expect(await codeOf(() => p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.0' })), 'a conflict').toBe('conflict');
      expect(readFileSync(join(folderOf(p, real), 'marker.txt'), 'utf8'), 'the folder of the approved row is not replaced').toBe('the approved folder');
      expect(readdirSync(join(p.storeRoot, '.incoming')), 'nothing is left in .incoming').toEqual([]);
    });
  });

  describe('the move into the store', () => {
    const request = (p: Parts, version: string) => ({ browser: 'chrome' as const, extensionId: p.developer.id, profileFolder: 'Default', version });
    const lookalikeOf = (row: ExtensionVersion): string => `${row.treeHash.slice(0, 12)}${'0'.repeat(52)}`;

    it('does not remove another version\'s folder when a refused row with the same folder name is discarded', async () => {
      const p = parts();
      const pending = await importVersion(p, '1.0');
      p.store.insert(refusedRow({ extensionId: p.developer.id, version: '1.0', treeSeed: 'd', treeHash: lookalikeOf(pending) }));
      await p.installer.discard({ extensionId: p.developer.id, version: '1.0', treeHash: lookalikeOf(pending) });
      expect(existsSync(folderOf(p, pending)), 'the pending version\'s folder stays').toBe(true);
      expect(p.store.pending(p.developer.id)?.treeHash, 'and so does its row').toBe(pending.treeHash);
    });

    it('replaces a leftover folder even when a refused row has the same folder name, since a refused row has no folder', async () => {
      const p = parts();
      const first = await importVersion(p, '1.0');
      p.store.discard(first.extensionId, first.version, first.treeHash);
      p.store.insert(refusedRow({ extensionId: p.developer.id, version: '1.0', treeSeed: 'd', treeHash: lookalikeOf(first) }));
      const again = await p.installer.importFromProfile(request(p, '1.0'));
      expect(again.state, 'a pending row').toBe('pending');
    });

    it('removes the folder it moved when the row cannot be recorded', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      vi.spyOn(p.store, 'replacePending').mockImplementationOnce(() => {
        throw new ExtensionError('conflict', 'recorded in the meantime');
      });
      expect(await codeOf(() => p.installer.importFromProfile(request(p, '1.0'))), 'the failure reaches the caller').toBe('conflict');
      expect(readdirSync(join(p.storeRoot, p.developer.id)), 'no folder is left under the extension').toEqual([]);
      expect(readdirSync(join(p.storeRoot, '.incoming')), 'nothing is left in .incoming').toEqual([]);
    });

    it('approves even when the folder of a version that the approval drops cannot be removed', async () => {
      const p = parts();
      await approve(p, await importVersion(p, '1.0'));
      await approve(p, await importVersion(p, '2.0'));
      const third = await importVersion(p, '3.0');
      const extensionFolder = join(p.storeRoot, p.developer.id);
      chmodSync(extensionFolder, 0o500);
      try {
        expect((await approve(p, third)).state, 'the approval stands').toBe('approved');
      } finally {
        chmodSync(extensionFolder, 0o700);
      }
      expect(p.store.list().map((row) => [row.version, row.state]).sort(), 'the dropped version has no row').toEqual([
        ['2.0', 'previous'],
        ['3.0', 'approved'],
      ]);
    });
  });

  describe('a row whose stored record is damaged', () => {
    const request = (p: Parts, version: string) => ({ browser: 'chrome' as const, extensionId: p.developer.id, profileFolder: 'Default', version });
    const rowOf = (row: ExtensionVersion) => ({ extensionId: row.extensionId, version: row.version, treeHash: row.treeHash });
    const corrupt = (p: Parts, row: ExtensionVersion): void =>
      void p.db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE extension_id = ? AND version = ? AND tree_hash = ?').run('{', row.extensionId, row.version, row.treeHash);
    const dbStates = (p: Parts): unknown => p.db.prepare('SELECT version, state FROM browser_extension_versions ORDER BY version').all();
    const twoApproved = async (p: Parts) => {
      const first = await approve(p, await importVersion(p, '1.0'));
      const second = await approve(p, await importVersion(p, '2.0'));
      return { first, second };
    };
    const lookalikeOf = (row: ExtensionVersion): string => `${row.treeHash.slice(0, 12)}${'0'.repeat(52)}`;

    it('is reported by the checks at start as the row it reads as, is not written, and is reported again at the next start', async () => {
      const p = parts();
      const { second } = await twoApproved(p);
      corrupt(p, second);
      const first = await p.installer.startChecks();
      expect(first.changed.map((row) => [row.version, row.state, row.refusal]), 'the damaged row').toEqual([['2.0', 'refused', DAMAGED_RECORD]]);
      expect(first.changed.every(isDamaged), 'it is a damaged row').toBe(true);
      expect(first.changed.map((row) => row.damagedFrom), 'with the state that the table holds it in').toEqual(['approved']);
      expect(dbStates(p), 'the table is as it was').toEqual([
        { version: '1.0', state: 'previous' },
        { version: '2.0', state: 'approved' },
      ]);
      expect((await p.installer.startChecks()).changed.map((row) => row.version), 'reported at the next start as well').toEqual(['2.0']);
    });

    it('is reported after the copies that changed on disk, which are marked changed, and a row that can be read is not reported', async () => {
      const p = parts();
      const { first, second } = await twoApproved(p);
      corrupt(p, first);
      chmodSync(folderOf(p, second), 0o755);
      writeFileSync(join(folderOf(p, second), 'planted.js'), 'x');
      const checks = await p.installer.startChecks();
      expect(checks.changed.map((row) => [row.version, row.refusal ?? null, row.damagedFrom ?? null]), 'the copy that changed, then the damaged row with the state of the table').toEqual([
        ['2.0', null, null],
        ['1.0', DAMAGED_RECORD, 'previous'],
      ]);
      expect(dbStates(p), 'only the copy that changed is written').toEqual([
        { version: '1.0', state: 'previous' },
        { version: '2.0', state: 'changed' },
      ]);
      expect((await p.installer.startChecks()).changed.map((row) => row.version), 'the copy that was marked is not reported again').toEqual(['1.0']);
    });

    it('does not stop a rollback to the previous version, which takes the approved place, and keeps the damaged row with its folder until it is discarded', async () => {
      const p = parts();
      const { first, second } = await twoApproved(p);
      corrupt(p, second);
      expect((await p.installer.rollback(p.developer.id)).version, 'the previous version is approved again').toBe('1.0');
      expect(dbStates(p), 'the damaged row left the approved place').toEqual([
        { version: '1.0', state: 'approved' },
        { version: '2.0', state: 'changed' },
      ]);
      expect(existsSync(folderOf(p, second)), 'the folder stays until the row is discarded').toBe(true);
      await p.installer.discard(rowOf(second));
      expect(existsSync(folderOf(p, second)), 'the discard removes the folder').toBe(false);
      expect(p.store.list().map((row) => row.version), 'the row is gone').toEqual(['1.0']);
      expect(existsSync(folderOf(p, first)), 'the folder of the restored version stays').toBe(true);
    });

    it('leaves no folder behind when it is discarded, whichever state it is stored in', async () => {
      const p = parts();
      const { first, second } = await twoApproved(p);
      const pending = await importVersion(p, '3.0');
      for (const row of [pending, second, first]) corrupt(p, row);
      for (const row of [pending, second, first]) {
        await p.installer.discard(rowOf(row));
        expect(existsSync(folderOf(p, row)), `the folder of ${row.version}`).toBe(false);
      }
      expect(p.store.list(), 'no row').toEqual([]);
    });

    it('leaves no folder behind when the approval of a newer version drops it', async () => {
      const p = parts();
      const { first, second } = await twoApproved(p);
      corrupt(p, first);
      corrupt(p, second);
      const third = await importVersion(p, '3.0');
      expect((await approve(p, third)).state, 'the approval stands').toBe('approved');
      expect(existsSync(folderOf(p, first)), 'the folder of the damaged previous row').toBe(false);
      expect(existsSync(folderOf(p, second)), 'the folder of the damaged approved row').toBe(false);
      expect(p.store.list().map((row) => [row.version, row.state]), 'only the new version is left').toEqual([['3.0', 'approved']]);
    });

    it('leaves no folder behind when a new import replaces it as the pending row', async () => {
      const p = parts();
      const older = await importVersion(p, '1.0');
      corrupt(p, older);
      const newer = await importVersion(p, '2.0');
      expect(existsSync(folderOf(p, older)), 'the folder of the damaged pending row').toBe(false);
      expect(existsSync(folderOf(p, newer)), 'the folder of the new row').toBe(true);
      expect(p.store.list().map((row) => [row.version, row.state]), 'one pending row').toEqual([['2.0', 'pending']]);
    });

    it('is replaced by an import of the same files, which leaves one folder and one pending row', async () => {
      const p = parts();
      const damaged = await importVersion(p, '1.0');
      corrupt(p, damaged);
      const again = await p.installer.importFromProfile(request(p, '1.0'));
      expect([again.state, again.treeHash], 'a pending row of the same tree').toEqual(['pending', damaged.treeHash]);
      expect(p.store.list().map((row) => row.state), 'one row').toEqual(['pending']);
      expect(readdirSync(join(p.storeRoot, p.developer.id)), 'one folder').toEqual([`1.0-${damaged.treeHash.slice(0, 12)}`]);
      expect(existsSync(join(folderOf(p, again), 'background.js')), 'with the files').toBe(true);
    });

    it('does not remove a folder that a recorded row names, when a damaged row with the same folder name is discarded', async () => {
      const p = parts();
      const damaged = await approve(p, await importVersion(p, '1.0'));
      corrupt(p, damaged);
      p.store.insert(pendingRow({ extensionId: p.developer.id, version: '1.0', treeSeed: 'd', treeHash: lookalikeOf(damaged), dir: damaged.dir }));
      await p.installer.discard(rowOf(damaged));
      expect(existsSync(folderOf(p, damaged)), 'the folder stays').toBe(true);
      expect(p.store.pending(p.developer.id)?.treeHash, 'and so does the row that names it').toBe(lookalikeOf(damaged));
    });

    it('stops an import whose folder name is the folder of a damaged row, as it stops for a row that can be read', async () => {
      const p = parts();
      const real = await importVersion(p, '1.0');
      p.store.discard(real.extensionId, real.version, real.treeHash);
      removeLockedSync(folderOf(p, real));
      p.store.insert(pendingRow({ extensionId: p.developer.id, version: '1.0', treeSeed: 'd', treeHash: lookalikeOf(real), dir: real.dir }));
      p.store.approve(p.developer.id, '1.0', lookalikeOf(real), '2026-12-04T09:00:00.000Z');
      p.db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE tree_hash = ?').run('{', lookalikeOf(real));
      mkdirSync(folderOf(p, real), { recursive: true });
      writeFileSync(join(folderOf(p, real), 'marker.txt'), 'the folder of the damaged row');
      expect(await codeOf(() => p.installer.importFromProfile(request(p, '1.0'))), 'a conflict').toBe('conflict');
      expect(readFileSync(join(folderOf(p, real), 'marker.txt'), 'utf8'), 'the folder is not replaced').toBe('the folder of the damaged row');
    });
  });

  describe('when the store cannot record the new pending row', () => {
    const request = (p: Parts, version: string) => ({ browser: 'chrome' as const, extensionId: p.developer.id, profileFolder: 'Default', version });

    it('keeps the pending row that was there with its folder, removes only the folder it just placed, and passes the error of the store', async () => {
      const p = parts();
      const older = await importVersion(p, '1.0');
      p.browsers.add({ profileFolder: 'Default', version: '2.0', files: { 'manifest.json': fixtureManifest('2.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const failure = new Error('the database is locked');
      vi.spyOn(p.store, 'replacePending').mockImplementationOnce(() => {
        throw failure;
      });
      await expect(p.installer.importFromProfile(request(p, '2.0')), 'the error of the store reaches the caller as it is').rejects.toBe(failure);
      expect(p.store.pending(p.developer.id)?.treeHash, 'the pending row that was there stays').toBe(older.treeHash);
      expect(readdirSync(join(p.storeRoot, p.developer.id)), 'and so does its folder, alone').toEqual([`1.0-${older.treeHash.slice(0, 12)}`]);
      expect(readdirSync(join(p.storeRoot, '.incoming')), 'nothing is left in .incoming').toEqual([]);
    });

    it('passes the error of the store when the folder it placed cannot be removed either', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const extensionFolder = join(p.storeRoot, p.developer.id);
      vi.spyOn(p.store, 'replacePending').mockImplementationOnce(() => {
        chmodSync(extensionFolder, 0o500);
        throw new ExtensionError('conflict', 'recorded in the meantime');
      });
      try {
        expect(await codeOf(() => p.installer.importFromProfile(request(p, '1.0'))), 'the error of the store, not of the removal').toBe('conflict');
      } finally {
        chmodSync(extensionFolder, 0o700);
      }
    });

    it('records the new version when the folder of the pending version it replaces cannot be removed', async () => {
      const p = parts();
      const older = await importVersion(p, '1.0');
      p.browsers.add({ profileFolder: 'Default', version: '2.0', files: { 'manifest.json': fixtureManifest('2.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const extensionFolder = join(p.storeRoot, p.developer.id);
      const replacePending = p.store.replacePending.bind(p.store);
      vi.spyOn(p.store, 'replacePending').mockImplementationOnce((row) => {
        const result = replacePending(row);
        chmodSync(extensionFolder, 0o500);
        return result;
      });
      try {
        expect((await p.installer.importFromProfile(request(p, '2.0'))).state, 'the import stands').toBe('pending');
      } finally {
        chmodSync(extensionFolder, 0o700);
      }
      expect(p.store.list().map((row) => row.version), 'the replaced row is gone').toEqual(['2.0']);
      expect(existsSync(folderOf(p, older)), 'its folder stays, named by no row').toBe(true);
    });

    it('discards a pending version whose folder cannot be removed, since the row is gone and nothing loads the folder', async () => {
      const p = parts();
      const row = await importVersion(p, '1.0');
      const extensionFolder = join(p.storeRoot, p.developer.id);
      chmodSync(extensionFolder, 0o500);
      try {
        await expect(p.installer.discard({ extensionId: row.extensionId, version: row.version, treeHash: row.treeHash }), 'the discard').resolves.toBeUndefined();
      } finally {
        chmodSync(extensionFolder, 0o700);
      }
      expect(p.store.list(), 'the row is gone').toEqual([]);
      expect(existsSync(folderOf(p, row)), 'the folder stays until the extension is removed').toBe(true);
    });

    it('returns the row of a refused import when the staging folder cannot be removed afterwards, and start empties it later', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES }, contents: 'bad_signature' });
      const incoming = join(p.storeRoot, '.incoming');
      const insert = p.store.insert.bind(p.store);
      vi.spyOn(p.store, 'insert').mockImplementationOnce((row) => {
        chmodSync(incoming, 0o500);
        return insert(row);
      });
      try {
        expect((await p.installer.importFromProfile(request(p, '1.0'))).state, 'the refused row is the answer').toBe('refused');
      } finally {
        chmodSync(incoming, 0o700);
      }
      expect(readdirSync(incoming).length, 'the staging folder was left').toBe(1);
      await p.installer.startChecks();
      expect(readdirSync(incoming), 'the next start empties it').toEqual([]);
    });
  });

  describe('errors of the system that leave an operation', () => {
    const failure = async (run: () => Promise<unknown>): Promise<unknown> => {
      try {
        await run();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const FIXED = /^The extension files could not be read or written \(E[A-Z0-9]+\)\.$/;
    const expectFixed = (p: Parts, error: unknown, what: string): void => {
      expect(error, `${what}: an extension error`).toBeInstanceOf(ExtensionError);
      expect((error as ExtensionError).code, `${what}: the code`).toBe('unavailable');
      expect((error as ExtensionError).message, `${what}: the fixed text with the name of the error`).toMatch(FIXED);
      expect((error as ExtensionError).message, `${what}: no path`).not.toContain(p.base);
      expect((error as ExtensionError).message, `${what}: no system text`).not.toContain('permission denied');
    };
    const oneMoreVersion = (p: Parts, id: string = p.developer.id, key: string = p.developer.base64) => importVersion(p, '1.0', { id, key });

    it('reaches the caller as an unavailable error with a fixed text, whichever step of an import failed', async () => {
      const looking = parts();
      looking.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: looking.developer.base64 }), ...FIXTURE_FILES } });
      const source = looking.browsers.directoryOf('Default', '1.0');
      let looks = 0;
      faults.lstat = (path) => (path === source && (looks += 1) > 1 ? Object.assign(new Error(`EACCES: permission denied, lstat '${path}'`), { code: 'EACCES' }) : undefined);
      expectFixed(looking, await failure(() => looking.installer.importFromProfile({ browser: 'chrome', extensionId: looking.developer.id, profileFolder: 'Default', version: '1.0' })), 'the look at the version folder');
      faults.lstat = undefined;

      const makingStore = parts();
      writeFileSync(makingStore.storeRoot, 'a file where the store folder belongs');
      expectFixed(makingStore, await failure(() => oneMoreVersion(makingStore)), 'making the store folder');

      const staging = parts();
      await oneMoreVersion(staging);
      chmodSync(join(staging.storeRoot, '.incoming'), 0o500);
      expectFixed(staging, await failure(() => importVersion(staging, '2.0')), 'making the staging folder');
      chmodSync(join(staging.storeRoot, '.incoming'), 0o700);

      const placing = parts({ withSecondExtension: true });
      await oneMoreVersion(placing);
      chmodSync(placing.storeRoot, 0o500);
      expectFixed(placing, await failure(() => oneMoreVersion(placing, placing.second!.id, placing.second!.base64)), 'making the folder of an extension');
      chmodSync(placing.storeRoot, 0o700);

      const moving = parts();
      await oneMoreVersion(moving);
      chmodSync(join(moving.storeRoot, moving.developer.id), 0o500);
      expectFixed(moving, await failure(() => importVersion(moving, '2.0')), 'moving the folder into place');
      chmodSync(join(moving.storeRoot, moving.developer.id), 0o700);
    });

    it('answers not_found when the version folder is gone at the look that reads its time, and unavailable for any other failure of that look', async () => {
      const gone = parts();
      gone.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: gone.developer.base64 }), ...FIXTURE_FILES } });
      const source = gone.browsers.directoryOf('Default', '1.0');
      const failLook = (code: string): void => {
        let looks = 0;
        faults.lstat = (path) => (path === source && (looks += 1) > 1 ? Object.assign(new Error(`${code}: failed, lstat '${path}'`), { code }) : undefined);
      };
      failLook('ENOENT');
      const error = await failure(() => gone.installer.importFromProfile({ browser: 'chrome', extensionId: gone.developer.id, profileFolder: 'Default', version: '1.0' }));
      expect(error, 'an extension error').toBeInstanceOf(ExtensionError);
      expect([(error as ExtensionError).code, (error as ExtensionError).message], 'not found, with the text of a version that is not there').toEqual(['not_found', 'Chrome has no such version of the extension.']);
      failLook('ENOTDIR');
      expectFixed(gone, await failure(() => gone.installer.importFromProfile({ browser: 'chrome', extensionId: gone.developer.id, profileFolder: 'Default', version: '1.0' })), 'a failure that is not a missing folder');
    });

    it('reaches the caller the same way when the removal of an extension fails, after its rows are gone', async () => {
      const p = parts();
      await approve(p, await oneMoreVersion(p));
      chmodSync(p.storeRoot, 0o500);
      try {
        expectFixed(p, await failure(() => p.installer.remove(p.developer.id)), 'the removal');
      } finally {
        chmodSync(p.storeRoot, 0o700);
      }
      expect(p.store.list(p.developer.id), 'the rows are gone').toEqual([]);
      await p.installer.remove(p.developer.id);
      expect(existsSync(join(p.storeRoot, p.developer.id)), 'a second removal takes the folder').toBe(false);
    });

    it('keeps the queue going after a failure, so the next operation runs', async () => {
      const p = parts();
      await oneMoreVersion(p);
      chmodSync(join(p.storeRoot, p.developer.id), 0o500);
      const failed = failure(() => importVersion(p, '2.0'));
      const next = p.installer.startChecks();
      expectFixed(p, await failed, 'the failing import');
      await expect(next, 'the operation queued behind it').resolves.toBeDefined();
      chmodSync(join(p.storeRoot, p.developer.id), 0o700);
    });

    it('passes an error that is not one of the system as it is: a plain error, a database error, a lower-case code, a thrown text and a thrown null', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const plain = new Error('not a system error');
      const database = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
      const lower = Object.assign(new Error('odd'), { code: 'eacces' });
      for (const error of [plain, database, lower, 'a thrown text', null]) {
        vi.spyOn(p.store, 'replacePending').mockImplementationOnce(() => {
          throw error;
        });
        await expect(p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.0' }), `the thrown value ${String(error)}`).rejects.toBe(error);
      }
    });
  });

  describe('the checks at start', () => {
    it('offers nothing when the Chrome profile holds only the approved version', async () => {
      const p = parts();
      await approve(p, await importVersion(p, '1.0'));
      expect((await p.installer.startChecks()).offers, 'the same version is not newer').toEqual([]);
    });

    it('does not look into Chrome while nothing is imported', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      const scan = vi.spyOn(p.installer, 'scan');
      await p.installer.startChecks();
      expect(scan, 'no scan').not.toHaveBeenCalled();
    });

    it('finds a symbolic link and a FIFO that were planted in an approved folder, and does not follow or open them', async () => {
      for (const [what, plant] of [
        ['a link to a file', (folder: string) => symlinkSync('/etc/passwd', join(folder, 'link.js'))],
        ['a link to a directory', (folder: string) => symlinkSync(tmpdir(), join(folder, 'dirlink'))],
        ['a FIFO', (folder: string) => makeFifo(join(folder, 'pipe'))],
      ] as const) {
        const p = parts();
        const row = await approve(p, await importVersion(p, '1.0'));
        chmodSync(folderOf(p, row), 0o755);
        plant(folderOf(p, row));
        const checks = await p.installer.startChecks();
        expect(checks.changed.map((changed) => changed.state), what).toEqual(['changed']);
      }
    });

    it('finds an approved folder that was replaced by a link, and one that is a plain file', async () => {
      const p = parts();
      const row = await approve(p, await importVersion(p, '1.0'));
      const folder = folderOf(p, row);
      mkdirSync(join(p.base, 'elsewhere'));
      removeLockedSync(folder);
      symlinkSync(join(p.base, 'elsewhere'), folder);
      expect((await p.installer.startChecks()).changed, 'a link in place of the folder').toHaveLength(1);
      expect(existsSync(join(p.base, 'elsewhere')), 'the link\'s target is not removed').toBe(true);
    });

    it('does not mark a pending, previous or refused row as changed, whatever is on disk', async () => {
      const p = parts();
      const first = await approve(p, await importVersion(p, '1.0'));
      await approve(p, await importVersion(p, '2.0'));
      const pending = await importVersion(p, '3.0');
      await importVersion(p, '4.0', { key: Buffer.from('another key').toString('base64') });
      removeLockedSync(folderOf(p, first));
      removeLockedSync(folderOf(p, pending));
      expect((await p.installer.startChecks()).changed, 'only approved rows are checked').toEqual([]);
      expect(p.store.list().map((row) => [row.version, row.state]).sort(), 'the states are as they were').toEqual([
        ['1.0', 'previous'],
        ['2.0', 'approved'],
        ['3.0', 'pending'],
        ['4.0', 'refused'],
      ]);
    });

    it('empties .incoming, read-only folders included, and leaves the folder itself', async () => {
      const p = parts();
      await importVersion(p, '1.0');
      const left = join(p.storeRoot, '.incoming', 'crashed', 'extracted');
      mkdirSync(left, { recursive: true });
      writeFileSync(join(left, 'a.js'), 'x');
      chmodSync(join(left, 'a.js'), 0o444);
      chmodSync(left, 0o555);
      await p.installer.startChecks();
      expect(readdirSync(join(p.storeRoot, '.incoming')), 'nothing left').toEqual([]);
    });

    it('starts when the store has no folder yet', async () => {
      const p = parts();
      await expect(p.installer.startChecks(), 'a first start').resolves.toEqual({ changed: [], offers: [] });
    });

    it('offers nothing and does not fail when the Chrome data folder is gone', async () => {
      const p = parts();
      await approve(p, await importVersion(p, '1.0'));
      removeLockedSync(p.browsers.dirOf('chrome'));
      await expect(p.installer.startChecks(), 'a missing Chrome folder').resolves.toMatchObject({ changed: [], offers: [] });
    });

    it('offers per extension, for a version newer than that extension\'s approved one', async () => {
      const p = parts({ withSecondExtension: true });
      await approve(p, await importVersion(p, '1.0'));
      await approve(p, await importVersion(p, '5.0', { id: p.second!.id, key: p.second!.base64 }));
      const plant = (extensionId: string, key: string, version: string) =>
        p.browsers.add({ extensionId, profileFolder: 'Profile 2', version, files: { 'manifest.json': fixtureManifest(version, { key }), ...FIXTURE_FILES } });
      plant(p.developer.id, p.developer.base64, '2.0');
      plant(p.second!.id, p.second!.base64, '4.0');
      const { offers } = await p.installer.startChecks();
      expect(offers.map((offer) => [offer.extensionId === p.developer.id ? 'first' : 'second', offer.version]), 'the second extension has nothing newer than 5.0').toEqual([['first', '2.0']]);
    });

    it('offers the newest version for an extension with no approved version, such as one whose copy changed', async () => {
      const p = parts();
      const row = await approve(p, await importVersion(p, '1.0'));
      chmodSync(folderOf(p, row), 0o755);
      writeFileSync(join(folderOf(p, row), 'planted.js'), 'x');
      const { changed, offers } = await p.installer.startChecks();
      expect(changed, 'the copy is changed').toHaveLength(1);
      expect(offers.map((offer) => offer.version), 'the version in the Chrome profile is offered again').toEqual(['1.0']);
    });
  });

  describe('the defaults', () => {
    it('uses the catalog of the program when it is given none: it lists and imports its extension and not the id of a test key', async () => {
      const p = parts();
      const installer = new NodeExtensionInstaller({ store: p.store, dataDir: p.dataDir, roots: p.browsers.roots(), settings: () => DEFAULT_EXTENSION_SETTINGS, now: () => new Date('2026-12-04T08:00:00.000Z') });
      const catalogId = EXTENSION_CATALOG[0]!.id;
      await importVersion(p, '1.0');
      p.browsers.add({ extensionId: catalogId, profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: p.developer.base64 }), ...FIXTURE_FILES } });
      expect((await installer.scan()).map((candidate) => candidate.extensionId), 'the scan lists the extension of the catalog only').toEqual([catalogId]);
      expect(await codeOf(() => installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.0' })), 'a test key is not in the catalog').toBe('refused:not_in_catalog');
      const imported = await installer.importFromProfile({ browser: 'chrome', extensionId: catalogId, profileFolder: 'Default', version: '1.0' });
      expect([imported.extensionId, imported.state], 'the extension of the catalog is checked, and refused here since the key is not its own').toEqual([catalogId, 'refused']);
    });

    it('records a copy without a manifest as a refused row with the hash of nothing', async () => {
      const p = parts();
      p.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'background.js': '// only a script\n' } });
      const row = await p.installer.importFromProfile({ browser: 'chrome', extensionId: p.developer.id, profileFolder: 'Default', version: '1.0' });
      expect([row.state, row.manifestSha256], 'refused, with the hash of an empty manifest').toEqual(['refused', createHash('sha256').update('').digest('hex')]);
      expect(row.name, 'named as the catalog names it').toBe(EXTENSION_CATALOG[0]!.name);
    });
  });

  describe('more than one extension', () => {
    it('scans and imports each catalog extension, and refuses the id of none', async () => {
      const p = parts({ withSecondExtension: true });
      await importVersion(p, '1.0');
      await importVersion(p, '3.0', { id: p.second!.id, key: p.second!.base64 });
      expect((await p.installer.scan()).map((candidate) => [candidate.extensionId === p.developer.id ? 'first' : 'second', candidate.version]), 'both in the scan').toEqual([
        ['second', '3.0'],
        ['first', '1.0'],
      ]);
      expect(p.store.list().map((row) => row.extensionId).sort(), 'both are recorded').toEqual([p.developer.id, p.second!.id].sort());
    });
  });
});
