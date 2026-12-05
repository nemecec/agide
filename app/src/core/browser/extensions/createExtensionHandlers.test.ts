import { describe, expect, it, vi } from 'vitest';
import { CommandError, type CommandContext } from '../../commands/types';
import { EXTENSION_CATALOG } from './catalog';
import { createExtensionHandlers } from './createExtensionHandlers';
import { sharedDeveloperKey } from './developerKeyFixture';
import { FIXTURE_FILES, fixtureManifest } from './extensionInstallerContract';
import { pendingRow } from './extensionStoreContract';
import { InMemoryBrowserData, InMemoryExtensionInstaller } from './InMemoryExtensionInstaller';
import { InMemoryExtensionStore } from './InMemoryExtensionStore';
import { resolveExtensionSettings, type BrowserExtensionSettingsInput } from './settings';
import { ExtensionError, type BrowserExtensionEvent, type ImportCandidate, type NewExtensionVersion, type UpdateOffer } from './types';
import { offerOf } from './updateOffers';

const ctx: CommandContext = { caller: { kind: 'ui' } };
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T08:00:00.000Z');
const TICKED_AT = '2026-12-04T07:00:00.000Z';
const ID = EXTENSION_CATALOG[0]!.id;
const OTHER_ID = 'p'.repeat(32);

/**
 * `developer` gives the rig a catalog whose extension has the id of a key generated for the test, so the installer can import a
 * folder that holds that key; without it the catalog is the real one, which the settings are read against.
 */
function rig(options: { readonly stored?: BrowserExtensionSettingsInput; readonly developer?: boolean; readonly withOther?: boolean; readonly grow?: boolean } = {}) {
  const developer = sharedDeveloperKey();
  const own = options.developer === true ? [{ ...EXTENSION_CATALOG[0]!, id: developer.id }] : EXTENSION_CATALOG;
  const catalog = options.withOther === true ? [...own, { ...EXTENSION_CATALOG[0]!, id: OTHER_ID, name: 'Other' }] : [...own];
  const store = new InMemoryExtensionStore();
  const browsers = new InMemoryBrowserData(developer.id);
  const clock = { now: NOW };
  const state: { stored: BrowserExtensionSettingsInput | undefined } = { stored: options.stored };
  const writes: BrowserExtensionSettingsInput[] = [];
  const failing: { write?: Error; read?: Error } = {};
  const events: BrowserExtensionEvent[] = [];
  /** The offers the status reads: a test sets them as the checks at start would, and the scan command replaces them. */
  const offers = {
    list: [] as UpdateOffer[],
    tickets: [] as number[],
    current: () => offers.list,
    begin: () => offers.tickets.push(offers.tickets.length + 1),
    found: (_ticket: number, candidates: readonly ImportCandidate[]) => void (offers.list = candidates.map(offerOf)),
  };
  const monitorChanged = vi.fn();
  const installer = new InMemoryExtensionInstaller({ store, browsers, settings: () => resolveExtensionSettings(state.stored), now: () => new Date(clock.now), catalog });
  const reloadTabs = vi.fn((_service: string): number | Promise<number> => 3);
  const clearData = vi.fn(async (_id: string): Promise<void> => undefined);
  const handlers = createExtensionHandlers({
    store,
    installer,
    now: () => new Date(clock.now),
    // With the real catalog the handlers get none, so the catalog of the program is the default under test.
    ...(options.developer !== true && options.withOther !== true && options.grow !== true ? {} : { catalog }),
    settings: {
      stored: () => {
        if (failing.read !== undefined) throw failing.read;
        return state.stored;
      },
      write: (next) => {
        if (failing.write !== undefined) throw failing.write;
        state.stored = next;
        writes.push(next);
      },
    },
    offers,
    monitorChanged,
    emit: (event) => void events.push(event),
    reloadTabs,
    clearData,
  });
  const id = catalog[0]!.id;
  const addChrome = (version: string, profileFolder = 'Default', over: { readonly manifest?: string; readonly browser?: 'chrome' | 'ardia' } = {}) =>
    browsers.add({ ...(over.browser === undefined ? {} : { browser: over.browser }), profileFolder, version, writtenAt: '2026-11-10T08:00:00.000Z', files: { 'manifest.json': over.manifest ?? fixtureManifest(version, { key: developer.base64 }), ...FIXTURE_FILES } });
  const importVersion = (version: string, profileFolder = 'Default', over: { readonly manifest?: string; readonly browser?: 'chrome' | 'ardia' } = {}) => {
    addChrome(version, profileFolder, over);
    return handlers.browser_extension_import({ extensionId: id, browser: over.browser ?? 'chrome', profileFolder, version }, ctx) as Promise<{ version: ReturnType<typeof store.list>[number] }>;
  };
  const row = (over: Partial<NewExtensionVersion> & { readonly treeSeed?: string } = {}) => store.insert(pendingRow({ extensionId: id, ...over }));
  const approveRow = (over: Partial<NewExtensionVersion> & { readonly treeSeed?: string } = {}) => {
    const inserted = row(over);
    store.approve(id, inserted.version, inserted.treeHash, TICKED_AT);
    return store.approved(id)!;
  };
  const status = () => handlers.status()[0]!;
  return { id, developer, catalog, store, browsers, installer, clock, state, writes, failing, events, offers, monitorChanged, reloadTabs, clearData, handlers, addChrome, importVersion, row, approveRow, status };
}

async function failure(run: () => unknown): Promise<CommandError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error('expected the command to fail');
}

