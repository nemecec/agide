import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTENSION_CATALOG } from '../catalog';
import { sharedDeveloperKey } from '../developerKeyFixture';
import { NodeBrowserData } from './browserFolderFixture';
import { defaultArdiaDataDir, defaultChromeDataDir, findVersionFolder, scanBrowserProfiles } from './browserProfiles';
import { removeTree } from './storeFiles';
import { sharedSigningKey } from './verifiedContentsFixture';

/**
 * A test can make every directory listing come back in descending name order, so that an order the scan gives is the scan's own,
 * and can add names that are not there, as when the browser removes a folder between the listing and the read.
 */
const listing = vi.hoisted(() => ({ descending: false, ghosts: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = (async (...args: Parameters<typeof original.readdir>) => {
    const names = await original.readdir(...args);
    if (!names.every((name) => typeof name === 'string')) return names;
    const listed = [...names, ...listing.ghosts];
    return listing.descending ? listed.sort().reverse() : listed;
  }) as typeof original.readdir;
  return { ...original, readdir };
});

let base: string;
let browsers: NodeBrowserData;
let chromeDir: string;
let ardiaDir: string;
const id = sharedDeveloperKey().id;
const CATALOG = [{ ...EXTENSION_CATALOG[0]!, id }];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agide-ext-browsers-'));
  browsers = new NodeBrowserData({ chrome: join(base, 'Chrome'), ardia: join(base, 'Ardia') }, id, sharedSigningKey());
  chromeDir = browsers.dirOf('chrome');
  ardiaDir = browsers.dirOf('ardia');
});
afterEach(async () => {
  listing.descending = false;
  listing.ghosts = [];
  await removeTree(base);
});

const T = (day: number): string => `2026-11-${String(day).padStart(2, '0')}T08:00:00.000Z`;
const add = (profileFolder: string, version: string, over: { readonly writtenAt?: string; readonly profileName?: string; readonly extensionId?: string; readonly browser?: 'chrome' | 'ardia' } = {}): void =>
  browsers.add({ ...(over.browser === undefined ? {} : { browser: over.browser }), profileFolder, version, files: { 'manifest.json': '{}' }, writtenAt: over.writtenAt ?? T(10), ...(over.profileName === undefined ? {} : { profileName: over.profileName }), ...(over.extensionId === undefined ? {} : { extensionId: over.extensionId }) });
const scan = () => scanBrowserProfiles({ roots: browsers.roots(), catalog: CATALOG });

