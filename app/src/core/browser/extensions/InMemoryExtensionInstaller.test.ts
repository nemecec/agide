import { describe, expect, it, vi } from 'vitest';
import { EXTENSION_CATALOG } from './catalog';
import { newDeveloperKey, sharedDeveloperKey } from './developerKeyFixture';
import { FIXTURE_FILES, describeExtensionInstallerContract, fixtureManifest, type InstallerHarness } from './extensionInstallerContract';
import { InMemoryChromeData, InMemoryExtensionInstaller, type FixtureEntry } from './InMemoryExtensionInstaller';
import { InMemoryExtensionStore } from './InMemoryExtensionStore';
import { InMemoryWebStoreDownloader } from './InMemoryWebStoreDownloader';
import { DEFAULT_EXTENSION_SETTINGS, type ResolvedExtensionSettings } from './settings';
import type { ExtensionVersion } from './types';

const LIMITS = { maxFiles: 20, maxBytes: 10_000 };

/** The installer over its own developer key; the downloader is the one part that a build without the Web Store download leaves out. */
function parts(options: { readonly extraCatalog?: readonly { readonly id: string }[]; readonly withoutDownloader?: boolean } = {}) {
  const developer = sharedDeveloperKey();
  const downloader = new InMemoryWebStoreDownloader();
  const store = new InMemoryExtensionStore();
  const chrome = new InMemoryChromeData(developer.id);
  let settings: ResolvedExtensionSettings = DEFAULT_EXTENSION_SETTINGS;
  let now = Date.parse('2026-12-04T08:00:00.000Z');
  const installer = new InMemoryExtensionInstaller({
    store,
    chrome,
    settings: () => settings,
    now: () => new Date(now),
    ...(options.withoutDownloader === true ? {} : { downloader, stagedFiles: (folder: string) => downloader.stagedFiles(folder), removeStaged: (dir: string) => downloader.removeStaged(dir) }),
    catalog: [{ ...EXTENSION_CATALOG[0]!, id: developer.id }, ...(options.extraCatalog ?? []).map((entry) => ({ ...EXTENSION_CATALOG[0]!, id: entry.id }))],
    limits: LIMITS,
  });
  return {
    developer,
    downloader,
    store,
    chrome,
    installer,
    setSettings: (change: Partial<ResolvedExtensionSettings>) => {
      settings = { ...settings, ...change };
    },
    advanceClock: (ms: number) => {
      now += ms;
    },
  };
}

function harness(): InstallerHarness {
  const { developer, downloader, store, chrome, installer, setSettings, advanceClock } = parts();
  return {
    installer,
    store,
    extensionId: developer.id,
    developerKey: developer.base64,
    chrome,
    webStore: { serve: (spec) => downloader.serve(spec), serveNoUpdate: () => downloader.serveNoUpdate(), counts: () => ({ checks: downloader.checks, packages: downloader.packages }) },
    limits: LIMITS,
    setSettings,
    advanceClock,
    storedFiles: (row: ExtensionVersion) => installer.storedFiles(row.dir),
    readStored: (row, path) => installer.readStored(row.dir, path),
    tamper: (row, path, text) => installer.tamper(row.dir, path, text),
    deleteFolder: (row) => installer.deleteStored(row.dir),
    incoming: () => [...installer.incoming(), ...downloader.entries('.incoming').map((path) => `.incoming/${path}`)].sort(),
    leaveIncomingLeftover: () => installer.leaveIncomingLeftover(),
    close: () => undefined,
  };
}

describeExtensionInstallerContract('InMemoryExtensionInstaller', harness);

/** A harness without a Web Store: the cases that need one are skipped and the rest run. */
describeExtensionInstallerContract('InMemoryExtensionInstaller without a downloader', () => {
  const { developer, store, chrome, installer, setSettings, advanceClock } = parts({ withoutDownloader: true });
  return {
    installer,
    store,
    extensionId: developer.id,
    developerKey: developer.base64,
    chrome,
    limits: LIMITS,
    setSettings,
    advanceClock,
    storedFiles: (row: ExtensionVersion) => installer.storedFiles(row.dir),
    readStored: (row, path) => installer.readStored(row.dir, path),
    tamper: (row, path, text) => installer.tamper(row.dir, path, text),
    deleteFolder: (row) => installer.deleteStored(row.dir),
    incoming: () => installer.incoming(),
    leaveIncomingLeftover: () => installer.leaveIncomingLeftover(),
    close: () => undefined,
  };
});

describe('InMemoryExtensionInstaller: paths that a simulated folder can hold and a folder on a disk cannot', () => {
  const cases: [string, Record<string, FixtureEntry>][] = [
    ['a dot-dot path', { '../outside.js': 'x' }],
    ['a nested dot-dot path', { 'a/../../outside.js': 'x' }],
    ['an absolute path', { '/abs.js': 'x' }],
    ['a doubled slash', { 'a//b.js': 'x' }],
    ['a trailing slash', { 'dir/': 'x' }],
  ];

  it.each(cases)('refuses %s before any row is recorded', async (_what, extra) => {
    const { developer, store, chrome, installer } = parts();
    chrome.add({ profileFolder: 'Default', version: '3.0', files: { 'manifest.json': fixtureManifest('3.0', { key: developer.base64 }), ...FIXTURE_FILES, ...extra } });
    await expect(installer.importFromChrome({ extensionId: developer.id, profileFolder: 'Default', version: '3.0' })).rejects.toMatchObject({ code: 'refused', reason: 'path' });
    expect(store.list(), 'no row').toEqual([]);
  });
});