describe('createExtensionHandlers: the status of each extension', () => {
  it('lists one entry per catalog extension, with the catalog name and the defaults when nothing is imported', () => {
    const r = rig();
    expect(r.handlers.status(), 'one entry').toEqual([
      {
        extensionId: r.id,
        name: EXTENSION_CATALOG[0]!.name,
        approved: null,
        pending: null,
        previous: null,
        changedOnDisk: false,
        services: [],
        allowHosts: EXTENSION_CATALOG[0]!.defaultAllowHosts,
        ageDays: null,
        stale: false,
        update: null,
        blocked: [],
      },
    ]);
  });

  it('shows the approved, pending and previous rows and takes the name from the approved row first, then the pending one', () => {
    const r = rig();
    r.approveRow({ version: '1.0', name: 'Name of 1.0', treeSeed: 'a' });
    r.approveRow({ version: '2.0', name: 'Name of 2.0', treeSeed: 'b' });
    r.row({ version: '3.0', name: 'Name of 3.0', treeSeed: 'c' });
    const status = r.status();
    expect([status.approved?.version, status.pending?.version, status.previous?.version], 'the rows').toEqual(['2.0', '3.0', '1.0']);
    expect(status.name, 'the approved name').toBe('Name of 2.0');
  });

  it('takes the name of the pending row while nothing is approved, and the catalog name for a refused row', () => {
    const r = rig();
    r.row({ version: '3.0', name: 'Name of 3.0', treeSeed: 'c' });
    expect(r.status().name, 'the pending name').toBe('Name of 3.0');
    const second = rig();
    second.store.insert(pendingRow({ extensionId: second.id, state: 'refused', refusal: 'no', name: 'Refused name' } as Partial<NewExtensionVersion>));
    expect(second.status().name, 'a refused row names nothing').toBe(EXTENSION_CATALOG[0]!.name);
  });

  it('says a copy changed on disk when a row is marked changed, and shows no approved row then', () => {
    const r = rig();
    const approved = r.approveRow({ version: '1.0', treeSeed: 'a' });
    expect(r.status().changedOnDisk, 'unchanged').toBe(false);
    r.store.markChanged(r.id, approved.version, approved.treeHash);
    expect(r.status().changedOnDisk, 'changed').toBe(true);
    expect(r.status().approved, 'nothing approved').toBeNull();
  });

  it('reads the services and the allowed hosts from the settings, and falls back to the catalog hosts for a list that was never set', () => {
    const r = rig();
    r.state.stored = { enabled: { [r.id]: { services: ['web', 'github'] } } };
    expect(r.status().services, 'the switched-on services').toEqual(['web', 'github']);
    expect(r.status().allowHosts, 'the catalog hosts').toEqual(EXTENSION_CATALOG[0]!.defaultAllowHosts);
    r.state.stored = { enabled: { [r.id]: { services: [], allowHosts: ['example.com'] } } };
    expect(r.status().allowHosts, 'the user\'s list').toEqual(['example.com']);
  });

  it('resolves the settings over the catalog it was given, so the entries of a run catalog show their services and hosts', () => {
    const r = rig({ withOther: true, stored: { enabled: { [ID]: { services: ['jira'] }, [OTHER_ID]: { services: ['web'], allowHosts: ['api.test'] } } } });
    const [own, other] = r.handlers.status();
    expect(own?.services, 'the program catalog entry keeps its services').toEqual(['jira']);
    expect(other?.services, 'the services of the other entry').toEqual(['web']);
    expect(other?.allowHosts, 'the hosts of the other entry').toEqual(['api.test']);
  });

  it('reads a catalog that grows at each call, as the run catalog does when the test seam imports', () => {
    const r = rig({ grow: true, stored: { enabled: { [OTHER_ID]: { services: ['web'] } } } });
    expect(r.status().services, 'the program entry has no services').toEqual([]);
    r.catalog.push({ ...EXTENSION_CATALOG[0]!, id: OTHER_ID, name: 'Other' });
    expect(r.handlers.status().find((entry) => entry.extensionId === OTHER_ID)?.services, 'the added entry resolves').toEqual(['web']);
  });

  it('leaves out of the status a blocked host that the list allows, also when the row was recorded after the change', () => {
    const r = rig({ stored: { enabled: { [ID]: { allowHosts: ['example.com'] } } } });
    r.store.recordBlocked(r.id, 'web', 'example.com', TICKED_AT);
    r.store.recordBlocked(r.id, 'web', 'evil.example', TICKED_AT);
    expect(r.status().blocked.map((entry) => entry.host), 'only the host the list does not allow').toEqual(['evil.example']);
    expect(r.store.blocked(r.id), 'the store keeps its rows').toHaveLength(2);
  });

  it('lists the blocked hosts of the extension', () => {
    const r = rig();
    r.store.recordBlocked(r.id, 'web', 'evil.example', TICKED_AT);
    expect(r.status().blocked.map((entry) => [entry.service, entry.host, entry.count]), 'the blocked host').toEqual([['web', 'evil.example', 1]]);
  });

  describe('age and the stale warning', () => {
    const at = (r: ReturnType<typeof rig>, ms: number): string => new Date(r.clock.now - ms).toISOString();

    it('counts whole days since Chrome wrote the approved folder, and warns only when the age passes the limit', () => {
      const r = rig();
      r.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(r, 100 * DAY) } });
      expect([r.status().ageDays, r.status().stale], '100 days against the default of 90').toEqual([100, true]);
    });

    it('counts whole days by dropping the part of a day, not by rounding', () => {
      const r = rig();
      r.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(r, 100 * DAY + 0.6 * DAY) } });
      expect(r.status().ageDays, 'a hundred days and most of another is a hundred').toBe(100);
    });

    it('does not warn at exactly the limit and warns one millisecond after it', () => {
      const exact = rig();
      exact.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(exact, 90 * DAY) } });
      expect([exact.status().ageDays, exact.status().stale], 'exactly 90 days').toEqual([90, false]);
      const over = rig();
      over.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(over, 90 * DAY + 1) } });
      expect([over.status().ageDays, over.status().stale], 'one millisecond over').toEqual([90, true]);
    });

    it('uses the limit of the settings', () => {
      const r = rig({ stored: { staleAfterDays: 30 } });
      r.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(r, 31 * DAY) } });
      expect(r.status().stale, '31 days against 30').toBe(true);
    });

    it('counts from the time the profile wrote the folder, and from the import time of a directory', () => {
      const profile = rig();
      profile.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(profile, 10 * DAY) }, importedAt: at(profile, 200 * DAY) });
      expect(profile.status().ageDays, 'the time the folder was written').toBe(10);
      const directory = rig();
      directory.approveRow({ source: { kind: 'directory' }, importedAt: at(directory, 5 * DAY) });
      expect(directory.status().ageDays, 'the import time').toBe(5);
    });

    it('has no age and no warning without an approved version, and none for a time in the future', () => {
      const none = rig();
      none.row({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at(none, 400 * DAY) } });
      expect([none.status().ageDays, none.status().stale], 'only a pending row').toEqual([null, false]);
      const future = rig();
      future.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: new Date(future.clock.now + 3 * DAY).toISOString() } });
      expect([future.status().ageDays, future.status().stale], 'a folder dated in the future').toEqual([0, false]);
    });

    it('shows no age for an approved version whose time cannot be read', () => {
      const r = rig();
      r.approveRow({ source: { kind: 'chrome_profile', profile: 'Default', writtenAt: 'not a time' } });
      expect(r.status(), 'no age and not stale').toMatchObject({ ageDays: null, stale: false });
    });
  });

  describe('the update offer', () => {
    const chromeOffer = (r: ReturnType<typeof rig>, version: string, profile = 'Default'): UpdateOffer => ({ extensionId: r.id, version, source: { kind: 'chrome_profile', profile } });

    it('shows the offer found at start when it is newer than the approved version', () => {
      const r = rig();
      r.approveRow({ version: '1.0' });
      r.offers.list.push(chromeOffer(r, '2.0', 'Profile 1'));
      expect(r.status().update, 'the offer').toEqual(chromeOffer(r, '2.0', 'Profile 1'));
    });

    it('drops an offer that is not newer than the approved version', () => {
      const r = rig();
      r.approveRow({ version: '2.0' });
      r.offers.list.push(chromeOffer(r, '2.0'), chromeOffer(r, '1.5'));
      expect(r.status().update, 'no newer version').toBeNull();
    });

    it('offers any version while nothing is approved, and takes the newest of several', () => {
      const r = rig();
      r.offers.list.push(chromeOffer(r, '1.0'), chromeOffer(r, '3.0', 'Profile 2'), chromeOffer(r, '2.0'));
      expect(r.status().update?.version, 'the newest').toBe('3.0');
    });

    it('keeps the first offer when two profiles hold the same version', () => {
      const r = rig();
      r.offers.list.push(chromeOffer(r, '2.0', 'Profile 4'), chromeOffer(r, '2.0', 'Profile 5'));
      expect(r.status().update?.source, 'the first profile is named').toEqual({ kind: 'chrome_profile', profile: 'Profile 4' });
      const other = rig();
      other.offers.list.push(chromeOffer(other, '2.0', 'Profile 5'), chromeOffer(other, '2.0', 'Profile 4'));
      expect(other.status().update?.source, 'in the other order too').toEqual({ kind: 'chrome_profile', profile: 'Profile 5' });
    });

    it('shows an offer under the extension it names and under no other', () => {
      const r = rig({ withOther: true });
      r.offers.list.push({ extensionId: OTHER_ID, version: '2.0', source: { kind: 'chrome_profile', profile: 'Default' } });
      const [first, other] = r.handlers.status();
      expect(first?.update, 'the first extension has no offer').toBeNull();
      expect(other?.update?.version, 'the other extension has its own').toBe('2.0');
    });

    it('does not offer the version that waits for approval', () => {
      const r = rig();
      r.row({ version: '2.0' });
      r.offers.list.push(chromeOffer(r, '2.0'));
      expect(r.status().update, 'it is imported already').toBeNull();
    });

    it('offers no version between the approved one and the one that waits for approval', () => {
      const r = rig();
      r.approveRow({ version: '1.0' });
      r.row({ version: '3.0' });
      r.offers.list.push(chromeOffer(r, '2.0'));
      expect(r.status().update, '2.0 is older than the pending 3.0').toBeNull();
    });

    it('keeps the offer of a version newer than the pending one', () => {
      const r = rig();
      r.row({ version: '2.0' });
      r.offers.list.push(chromeOffer(r, '3.0'));
      expect(r.status().update?.version, 'a newer version is still offered').toBe('3.0');
    });

    it('adds what the last scan found, and replaces it with the next scan', async () => {
      const r = rig({ developer: true });
      r.approveRow({ version: '1.0' });
      r.addChrome('2.0', 'Profile 2');
      await r.handlers.browser_extensions_scan({}, ctx);
      expect(r.status().update, 'the scan found 2.0').toEqual(chromeOffer(r, '2.0', 'Profile 2'));
      r.browsers.remove('Profile 2', '2.0', 'background.js');
      r.addChrome('3.0', 'Profile 3');
      await r.handlers.browser_extensions_scan({}, ctx);
      expect(r.status().update?.version, 'the newest of the second scan').toBe('3.0');
    });

    it('forgets an offer of an extension that a later scan does not find', async () => {
      const r = rig({ developer: true });
      r.addChrome('2.0');
      await r.handlers.browser_extensions_scan({}, ctx);
      expect(r.status().update?.version, 'found').toBe('2.0');
      vi.spyOn(r.installer, 'scan').mockResolvedValueOnce([]);
      await r.handlers.browser_extensions_scan({}, ctx);
      expect(r.status().update, 'nothing found the second time').toBeNull();
    });
  });
});