describe('scanBrowserProfiles in one browser', () => {
  it('lists the newest version of each profile, newest first, with the name Chrome shows and the time of the folder', async () => {
    add('Default', '1.0', { profileName: 'Person 1' });
    add('Default', '2.0', { profileName: 'Person 1', writtenAt: T(12) });
    add('Profile 1', '1.5', { profileName: 'Work', writtenAt: T(11) });
    expect(await scan(), 'one candidate per profile').toEqual([
      { extensionId: id, browser: 'chrome', profileFolder: 'Default', profileName: 'Person 1', version: '2.0', writtenAt: T(12) },
      { extensionId: id, browser: 'chrome', profileFolder: 'Profile 1', profileName: 'Work', version: '1.5', writtenAt: T(11) },
    ]);
  });

  it('compares versions as numbers, so ten is newer than nine', async () => {
    add('Default', '2026.9.0');
    add('Default', '2026.10.0');
    expect((await scan()).map((candidate) => candidate.version), 'the newest by number').toEqual(['2026.10.0']);
  });

  it('puts the profile with the newer version first and, for the same version, the later folder', async () => {
    add('Profile 2', '3.0', { writtenAt: T(10) });
    add('Default', '3.0', { writtenAt: T(14) });
    add('Profile 1', '4.0', { writtenAt: T(5) });
    for (const descending of [false, true]) {
      listing.descending = descending;
      expect((await scan()).map((candidate) => [candidate.profileFolder, candidate.version]), `by version and then by time, listed ${descending ? 'in descending' : 'as they are'} order`).toEqual([
        ['Profile 1', '4.0'],
        ['Default', '3.0'],
        ['Profile 2', '3.0'],
      ]);
    }
  });

  it('puts profiles of the same version and time in the order of their folder names, whatever order the folders are listed in', async () => {
    for (const folder of ['Profile 3', 'Default', 'Profile 2', 'Profile 1']) add(folder, '3.0');
    for (const descending of [false, true]) {
      listing.descending = descending;
      expect((await scan()).map((candidate) => candidate.profileFolder), `by folder name, listed ${descending ? 'in descending' : 'as they are'} order`).toEqual(['Default', 'Profile 1', 'Profile 2', 'Profile 3']);
    }
  });

  it('puts folders of versions that compare equal in the order of the later install and then of the folder name, whatever order they are listed in', async () => {
    const versions = join(chromeDir, 'Default', 'Extensions', id);
    for (const name of ['1.0_0', '1.00_0', '1.0_1']) mkdirSync(join(versions, name), { recursive: true });
    const versionsListed = async () => (await scan()).map((candidate) => candidate.version);
    for (const descending of [false, true]) {
      listing.descending = descending;
      expect(await versionsListed(), 'the later install first').toEqual(['1.0']);
    }
    rmSync(join(versions, '1.0_1'), { recursive: true });
    for (const descending of [false, true]) {
      listing.descending = descending;
      expect(await versionsListed(), 'then the folder name').toEqual(['1.00']);
    }
  });

  it('skips a version folder that is gone by the time it is read, and still lists the others', async () => {
    add('Default', '1.0');
    listing.ghosts = ['9.0_0'];
    expect((await scan()).map((candidate) => candidate.version), 'the folder that is not there').toEqual(['1.0']);
  });

  it('lists the profiles without their names when Local State is not a file, not an object or has no profile list', async () => {
    add('Default', '1.0');
    const state = join(chromeDir, 'Local State');
    mkdirSync(state);
    expect((await scan())[0]?.profileName, 'a folder in place of the file').toBeUndefined();
    rmSync(state, { recursive: true });
    for (const text of ['[]', '{"profile":1}', '{"profile":{"info_cache":[]}}', '{"profile":{"info_cache":{"Default":{"name":3}}}}']) {
      writeFileSync(state, text);
      const [candidate] = await scan();
      expect(candidate?.version, `the scan works with ${text}`).toBe('1.0');
      expect(candidate?.profileName, `no name from ${text}`).toBeUndefined();
    }
  });

  it('lists nothing for an extension outside the catalog and nothing for a Chrome that has no copy or no data folder', async () => {
    add('Default', '9.0', { extensionId: 'p'.repeat(32) });
    expect(await scan(), 'only another id is there').toEqual([]);
    expect(await scanBrowserProfiles({ roots: [{ browser: 'chrome', dir: join(base, 'nothing') }], catalog: CATALOG }), 'no Chrome').toEqual([]);
  });

  it('leaves the name out when Local State has none, is not JSON, or names the profile in another place', async () => {
    add('Default', '1.0');
    expect((await scan())[0], 'no Local State').not.toHaveProperty('profileName');
    writeFileSync(join(chromeDir, 'Local State'), 'not json');
    expect((await scan())[0], 'not JSON').not.toHaveProperty('profileName');
    writeFileSync(join(chromeDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 7 } } }, other: { Default: { name: 'x' } } }));
    expect((await scan())[0], 'a name that is not text, and a name elsewhere').not.toHaveProperty('profileName');
  });

  it('shows a profile name as plain text of at most 80 characters', async () => {
    add('Default', '1.0');
    writeFileSync(join(chromeDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: `  Wor\u202Ek\u0007${'x'.repeat(100)} ` } } } }));
    const name = (await scan())[0]?.profileName ?? '';
    expect(name, 'control and bidirectional characters are dropped').toMatch(/^Work/);
    expect(name.length, 'the name is cut at the limit').toBe(80);
  });

  it('ignores a profile name that is empty once cleaned', async () => {
    add('Default', '1.0');
    writeFileSync(join(chromeDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: '\u0007\u202E' } } } }));
    expect((await scan())[0], 'a name that is only control characters').not.toHaveProperty('profileName');
  });

  it('does not follow a link in place of a profile folder, the Extensions folder, the extension folder or a version folder', async () => {
    add('Real', '5.0');
    symlinkSync(join(chromeDir, 'Real'), join(chromeDir, 'ProfileLink'));
    mkdirSync(join(chromeDir, 'P3'));
    symlinkSync(join(chromeDir, 'Real', 'Extensions'), join(chromeDir, 'P3', 'Extensions'));
    mkdirSync(join(chromeDir, 'P4', 'Extensions'), { recursive: true });
    symlinkSync(join(chromeDir, 'Real', 'Extensions', id), join(chromeDir, 'P4', 'Extensions', id));
    mkdirSync(join(chromeDir, 'P5', 'Extensions', id), { recursive: true });
    symlinkSync(browsers.directoryOf('Real', '5.0'), join(chromeDir, 'P5', 'Extensions', id, '9.0_0'));
    expect((await scan()).map((candidate) => [candidate.profileFolder, candidate.version]), 'only the real folder').toEqual([['Real', '5.0']]);
  });

  it('reads two folders of one version as one version and a name that is not a version as nothing', async () => {
    add('Default', '1.0');
    add('Default', '1.0');
    mkdirSync(join(chromeDir, 'Default', 'Extensions', id, 'not-a-version_0'));
    mkdirSync(join(chromeDir, 'Default', 'Extensions', id, '1.0.0.0.0_0'));
    mkdirSync(join(chromeDir, 'Default', 'Extensions', id, '3.0'));
    mkdirSync(join(chromeDir, 'Default', 'Extensions', id, '4.0_x'));
    writeFileSync(join(chromeDir, 'Default', 'Extensions', id, '5.0_0'), 'a file, not a folder');
    expect((await scan()).map((candidate) => candidate.version), 'one candidate, of the real version').toEqual(['1.0']);
  });

  it('reads the time of the newest folder of the version when Chrome wrote it twice', async () => {
    add('Default', '1.0', { writtenAt: T(3) });
    add('Default', '1.0', { writtenAt: T(9) });
    expect((await scan())[0]?.writtenAt, 'the later install').toBe(T(9));
  });

  it('skips a profile folder whose name could not name one, and files at the top of the data folder', async () => {
    writeFileSync(join(chromeDir, 'Last Version'), '1');
    mkdirSync(join(chromeDir, 'Crashpad'));
    mkdirSync(join(chromeDir, 'line\nbreak', 'Extensions', id, '1.0_0'), { recursive: true });
    add('Default', '2.0');
    expect((await scan()).map((candidate) => candidate.profileFolder), 'only the profile').toEqual(['Default']);
  });

  it('reports the modification time of the version folder as ISO text', async () => {
    add('Default', '1.0', { writtenAt: '2026-10-03T01:02:03.000Z' });
    const folder = browsers.directoryOf('Default', '1.0');
    utimesSync(folder, new Date('2026-10-03T01:02:03.000Z'), new Date('2026-10-03T01:02:03.000Z'));
    expect((await scan())[0]?.writtenAt, 'the time').toBe('2026-10-03T01:02:03.000Z');
  });
});

