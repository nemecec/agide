import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore } from '../../store/Store';
import { CommandError, type CommandContext } from '../../commands/types';
import { EXTENSION_CATALOG } from './catalog';
import { createExtensionHandlers } from './createExtensionHandlers';
import { sharedDeveloperKey } from './developerKeyFixture';
import { FIXTURE_FILES, fixtureManifest } from './extensionInstallerContract';
import { NodeBrowserData } from './install/browserFolderFixture';
import { NodeExtensionInstaller } from './install/NodeExtensionInstaller';
import { removeTrees } from '../../fixtures/tempTrees';
import { sharedSigningKey } from './install/verifiedContentsFixture';
import { resolveExtensionSettings, type BrowserExtensionSettingsInput } from './settings';
import { SqliteExtensionStore } from './store/SqliteExtensionStore';
import { DAMAGED_RECORD, type BrowserExtensionEvent, type ExtensionVersion } from './types';

const ctx: CommandContext = { caller: { kind: 'ui' } };
const bases: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  try {
    for (const close of closers.splice(0)) close();
  } finally {
    removeTrees(...bases.splice(0));
  }
});

/** The handlers over the SQLite store, the installer over a temporary data folder and temporary Chrome and Ardia folders. */
function rig() {
  const base = mkdtempSync(join(tmpdir(), 'agide-ext-handlers-'));
  bases.push(base);
  const developer = sharedDeveloperKey();
  const catalog = [{ ...EXTENSION_CATALOG[0]!, id: developer.id }];
  const dataDir = join(base, 'data');
  mkdirSync(dataDir);
  const db = openStore(':memory:');
  closers.push(() => db.close());
  const store = new SqliteExtensionStore(db);
  const browsers = new NodeBrowserData({ chrome: join(base, 'Chrome'), ardia: join(base, 'Ardia') }, developer.id, sharedSigningKey());
  const state: { stored: BrowserExtensionSettingsInput | undefined } = { stored: undefined };
  const events: BrowserExtensionEvent[] = [];
  const installer = new NodeExtensionInstaller({
    store,
    dataDir,
    roots: browsers.roots(),
    settings: () => resolveExtensionSettings(state.stored),
    now: () => new Date('2026-12-04T08:00:00.000Z'),
    catalog,
    webStoreKey: sharedSigningKey().spki,
  });
  const clearData = vi.fn(async (_id: string): Promise<void> => undefined);
  const handlers = createExtensionHandlers({
    store,
    installer,
    now: () => new Date('2026-12-04T08:00:00.000Z'),
    catalog,
    settings: {
      stored: () => state.stored,
      write: (next) => {
        state.stored = next;
      },
    },
    emit: (event) => void events.push(event),
    reloadTabs: () => 0,
    clearData,
  });
  const addChrome = (version: string, browser: 'chrome' | 'ardia' = 'chrome') =>
    browsers.add({ browser, profileFolder: 'Default', profileName: 'Person 1', version, writtenAt: '2026-11-10T08:00:00.000Z', files: { 'manifest.json': fixtureManifest(version, { key: developer.base64 }), ...FIXTURE_FILES } });
  return { base, dataDir, developer, db, store, browsers, installer, handlers, state, events, clearData, addChrome };
}