describe('createExtensionHandlers: the commands', () => {
  it('answers the state with the status of each extension', async () => {
    const r = rig();
    expect(await r.handlers.browser_extensions_state({}, ctx), 'the state').toEqual({ extensions: r.handlers.status(), monitor: { scanBrowsersAtStart: true, scanIntervalMinutes: 60 } });
  });

  it('answers the state with the scan settings that are stored', async () => {
    const r = rig({ stored: { scanBrowsersAtStart: false, scanIntervalMinutes: 0 } });
    expect(((await r.handlers.browser_extensions_state({}, ctx)) as { monitor: unknown }).monitor, 'the stored settings').toEqual({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 });
  });

  it('writes the scan settings, keeps every other setting, answers them and tells the monitor', async () => {
    const r = rig({ stored: { staleAfterDays: 30, enabled: { [ID]: { services: ['jira'] } } } });
    const result = await r.handlers.browser_extensions_set_monitor({ scanBrowsersAtStart: false, scanIntervalMinutes: 15 }, ctx);
    expect(result, 'the answer').toEqual({ monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 15 } });
    expect(r.state.stored, 'the other settings stay').toEqual({ staleAfterDays: 30, enabled: { [ID]: { services: ['jira'] } }, scanBrowsersAtStart: false, scanIntervalMinutes: 15 });
    expect(r.monitorChanged, 'the monitor follows the change').toHaveBeenCalledTimes(1);
    expect(r.events, 'no extension changed').toEqual([]);
  });

  it('writes only the field it is given and keeps the other one as stored', async () => {
    const r = rig({ stored: { scanBrowsersAtStart: true, scanIntervalMinutes: 30 } });
    expect(await r.handlers.browser_extensions_set_monitor({ scanBrowsersAtStart: false }, ctx), 'the switch alone').toEqual({ monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 30 } });
    expect(r.monitorChanged, 'the switch alone leaves the timer').not.toHaveBeenCalled();
    expect(await r.handlers.browser_extensions_set_monitor({ scanIntervalMinutes: 10 }, ctx), 'the minutes alone').toEqual({ monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 10 } });
    expect(r.monitorChanged, 'the minutes restart the timer').toHaveBeenCalledTimes(1);
    expect(r.state.stored, 'both stored').toEqual({ scanBrowsersAtStart: false, scanIntervalMinutes: 10 });
  });

  it('answers failed and does not tell the monitor when the scan settings cannot be written', async () => {
    const r = rig();
    r.failing.write = new ExtensionError('unavailable', 'the disk is full');
    const error = await failure(() => r.handlers.browser_extensions_set_monitor({ scanBrowsersAtStart: true, scanIntervalMinutes: 5 }, ctx));
    expect([error.code, error.details], 'failed').toEqual(['failed', { reason: 'unavailable' }]);
    expect(r.monitorChanged, 'not told').not.toHaveBeenCalled();
  });

  it('hands the candidates of a scan to the offers', async () => {
    const r = rig({ developer: true });
    r.addChrome('2.0');
    r.addChrome('3.0', 'Profile 2', { browser: 'ardia' });
    await r.handlers.browser_extensions_scan({}, ctx);
    expect(r.offers.list.map((offer) => [offer.source.kind, offer.source.profile, offer.version]), 'both candidates').toEqual([
      ['ardia_profile', 'Profile 2', '3.0'],
      ['chrome_profile', 'Default', '2.0'],
    ]);
    expect(r.status().update, 'the Ardia version is offered').toMatchObject({ version: '3.0', source: { kind: 'ardia_profile', profile: 'Profile 2' } });
  });

  it('takes the ticket of a scan before the scan runs, so a scan that ends late cannot pass a newer one', async () => {
    const r = rig({ developer: true });
    let finish: (candidates: ImportCandidate[]) => void = () => undefined;
    vi.spyOn(r.installer, 'scan').mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const answer = r.handlers.browser_extensions_scan({}, ctx);
    expect(r.offers.tickets, 'the ticket is taken while the scan runs').toEqual([1]);
    finish([]);
    await answer;
  });

  it('answers the scan with the candidates and changes nothing', async () => {
    const r = rig({ developer: true });
    r.addChrome('2.0');
    const result = (await r.handlers.browser_extensions_scan({}, ctx)) as { candidates: { version: string; profileFolder: string }[] };
    expect(result.candidates.map((candidate) => [candidate.profileFolder, candidate.version]), 'the candidates').toEqual([['Default', '2.0']]);
    expect(r.store.list(), 'nothing is recorded').toEqual([]);
    expect(r.events, 'nothing changed').toEqual([]);
  });

  describe('import', () => {
    it('answers the pending row and says that the extension changed', async () => {
      const r = rig({ developer: true });
      const result = await r.importVersion('2.0');
      expect(result.version, 'a pending row').toMatchObject({ version: '2.0', state: 'pending' });
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('imports from the browser the request names', async () => {
      const r = rig({ developer: true });
      const result = await r.importVersion('2.0', 'Profile 1', { browser: 'ardia' });
      expect(result.version, 'an Ardia row').toMatchObject({ state: 'pending', source: { kind: 'ardia_profile', profile: 'Profile 1' } });
    });

    it('answers a refused row as a result, since the refusal is the answer', async () => {
      const r = rig({ developer: true });
      const result = await r.importVersion('2.0', 'Default', { manifest: fixtureManifest('2.0') });
      expect(result.version, 'a refused row').toMatchObject({ state: 'refused' });
    });

    it('answers refused with the reason for an id outside the catalog, and not_found for a version Chrome does not have', async () => {
      const r = rig();
      const other = await failure(() => r.handlers.browser_extension_import({ browser: 'chrome', extensionId: 'p'.repeat(32), profileFolder: 'Default', version: '1.0' }, ctx));
      expect([other.code, other.details], 'outside the catalog').toEqual(['refused', { reason: 'not_in_catalog' }]);
      const missing = await failure(() => r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.id, profileFolder: 'Default', version: '9.9' }, ctx));
      expect(missing.code, 'no such version').toBe('not_found');
      expect(r.events, 'no event for a failure').toEqual([]);
    });

    it('answers refused with a reason for a folder that the copy refuses, and says nothing changed', async () => {
      const r = rig({ developer: true });
      r.browsers.add({ profileFolder: 'Default', version: '1.0', files: { 'manifest.json': fixtureManifest('1.0', { key: r.developer.base64 }), ...FIXTURE_FILES, 'link.js': { link: '/etc/passwd' } } });
      const error = await failure(() => r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.id, profileFolder: 'Default', version: '1.0' }, ctx));
      expect([error.code, error.details], 'a link').toEqual(['refused', { reason: 'not_regular' }]);
      expect(r.events, 'no event').toEqual([]);
    });
  });

  describe('approve, discard and rollback', () => {
    it('approves the pending version and says that the extension changed', async () => {
      const r = rig({ developer: true });
      const { version } = await r.importVersion('2.0');
      r.events.length = 0;
      const result = await r.handlers.browser_extension_approve({ extensionId: r.id, version: '2.0', treeHash: version.treeHash, acceptedPermissions: [] }, ctx);
      expect(result, 'the approved row').toMatchObject({ version: { version: '2.0', state: 'approved' } });
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('answers failed with the reason conflict when the tree hash is not the pending row\'s', async () => {
      const r = rig({ developer: true });
      await r.importVersion('2.0');
      r.events.length = 0;
      const error = await failure(() => r.handlers.browser_extension_approve({ extensionId: r.id, version: '2.0', treeHash: 'f'.repeat(64), acceptedPermissions: [] }, ctx));
      expect([error.code, error.details], 'a conflict').toEqual(['failed', { reason: 'conflict' }]);
      expect(r.events, 'nothing changed').toEqual([]);
    });

    it('answers invalid_input when an added permission is not ticked, and not_found for a version that is not pending', async () => {
      const r = rig({ developer: true });
      const first = await r.importVersion('1.0');
      await r.handlers.browser_extension_approve({ extensionId: r.id, version: '1.0', treeHash: first.version.treeHash, acceptedPermissions: [] }, ctx);
      const update = await r.importVersion('2.0', 'Default', { manifest: fixtureManifest('2.0', { key: r.developer.base64, extra: { permissions: ['storage', 'tabs'] } }) });
      const unticked = await failure(() => r.handlers.browser_extension_approve({ extensionId: r.id, version: '2.0', treeHash: update.version.treeHash, acceptedPermissions: [] }, ctx));
      expect(unticked.code, 'an unticked permission').toBe('invalid_input');
      expect(unticked.message, 'names the permission').toContain('permission:tabs');
      const missing = await failure(() => r.handlers.browser_extension_approve({ extensionId: r.id, version: '9.9', treeHash: update.version.treeHash, acceptedPermissions: [] }, ctx));
      expect(missing.code, 'no such pending version').toBe('not_found');
    });

    it('discards a pending version, answers that it was discarded and says that the extension changed', async () => {
      const r = rig({ developer: true });
      const { version } = await r.importVersion('2.0');
      r.events.length = 0;
      expect(await r.handlers.browser_extension_discard({ extensionId: r.id, version: '2.0', treeHash: version.treeHash }, ctx), 'the answer').toEqual({ discarded: true });
      expect(r.store.list(), 'the row is gone').toEqual([]);
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('answers not_found when the row to discard is not there, and failed with conflict for an approved row', async () => {
      const r = rig();
      const missing = await failure(() => r.handlers.browser_extension_discard({ extensionId: r.id, version: '2.0', treeHash: 'a'.repeat(64) }, ctx));
      expect(missing.code, 'no such row').toBe('not_found');
      const approved = r.approveRow({ version: '1.0' });
      const refused = await failure(() => r.handlers.browser_extension_discard({ extensionId: r.id, version: '1.0', treeHash: approved.treeHash }, ctx));
      expect([refused.code, refused.details], 'an approved row stays').toEqual(['failed', { reason: 'conflict' }]);
    });

    it('rolls back to the previous version and says that the extension changed', async () => {
      const r = rig();
      r.approveRow({ version: '1.0', treeSeed: 'a' });
      r.approveRow({ version: '2.0', treeSeed: 'b' });
      const result = await r.handlers.browser_extension_rollback({ extensionId: r.id }, ctx);
      expect(result, 'the previous version is approved').toMatchObject({ version: { version: '1.0', state: 'approved' } });
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('answers failed with conflict when there is no previous version', async () => {
      const r = rig();
      r.approveRow({ version: '1.0' });
      const error = await failure(() => r.handlers.browser_extension_rollback({ extensionId: r.id }, ctx));
      expect([error.code, error.details], 'nothing to roll back to').toEqual(['failed', { reason: 'conflict' }]);
    });
  });

  describe('set_services and set_hosts', () => {
    it('writes the services of the extension, keeps every other setting, answers them and says that the extension changed', async () => {
      const r = rig({ stored: { staleAfterDays: 30, scanBrowsersAtStart: false, enabled: { [ID]: { services: ['jira'], allowHosts: ['example.com'] } } } });
      const result = await r.handlers.browser_extension_set_services({ extensionId: r.id, services: ['web', 'slack'] }, ctx);
      expect(result, 'the services').toEqual({ services: ['web', 'slack'] });
      expect(r.state.stored, 'the other settings and the hosts stay').toEqual({ staleAfterDays: 30, scanBrowsersAtStart: false, enabled: { [r.id]: { services: ['web', 'slack'], allowHosts: ['example.com'] } } });
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('starts the entry of an extension that has none, with no hosts of its own', async () => {
      const r = rig();
      await r.handlers.browser_extension_set_services({ extensionId: r.id, services: ['github'] }, ctx);
      expect(r.state.stored, 'a new entry').toEqual({ enabled: { [r.id]: { services: ['github'] } } });
    });

    it('switches every service off with an empty list', async () => {
      const r = rig({ stored: { enabled: { [ID]: { services: ['web'] } } } });
      await r.handlers.browser_extension_set_services({ extensionId: r.id, services: [] }, ctx);
      expect(r.status().services, 'off everywhere').toEqual([]);
    });

    it('writes the allowed hosts, keeps the services and answers the hosts', async () => {
      const r = rig({ stored: { enabled: { [ID]: { services: ['web'] } } } });
      const result = await r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts: ['example.com', '*.example.org'] }, ctx);
      expect(result, 'the hosts').toEqual({ allowHosts: ['example.com', '*.example.org'] });
      expect(r.state.stored, 'the services stay').toEqual({ enabled: { [r.id]: { services: ['web'], allowHosts: ['example.com', '*.example.org'] } } });
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('drops the blocked hosts that the new list allows and keeps the others', async () => {
      const r = rig();
      r.store.recordBlocked(r.id, 'web', 'api.example.org', TICKED_AT);
      r.store.recordBlocked(r.id, 'slack', 'example.com', TICKED_AT);
      r.store.recordBlocked(r.id, 'web', 'evil.example', TICKED_AT);
      r.store.recordBlocked(OTHER_ID, 'web', 'example.com', TICKED_AT);
      await r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts: ['example.com', '*.example.org'] }, ctx);
      expect(r.store.blocked(r.id).map((entry) => entry.host), 'the store keeps only the host the list does not allow').toEqual(['evil.example']);
      expect(r.store.blocked(OTHER_ID).map((entry) => entry.host), 'the rows of another extension stay').toEqual(['example.com']);
    });

    it('writes nothing and says nothing changed when the clearing of the rows fails', async () => {
      const r = rig({ stored: { enabled: { [ID]: { services: ['web'] } } } });
      r.store.recordBlocked(r.id, 'web', 'example.com', TICKED_AT);
      vi.spyOn(r.store, 'clearBlocked').mockImplementation(() => {
        throw new ExtensionError('unavailable', 'The store is gone.');
      });
      await failure(() => r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts: ['example.com'] }, ctx));
      expect(r.writes, 'the settings stay as they were').toEqual([]);
      expect(r.events, 'no event').toEqual([]);
    });

    it('says nothing changed when the write of the settings fails, and the cleared rows are ones the list allows', async () => {
      const r = rig({ stored: { enabled: { [ID]: { services: ['web'] } } } });
      r.store.recordBlocked(r.id, 'web', 'example.com', TICKED_AT);
      r.failing.write = new ExtensionError('unavailable', 'The disk is full.');
      await failure(() => r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts: ['example.com'] }, ctx));
      expect(r.events, 'no event').toEqual([]);
      expect(r.state.stored, 'the stored settings stay').toEqual({ enabled: { [r.id]: { services: ['web'] } } });
    });

    it('drops no blocked host when a pattern is refused', async () => {
      const r = rig();
      r.store.recordBlocked(r.id, 'web', 'example.com', TICKED_AT);
      await failure(() => r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts: ['example.com', 'not a host'] }, ctx));
      expect(r.store.blocked(r.id).map((entry) => entry.host), 'the row stays').toEqual(['example.com']);
    });

    it('answers invalid_input that names the pattern when a host cannot be stored, and writes nothing', async () => {
      const cases: [string, string[], RegExp][] = [
        ['not a host', ['example.com', 'not a host'], /not a host/],
        ['upper case', ['Example.com'], /Example\.com/],
        ['a repeat', ['example.com', 'example.com'], /example\.com/],
        ['a scheme', ['https://example.com'], /https:\/\/example\.com/],
      ];
      for (const [what, allowHosts, pattern] of cases) {
        const r = rig();
        const error = await failure(() => r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts }, ctx));
        expect(error.code, what).toBe('invalid_input');
        expect(error.message, `${what}: names the pattern`).toMatch(pattern);
        expect(r.writes, `${what}: nothing written`).toEqual([]);
        expect(r.events, `${what}: no event`).toEqual([]);
      }
    });

    it('refuses an id outside the catalog for both, writes nothing and says nothing changed', async () => {
      const r = rig();
      const services = await failure(() => r.handlers.browser_extension_set_services({ extensionId: 'p'.repeat(32), services: ['web'] }, ctx));
      expect([services.code, services.details], 'services').toEqual(['refused', { reason: 'not_in_catalog' }]);
      const hosts = await failure(() => r.handlers.browser_extension_set_hosts({ extensionId: 'p'.repeat(32), allowHosts: ['example.com'] }, ctx));
      expect([hosts.code, hosts.details], 'hosts').toEqual(['refused', { reason: 'not_in_catalog' }]);
      expect(r.writes, 'nothing written').toEqual([]);
      expect(r.events, 'no event').toEqual([]);
    });
  });

  describe('remove', () => {
    it('clears the data before it removes the extension when asked, drops the settings of the extension and says that it changed', async () => {
      const r = rig({ stored: { staleAfterDays: 30, enabled: { [ID]: { services: ['web'] } } } });
      r.approveRow({ version: '1.0' });
      const remove = vi.spyOn(r.installer, 'remove');
      const result = await r.handlers.browser_extension_remove({ extensionId: r.id, clearData: true }, ctx);
      expect(result, 'the answer').toEqual({ removed: true });
      expect(r.clearData, 'the data of the extension was cleared').toHaveBeenCalledWith(r.id);
      expect(r.clearData.mock.invocationCallOrder[0]! < remove.mock.invocationCallOrder[0]!, 'the data goes first, while the extension is still known').toBe(true);
      expect(r.store.list(), 'the rows are gone').toEqual([]);
      expect(r.state.stored, 'the entry of the extension is gone and the rest stays').toEqual({ staleAfterDays: 30, enabled: {} });
      expect(r.events, 'the event').toEqual([{ type: 'browser.extensions_changed', extensionId: r.id }]);
    });

    it('leaves the data alone when it was not asked to clear it', async () => {
      const r = rig();
      r.approveRow({ version: '1.0' });
      await r.handlers.browser_extension_remove({ extensionId: r.id, clearData: false }, ctx);
      expect(r.clearData, 'no clearing').not.toHaveBeenCalled();
      expect(r.store.list(), 'the rows are gone').toEqual([]);
    });

    it('writes no settings when the extension had none', async () => {
      const r = rig({ stored: { staleAfterDays: 30 } });
      r.approveRow({ version: '1.0' });
      await r.handlers.browser_extension_remove({ extensionId: r.id, clearData: false }, ctx);
      expect(r.writes, 'nothing to drop').toEqual([]);
    });

    it('writes no settings when only another extension has settings', async () => {
      const r = rig({ stored: { enabled: { [OTHER_ID]: { services: ['jira'] } } } });
      r.approveRow({ version: '1.0' });
      await r.handlers.browser_extension_remove({ extensionId: r.id, clearData: false }, ctx);
      expect(r.writes, 'nothing to drop').toEqual([]);
      expect(r.state.stored, 'the settings of the other extension stay').toEqual({ enabled: { [OTHER_ID]: { services: ['jira'] } } });
    });

    it('answers not_found for an extension with no row and no setting, whether or not data is to be cleared, and clears and removes nothing', async () => {
      const r = rig();
      const remove = vi.spyOn(r.installer, 'remove');
      for (const clearData of [true, false]) {
        const error = await failure(() => r.handlers.browser_extension_remove({ extensionId: 'p'.repeat(32), clearData }, ctx));
        expect(error.code, `unknown, clearData ${clearData}`).toBe('not_found');
      }
      expect(r.clearData, 'nothing cleared').not.toHaveBeenCalled();
      expect(remove, 'the installer was not asked').not.toHaveBeenCalled();
    });

    it('removes an extension that has only a setting left, such as after a removal that stopped half way', async () => {
      const r = rig({ stored: { enabled: { [ID]: { services: ['web'] } } } });
      expect(await r.handlers.browser_extension_remove({ extensionId: r.id, clearData: false }, ctx), 'the answer').toEqual({ removed: true });
      expect(r.state.stored, 'the setting is dropped').toEqual({ enabled: {} });
    });

    it('keeps the extension when its data could not be cleared, so the user can try again', async () => {
      const r = rig();
      r.approveRow({ version: '1.0' });
      r.clearData.mockRejectedValueOnce(new Error('the session is busy'));
      await expect(r.handlers.browser_extension_remove({ extensionId: r.id, clearData: true }, ctx), 'the failure reaches the caller').rejects.toThrow('the session is busy');
      expect(r.store.list(), 'the rows stay').toHaveLength(1);
      expect(r.events, 'no event').toEqual([]);
    });
  });

  describe('reload_tabs', () => {
    it('reloads the tabs of the service and answers how many', async () => {
      const r = rig();
      expect(await r.handlers.browser_extension_reload_tabs({ service: 'jira' }, ctx), 'the count').toEqual({ reloaded: 3 });
      expect(r.reloadTabs, 'the service').toHaveBeenCalledWith('jira');
    });

    it('waits for a reload that answers later', async () => {
      const r = rig();
      r.reloadTabs.mockImplementationOnce(async () => 2);
      expect(await r.handlers.browser_extension_reload_tabs({ service: 'web' }, ctx), 'the awaited count').toEqual({ reloaded: 2 });
    });
  });

  describe('a refusal without a reason', () => {
    it('answers refused with no details', async () => {
      const r = rig({ developer: true });
      vi.spyOn(r.installer, 'importFromProfile').mockRejectedValueOnce(new ExtensionError('refused', 'no reason given'));
      const error = await failure(() => r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.id, profileFolder: 'Default', version: '1.0' }, ctx));
      expect([error.code, error.details], 'refused and nothing more').toEqual(['refused', undefined]);
    });

    it('answers failed with the reason unavailable for a store that cannot be reached', async () => {
      const r = rig({ developer: true });
      vi.spyOn(r.installer, 'importFromProfile').mockRejectedValueOnce(new ExtensionError('unavailable', 'try later'));
      const error = await failure(() => r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.id, profileFolder: 'Default', version: '1.0' }, ctx));
      expect([error.code, error.details], 'failed with a reason').toEqual(['failed', { reason: 'unavailable' }]);
    });
  });

  describe('an error that is not the store\'s', () => {
    it('reaches the caller as it is, so a bug is not shown as a refusal', async () => {
      const r = rig();
      vi.spyOn(r.installer, 'importFromProfile').mockRejectedValueOnce(new TypeError('a bug'));
      await expect(r.handlers.browser_extension_import({ browser: 'chrome', extensionId: r.id, profileFolder: 'Default', version: '1.0' }, ctx), 'the error').rejects.toThrow(TypeError);
    });
  });
});

