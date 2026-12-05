import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG } from './catalog';
import { sharedDeveloperKey } from './developerKeyFixture';
import { FIXTURE_FILES, describeExtensionInstallerContract, fixtureManifest, type InstallerHarness } from './extensionInstallerContract';
import { InMemoryBrowserData, InMemoryExtensionInstaller, type FixtureEntry } from './InMemoryExtensionInstaller';
import { InMemoryExtensionStore } from './InMemoryExtensionStore';
import { DEFAULT_EXTENSION_SETTINGS, type ResolvedExtensionSettings } from './settings';
import type { ExtensionVersion } from './types';

const LIMITS = { maxFiles: 20, maxBytes: 10_000 };

/** The installer over its own developer key. */
function parts() {
  const developer = sharedDeveloperKey();
  const store = new InMemoryExtensionStore();
  const browsers = new InMemoryBrowserData(developer.id);
  let settings: ResolvedExtensionSettings = DEFAULT_EXTENSION_SETTINGS;
  const installer = new InMemoryExtensionInstaller({
    store,
    browsers,
    settings: () => settings,
    now: () => new Date('2026-12-04T08:00:00.000Z'),
    catalog: [{ ...EXTENSION_CATALOG[0]!, id: developer.id }],
    limits: LIMITS,
  });
  return {
    developer,
    store,
    browsers,
    installer,
    setSettings: (change: Partial<ResolvedExtensionSettings>) => {
      settings = { ...settings, ...change };
    },
  };
}

function harness(): InstallerHarness {
  const { developer, store, browsers, installer, setSettings } = parts();
  return {
    installer,
    store,
    extensionId: developer.id,
    developerKey: developer.base64,
    browsers,
    limits: LIMITS,
    setSettings,
    storedFiles: (row: ExtensionVersion) => installer.storedFiles(row.dir),
    readStored: (row, path) => installer.readStored(row.dir, path),
    tamper: (row, path, text) => installer.tamper(row.dir, path, text),
    deleteFolder: (row) => installer.deleteStored(row.dir),
    incoming: () => installer.incoming(),
    leaveIncomingLeftover: () => installer.leaveIncomingLeftover(),
    close: () => undefined,
  };
}

describeExtensionInstallerContract('InMemoryExtensionInstaller', harness);

describe('InMemoryExtensionInstaller: paths that a simulated folder can hold and a folder on a disk cannot', () => {
  const cases: [string, Record<string, FixtureEntry>][] = [
    ['a dot-dot path', { '../outside.js': 'x' }],
    ['a nested dot-dot path', { 'a/../../outside.js': 'x' }],
    ['an absolute path', { '/abs.js': 'x' }],
    ['a doubled slash', { 'a//b.js': 'x' }],
    ['a trailing slash', { 'dir/': 'x' }],
  ];

  it.each(cases)('refuses %s before any row is recorded', async (_what, extra) => {
    const { developer, store, browsers, installer } = parts();
    browsers.add({ profileFolder: 'Default', version: '3.0', files: { 'manifest.json': fixtureManifest('3.0', { key: developer.base64 }), ...FIXTURE_FILES, ...extra } });
    await expect(installer.importFromProfile({ browser: 'chrome', extensionId: developer.id, profileFolder: 'Default', version: '3.0' })).rejects.toMatchObject({ code: 'refused', reason: 'path' });
    expect(store.list(), 'no row').toEqual([]);
  });
});