describe('createExtensionHandlers over the SQLite store and the installer on disk', () => {
  it('takes a version from a Chrome profile through import, approval, the service switch and removal', async () => {
    const r = rig();
    r.addChrome('2.0');
    const scanned = (await r.handlers.browser_extensions_scan({}, ctx)) as { candidates: { profileName?: string; version: string }[] };
    expect(scanned.candidates.map((candidate) => [candidate.profileName, candidate.version]), 'the scan names the profile as Chrome shows it').toEqual([['Person 1', '2.0']]);

    const imported = (await r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.developer.id, profileFolder: 'Default', version: '2.0' }, ctx)) as { version: ExtensionVersion };
    expect(imported.version, 'a pending row').toMatchObject({ state: 'pending', verification: 'webstore_signature' });
    expect(r.handlers.status()[0]?.pending?.version, 'the status shows it pending').toBe('2.0');

    const approved = (await r.handlers.browser_extension_approve({ extensionId: r.developer.id, version: '2.0', treeHash: imported.version.treeHash, acceptedPermissions: [] }, ctx)) as { version: ExtensionVersion };
    expect(approved.version.state, 'approved').toBe('approved');
    const folder = join(r.dataDir, approved.version.dir);
    expect(existsSync(join(folder, 'background.js')), 'the files are in the store').toBe(true);

    await r.handlers.browser_extension_set_services({ extensionId: r.developer.id, services: ['web'] }, ctx);
    expect(r.state.stored?.enabled?.[r.developer.id]?.services, 'the service is switched on in the settings').toEqual(['web']);

    await r.handlers.browser_extension_remove({ extensionId: r.developer.id, clearData: true }, ctx);
    expect(r.clearData, 'the data is cleared').toHaveBeenCalledWith(r.developer.id);
    expect(existsSync(folder), 'the files are removed').toBe(false);
    expect(r.state.stored?.enabled, 'the settings of the extension are dropped').toEqual({});
    expect(r.handlers.status()[0], 'nothing is left of the extension').toMatchObject({ approved: null, pending: null, previous: null });
    expect(r.events.map((event) => event.type), 'one event for each change').toEqual(Array(4).fill('browser.extensions_changed'));
  });

  it('takes a version from an Ardia profile through the scan and the import', async () => {
    const r = rig();
    r.addChrome('2.0');
    r.addChrome('3.0', 'ardia');
    const scanned = (await r.handlers.browser_extensions_scan({}, ctx)) as { candidates: { browser: string; version: string }[] };
    expect(scanned.candidates.map((candidate) => [candidate.browser, candidate.version]), 'the Ardia version first').toEqual([
      ['ardia', '3.0'],
      ['chrome', '2.0'],
    ]);
    expect(r.handlers.status()[0]?.update, 'the offer names Ardia').toMatchObject({ version: '3.0', source: { kind: 'ardia_profile', profile: 'Default', profileName: 'Person 1' } });
    const imported = (await r.handlers.browser_extension_import({ browser: 'ardia', extensionId: r.developer.id, profileFolder: 'Default', version: '3.0' }, ctx)) as { version: ExtensionVersion };
    expect(imported.version, 'a pending Ardia row').toMatchObject({ state: 'pending', verification: 'webstore_signature', source: { kind: 'ardia_profile', profile: 'Default' } });
    expect(r.store.pending(r.developer.id)?.source.kind, 'stored with its kind').toBe('ardia_profile');
    expect(r.handlers.status()[0]?.update ?? null, 'neither the pending version nor the older Chrome version is offered').toBeNull();
  });

  it('shows an approved copy that changed on disk after the checks at start as changed, with nothing approved', async () => {
    const r = rig();
    r.addChrome('2.0');
    const imported = (await r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.developer.id, profileFolder: 'Default', version: '2.0' }, ctx)) as { version: ExtensionVersion };
    const approved = (await r.handlers.browser_extension_approve({ extensionId: r.developer.id, version: '2.0', treeHash: imported.version.treeHash, acceptedPermissions: [] }, ctx)) as { version: ExtensionVersion };
    const folder = join(r.dataDir, approved.version.dir);
    chmodSync(folder, 0o755);
    writeFileSync(join(folder, 'planted.js'), 'x');
    await r.installer.startChecks();
    expect(r.handlers.status()[0], 'changed on disk, not approved').toMatchObject({ changedOnDisk: true, approved: null });
  });

  it('answers a failure of the file system as a failed command with a fixed text, no path, and no event', async () => {
    const r = rig();
    r.addChrome('2.0');
    writeFileSync(join(r.dataDir, 'browser-extensions'), 'a file where the store folder belongs');
    let error: unknown;
    try {
      await r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.developer.id, profileFolder: 'Default', version: '2.0' }, ctx);
    } catch (caught) {
      error = caught;
    }
    expect(error, 'a command error').toBeInstanceOf(CommandError);
    expect(error, 'failed, with the reason').toMatchObject({ code: 'failed', details: { reason: 'unavailable' } });
    expect((error as CommandError).message, 'the fixed text with the name of the error').toMatch(/^The extension files could not be read or written \(E[A-Z0-9]+\)\.$/);
    expect((error as CommandError).message, 'no path').not.toContain(r.base);
    expect(r.events, 'nothing changed').toEqual([]);
  });

  it('keeps the state command working when the stored record of the approved row is damaged, and shows nothing approved from it and the copy as not loaded', async () => {
    const r = rig();
    r.addChrome('2.0');
    const imported = (await r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.developer.id, profileFolder: 'Default', version: '2.0' }, ctx)) as { version: ExtensionVersion };
    await r.handlers.browser_extension_approve({ extensionId: r.developer.id, version: '2.0', treeHash: imported.version.treeHash, acceptedPermissions: [] }, ctx);
    r.db.prepare('UPDATE browser_extension_versions SET permissions_json = ?').run('{');
    const state = (await r.handlers.browser_extensions_state({}, ctx)) as { extensions: { approved: unknown; pending: unknown; changedOnDisk: boolean }[] };
    expect(state.extensions[0], 'nothing is approved, and the card is told that the copy is not loaded').toMatchObject({ approved: null, pending: null, changedOnDisk: true });
    expect((await r.installer.startChecks()).changed.map((row) => [row.version, row.state, row.refusal]), 'the start checks report the row and do not write it').toEqual([['2.0', 'refused', DAMAGED_RECORD]]);
    expect(r.db.prepare('SELECT state FROM browser_extension_versions').all(), 'the table still holds the row as approved').toEqual([{ state: 'approved' }]);
  });

  it('leaves a loaded approved copy as it is when the stored record of the previous row or of the pending row is damaged, and discards either', async () => {
    const r = rig();
    const take = async (version: string): Promise<{ readonly row: ExtensionVersion; readonly treeHash: string }> => {
      r.addChrome(version);
      const imported = (await r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.developer.id, profileFolder: 'Default', version }, ctx)) as { version: ExtensionVersion };
      return { row: imported.version, treeHash: imported.version.treeHash };
    };
    const approve = async (version: string, treeHash: string): Promise<void> => {
      await r.handlers.browser_extension_approve({ extensionId: r.developer.id, version, treeHash, acceptedPermissions: [] }, ctx);
    };
    const first = await take('1.0');
    await approve('1.0', first.treeHash);
    const second = await take('2.0');
    await approve('2.0', second.treeHash);
    const third = await take('3.0');
    r.db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE version IN (?, ?)').run('{', '1.0', '3.0');

    expect(r.handlers.status()[0], 'the approved copy is approved and loads; the damaged rows are neither previous nor pending').toMatchObject({ approved: { version: '2.0' }, previous: null, pending: null, changedOnDisk: false });
    expect((await r.installer.startChecks()).changed.map((row) => [row.version, row.damagedFrom]), 'the checks report both, with the state of the table').toEqual([
      ['3.0', 'pending'],
      ['1.0', 'previous'],
    ]);
    for (const row of [first, third]) {
      await r.handlers.browser_extension_discard({ extensionId: r.developer.id, version: row.row.version, treeHash: row.treeHash }, ctx);
      expect(existsSync(join(r.dataDir, row.row.dir)), `the folder of ${row.row.version} is gone`).toBe(false);
    }
    expect(r.store.list().map((row) => [row.version, row.state]), 'only the approved row is left').toEqual([['2.0', 'approved']]);
    expect(existsSync(join(r.dataDir, second.row.dir)), 'the folder of the approved version stays').toBe(true);
    expect(r.handlers.status()[0], 'the status is as it was').toMatchObject({ approved: { version: '2.0' }, changedOnDisk: false });
  });

  it('takes an approved version whose stored record is damaged through the checks at start, a rollback and a discard, and leaves no folder of it', async () => {
    const r = rig();
    const take = async (version: string): Promise<ExtensionVersion> => {
      r.addChrome(version);
      const imported = (await r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.developer.id, profileFolder: 'Default', version }, ctx)) as { version: ExtensionVersion };
      const approved = (await r.handlers.browser_extension_approve({ extensionId: r.developer.id, version, treeHash: imported.version.treeHash, acceptedPermissions: [] }, ctx)) as { version: ExtensionVersion };
      return approved.version;
    };
    const first = await take('1.0');
    const second = await take('2.0');
    r.db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE version = ?').run('{', '2.0');

    expect(r.handlers.status()[0], 'nothing is approved, the readable version stays the previous one, and the card is told that the copy is not loaded').toMatchObject({ approved: null, previous: { version: '1.0' }, changedOnDisk: true });
    const checks = await r.installer.startChecks();
    expect(checks.changed.map((row) => [row.version, row.refusal]), 'the checks at start report the damaged row to the host').toEqual([['2.0', DAMAGED_RECORD]]);

    const rolledBack = (await r.handlers.browser_extension_rollback({ extensionId: r.developer.id }, ctx)) as { version: ExtensionVersion };
    expect(rolledBack.version, 'the rollback works and the rolled back version is approved').toMatchObject({ version: '1.0', state: 'approved' });
    expect(r.handlers.status()[0], 'the status shows it approved, and the old damaged row does not say that the approved copy is not loaded').toMatchObject({ approved: { version: '1.0' }, previous: null, changedOnDisk: false });

    await r.handlers.browser_extension_discard({ extensionId: r.developer.id, version: '2.0', treeHash: second.treeHash }, ctx);
    expect(existsSync(join(r.dataDir, second.dir)), 'the folder of the damaged row is gone').toBe(false);
    expect(existsSync(join(r.dataDir, first.dir)), 'the folder of the approved version stays').toBe(true);
    expect(r.store.list().map((row) => row.version), 'one row is left').toEqual(['1.0']);
  });
});