describe('findVersionFolder', () => {
  it('finds the folder of a version in a profile, and the later folder when Chrome wrote the version twice', async () => {
    add('Default', '1.0');
    add('Default', '1.0');
    expect(await findVersionFolder(chromeDir, 'Default', id, '1.0'), 'the second folder').toBe(join(chromeDir, 'Default', 'Extensions', id, '1.0_1'));
  });

  it('finds nothing for a version, a profile or an id that is not there, or for a profile name that is a path', async () => {
    add('Default', '1.0');
    expect(await findVersionFolder(chromeDir, 'Default', id, '2.0'), 'another version').toBeUndefined();
    expect(await findVersionFolder(chromeDir, 'Profile 9', id, '1.0'), 'another profile').toBeUndefined();
    expect(await findVersionFolder(chromeDir, 'Default', 'p'.repeat(32), '1.0'), 'another id').toBeUndefined();
    expect(await findVersionFolder(chromeDir, '../Chrome/Default', id, '1.0'), 'a path in place of a profile name').toBeUndefined();
    expect(await findVersionFolder(chromeDir, '', id, '1.0'), 'an empty name').toBeUndefined();
  });

  it('does not take the data folder or its parent for a profile, even when each holds an Extensions folder', async () => {
    mkdirSync(join(chromeDir, 'Extensions', id, '1.0_0'), { recursive: true });
    mkdirSync(join(base, 'Extensions', id, '1.0_0'), { recursive: true });
    expect(await findVersionFolder(chromeDir, '.', id, '1.0'), 'the data folder itself').toBeUndefined();
    expect(await findVersionFolder(chromeDir, '..', id, '1.0'), 'the parent of the data folder').toBeUndefined();
  });

  it('finds a folder named for a version text that is not a dotted version, which the scan does not list', async () => {
    add('Default', 'beta');
    expect(await findVersionFolder(chromeDir, 'Default', id, 'beta'), 'the folder').toBe(join(chromeDir, 'Default', 'Extensions', id, 'beta_0'));
    expect(await scan(), 'the scan lists dotted versions only').toEqual([]);
  });

  it('does not follow a link to a version folder', async () => {
    add('Real', '5.0');
    mkdirSync(join(chromeDir, 'P5', 'Extensions', id), { recursive: true });
    symlinkSync(browsers.directoryOf('Real', '5.0'), join(chromeDir, 'P5', 'Extensions', id, '5.0_0'));
    expect(await findVersionFolder(chromeDir, 'P5', id, '5.0'), 'a link').toBeUndefined();
  });

  it('does not follow a link in place of the profile folder, the Extensions folder or the extension folder', async () => {
    add('Real', '5.0');
    symlinkSync(join(chromeDir, 'Real'), join(chromeDir, 'ProfileLink'));
    mkdirSync(join(chromeDir, 'P3'));
    symlinkSync(join(chromeDir, 'Real', 'Extensions'), join(chromeDir, 'P3', 'Extensions'));
    mkdirSync(join(chromeDir, 'P4', 'Extensions'), { recursive: true });
    symlinkSync(join(chromeDir, 'Real', 'Extensions', id), join(chromeDir, 'P4', 'Extensions', id));
    expect(await findVersionFolder(chromeDir, 'ProfileLink', id, '5.0'), 'a linked profile folder').toBeUndefined();
    expect(await findVersionFolder(chromeDir, 'P3', id, '5.0'), 'a linked Extensions folder').toBeUndefined();
    expect(await findVersionFolder(chromeDir, 'P4', id, '5.0'), 'a linked extension folder').toBeUndefined();
    expect(await findVersionFolder(chromeDir, 'Real', id, '5.0'), 'the real folder is found').toBe(browsers.directoryOf('Real', '5.0'));
  });
});