describe('createExtensionHandlers: an error of the operating system that comes from outside the installer', () => {
  const PRIVATE = '/private/profile/browser/extensions';
  const systemError = (code: string): Error => Object.assign(new Error(`${code}: operation failed, open '${PRIVATE}/settings.json'`), { code });
  const FIXED = (code: string): string => `The extension files could not be read or written (${code}).`;
  const expectFixed = (error: CommandError, code: string, what: string): void => {
    expect(error, `${what}: failed, with the reason`).toMatchObject({ code: 'failed', details: { reason: 'unavailable' } });
    expect(error.message, `${what}: the fixed text with the name of the error`).toBe(FIXED(code));
    expect(error.message, `${what}: no path`).not.toContain(PRIVATE);
  };

  it('reaches the caller as a failed command with a fixed text and no path when the clearing of the extension\'s data fails, and removes nothing', async () => {
    const r = rig({ stored: { enabled: { [EXTENSION_CATALOG[0]!.id]: { services: ['web'] } } } });
    r.clearData.mockRejectedValueOnce(systemError('EACCES'));
    expectFixed(await failure(() => r.handlers.browser_extension_remove({ extensionId: r.id, clearData: true }, ctx)), 'EACCES', 'clearData');
    expect(r.events, 'nothing changed').toEqual([]);
    expect(r.state.stored?.enabled?.[r.id], 'the settings of the extension stay').toBeDefined();
  });

  it('does the same when the write of the settings fails, for the services, the hosts and the removal of an extension', async () => {
    const r = rig({ stored: { enabled: { [EXTENSION_CATALOG[0]!.id]: { services: ['web'] } } } });
    r.failing.write = systemError('EROFS');
    expectFixed(await failure(() => r.handlers.browser_extension_set_services({ extensionId: r.id, services: ['jira'] }, ctx)), 'EROFS', 'set_services');
    expectFixed(await failure(() => r.handlers.browser_extension_set_hosts({ extensionId: r.id, allowHosts: ['example.com'] }, ctx)), 'EROFS', 'set_hosts');
    expectFixed(await failure(() => r.handlers.browser_extension_remove({ extensionId: r.id, clearData: false }, ctx)), 'EROFS', 'remove');
    expect(r.events, 'nothing changed').toEqual([]);
  });

  it('does the same when the read of the settings fails', async () => {
    const r = rig();
    r.failing.read = systemError('EIO');
    expectFixed(await failure(() => r.handlers.browser_extension_set_services({ extensionId: r.id, services: ['web'] }, ctx)), 'EIO', 'set_services');
  });

  it('does the same when the reload of the tabs fails, whether it fails at once or later', async () => {
    const r = rig();
    r.reloadTabs.mockRejectedValueOnce(systemError('ENOSPC'));
    expectFixed(await failure(() => r.handlers.browser_extension_reload_tabs({ service: 'web' }, ctx)), 'ENOSPC', 'a later failure');
    r.reloadTabs.mockImplementationOnce(() => {
      throw systemError('EMFILE');
    });
    expectFixed(await failure(() => r.handlers.browser_extension_reload_tabs({ service: 'web' }, ctx)), 'EMFILE', 'an immediate failure');
  });

  it('passes the failure of a dependency that is not an error of the operating system as it is', async () => {
    const r = rig();
    const plain = new Error('the session is busy');
    r.reloadTabs.mockRejectedValueOnce(plain);
    await expect(r.handlers.browser_extension_reload_tabs({ service: 'web' }, ctx), 'a plain error').rejects.toBe(plain);
  });
});