describe('InMemoryExtensionInstaller: the Web Store check at start with more than one extension', () => {
  it('asks for every extension that has a row, and then not again within a day', async () => {
    const second = newDeveloperKey();
    const { developer, downloader, installer, chrome, setSettings, advanceClock } = parts({ extraCatalog: [second] });
    for (const [id, key] of [[developer.id, developer.base64], [second.id, second.base64]] as const) {
      chrome.add({ extensionId: id, profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key }), ...FIXTURE_FILES } });
      const row = await installer.importFromChrome({ extensionId: id, profileFolder: 'Default', version: '1.0' });
      await installer.approve({ extensionId: id, version: '1.0', treeHash: row.treeHash, acceptedPermissions: [] });
    }
    setSettings({ checkWebStoreAtStart: true, scanChromeAtStart: false });
    downloader.serve({ version: '2.0' });
    const first = await installer.startChecks();
    expect(downloader.checks, 'one request per extension').toBe(2);
    expect(first.offers.map((offer) => offer.extensionId).sort(), 'an offer for each').toEqual([developer.id, second.id].sort());
    await installer.startChecks();
    expect(downloader.checks, 'nothing more within the day').toBe(2);
    advanceClock(25 * 60 * 60 * 1000);
    await installer.startChecks();
    expect(downloader.checks, 'both again after a day').toBe(4);
  });

  it('asks again at the next start the extensions whose check failed, and not before a day the one that answered', async () => {
    const second = newDeveloperKey();
    const { developer, downloader, installer, chrome, setSettings, advanceClock } = parts({ extraCatalog: [second] });
    for (const [id, key] of [[developer.id, developer.base64], [second.id, second.base64]] as const) {
      chrome.add({ extensionId: id, profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key }), ...FIXTURE_FILES } });
      await installer.importFromChrome({ extensionId: id, profileFolder: 'Default', version: '1.0' });
    }
    setSettings({ checkWebStoreAtStart: true, scanChromeAtStart: false });
    downloader.serve({ version: '2.0' });
    const answer = downloader.check.bind(downloader);
    let secondFails = true;
    const asked = vi.spyOn(downloader, 'check').mockImplementation(async (id, approved, signal) => {
      if (id === second.id && secondFails) throw new Error('the Web Store did not answer');
      return answer(id, approved, signal);
    });
    const askedIds = (from = 0): string[] => asked.mock.calls.slice(from).map((call) => call[0]).sort();
    const both = [developer.id, second.id].sort();
    expect((await installer.startChecks()).offers.map((offer) => offer.extensionId), 'only the extension that was answered has an offer').toEqual([developer.id]);
    expect(askedIds(), 'both were asked').toEqual(both);
    secondFails = false;
    expect((await installer.startChecks()).offers.map((offer) => offer.extensionId), 'the next start offers the one that failed').toEqual([second.id]);
    expect(askedIds(2), 'only the one that failed is asked again').toEqual([second.id]);
    await installer.startChecks();
    expect(asked.mock.calls, 'both answered, so no one is asked within the day').toHaveLength(3);
    advanceClock(25 * 60 * 60 * 1000);
    await installer.startChecks();
    expect(askedIds(3), 'after a day both are asked again').toEqual(both);
  });

  it('asks again at the next start every extension when every check of a start failed', async () => {
    const second = newDeveloperKey();
    const { developer, downloader, installer, chrome, setSettings } = parts({ extraCatalog: [second] });
    for (const [id, key] of [[developer.id, developer.base64], [second.id, second.base64]] as const) {
      chrome.add({ extensionId: id, profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key }), ...FIXTURE_FILES } });
      await installer.importFromChrome({ extensionId: id, profileFolder: 'Default', version: '1.0' });
    }
    setSettings({ checkWebStoreAtStart: true, scanChromeAtStart: false });
    downloader.serve({ version: '2.0', flaw: 'two_apps' });
    expect((await installer.startChecks()).offers, 'every check failed').toEqual([]);
    expect(downloader.checks, 'both were tried').toBe(2);
    downloader.serve({ version: '2.0' });
    expect((await installer.startChecks()).offers, 'the next start offers').toHaveLength(2);
    expect(downloader.checks, 'asked again').toBe(4);
  });
});

describe('InMemoryExtensionInstaller: without a Web Store port', () => {
  it('answers unavailable to the check and the download of a catalog extension, and asks nothing at start', async () => {
    const { developer, chrome, installer, setSettings } = parts({ withoutDownloader: true });
    chrome.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: developer.base64 }), ...FIXTURE_FILES } });
    await installer.importFromChrome({ extensionId: developer.id, profileFolder: 'Default', version: '1.0' });
    setSettings({ checkWebStoreAtStart: true, scanChromeAtStart: false });
    await expect(installer.webStoreCheck(developer.id), 'the check').rejects.toMatchObject({ code: 'unavailable' });
    await expect(installer.download({ extensionId: developer.id, version: '1.0' }), 'the download').rejects.toMatchObject({ code: 'unavailable' });
    expect(await installer.startChecks(), 'the start check').toEqual({ changed: [], offers: [] });
  });
});