describe('scanBrowserProfiles over the folders of both browsers', () => {
  const rows = async () => (await scan()).map((candidate) => [candidate.browser, candidate.profileFolder, candidate.version]);

  it('lists the profiles of both browsers with the newest version first, wherever it is', async () => {
    add('Default', '1.0', { profileName: 'Person 1' });
    add('Profile 1', '1.2');
    add('Default', '2.0', { browser: 'ardia', profileName: 'Ardia person' });
    add('Profile 3', '1.1', { browser: 'ardia' });
    const found = await scan();
    expect(found.map((candidate) => [candidate.browser, candidate.profileFolder, candidate.version]), 'the newest across the browsers').toEqual([
      ['ardia', 'Default', '2.0'],
      ['chrome', 'Profile 1', '1.2'],
      ['ardia', 'Profile 3', '1.1'],
      ['chrome', 'Default', '1.0'],
    ]);
    expect(found.map((candidate) => candidate.profileName), 'each name from the Local State of its own browser').toEqual(['Ardia person', undefined, undefined, 'Person 1']);
  });

  it('puts the later folder first for one version, then Chrome before Ardia, then the profile folder name, whatever order the folders are listed in', async () => {
    add('Profile 2', '3.0', { browser: 'ardia', writtenAt: T(10) });
    add('Profile 1', '3.0', { browser: 'ardia', writtenAt: T(10) });
    add('Profile 9', '3.0', { writtenAt: T(10) });
    add('Default', '3.0', { browser: 'ardia', writtenAt: T(11) });
    for (const descending of [false, true]) {
      listing.descending = descending;
      expect(await rows(), `listed ${descending ? 'in descending' : 'as they are'} order`).toEqual([
        ['ardia', 'Default', '3.0'],
        ['chrome', 'Profile 9', '3.0'],
        ['ardia', 'Profile 1', '3.0'],
        ['ardia', 'Profile 2', '3.0'],
      ]);
    }
  });

  it('gives the same order whatever order the roots come in', async () => {
    add('Default', '3.0');
    add('Default', '3.0', { browser: 'ardia' });
    const reversed = await scanBrowserProfiles({ roots: [...browsers.roots()].reverse(), catalog: CATALOG });
    expect(reversed.map((candidate) => candidate.browser), 'Chrome first').toEqual(['chrome', 'ardia']);
  });

  it('skips a root that is not there and still lists the other one', async () => {
    add('Default', '2.0', { browser: 'ardia' });
    rmSync(chromeDir, { recursive: true });
    expect(await rows(), 'the Ardia profile').toEqual([['ardia', 'Default', '2.0']]);
  });

  it('skips a root that is a link, and a root that is a file, and still lists the other one', async () => {
    add('Default', '2.0');
    add('Default', '1.0', { browser: 'ardia' });
    const linked = join(base, 'Linked');
    symlinkSync(ardiaDir, linked);
    const file = join(base, 'a-file');
    writeFileSync(file, 'not a folder');
    const found = await scanBrowserProfiles({ roots: [{ browser: 'chrome', dir: chromeDir }, { browser: 'ardia', dir: linked }, { browser: 'ardia', dir: file }], catalog: CATALOG });
    expect(found.map((candidate) => [candidate.browser, candidate.version]), 'only the real Chrome folder').toEqual([['chrome', '2.0']]);
  });

  it('lists the other profiles when one profile of a browser is odd', async () => {
    add('Default', '2.0', { browser: 'ardia' });
    add('Profile 1', '1.0', { browser: 'ardia' });
    writeFileSync(join(ardiaDir, 'Local State'), 'not json');
    mkdirSync(join(ardiaDir, 'Odd', 'Extensions', id, 'not-a-version_0'), { recursive: true });
    writeFileSync(join(ardiaDir, 'Flat'), 'a file in place of a profile');
    symlinkSync(join(ardiaDir, 'Default'), join(ardiaDir, 'Profile Link'));
    expect(await rows(), 'the two real profiles').toEqual([
      ['ardia', 'Default', '2.0'],
      ['ardia', 'Profile 1', '1.0'],
    ]);
  });

  it('finds a version folder in the root that is given and not in the other one', async () => {
    add('Default', '2.0', { browser: 'ardia' });
    expect(await findVersionFolder(ardiaDir, 'Default', id, '2.0'), 'in Ardia').toBe(browsers.directoryOf('Default', '2.0', 'ardia'));
    expect(await findVersionFolder(chromeDir, 'Default', id, '2.0'), 'not in Chrome').toBeUndefined();
  });

  it('finds nothing through a root that is a link', async () => {
    add('Default', '2.0', { browser: 'ardia' });
    const linked = join(base, 'Linked');
    symlinkSync(ardiaDir, linked);
    expect(await findVersionFolder(linked, 'Default', id, '2.0'), 'a linked root').toBeUndefined();
  });
});

describe('the default data folders', () => {
  it('are Google/Chrome and com.ardia.browser/Chromium in the Application Support folder they are given', () => {
    expect(defaultChromeDataDir('/var/app data'), 'Chrome').toBe('/var/app data/Google/Chrome');
    expect(defaultArdiaDataDir('/var/app data'), 'Ardia').toBe('/var/app data/com.ardia.browser/Chromium');
  });
});
