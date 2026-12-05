import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG } from '../../../core/browser/extensions/catalog';
import { InMemoryExtensionStore } from '../../../core/browser/extensions/InMemoryExtensionStore';
import { summarize } from '../../../core/browser/extensions/manifestRules';
import { resolveExtensionSettings } from '../../../core/browser/extensions/settings';
import type { ExtensionSource, NewExtensionVersion } from '../../../core/browser/extensions/types';
import { enabledEntries, resolveRunSettings, RunCatalog } from './extensionState';

const BITWARDEN = EXTENSION_CATALOG[0]!;
const TEST_ID = 'c'.repeat(32);

function row(extensionId: string, version: string, source: ExtensionSource = { kind: 'chrome_profile', profile: 'Default', writtenAt: '2026-11-01T00:00:00.000Z' }): NewExtensionVersion {
  const treeHash = `${version.replace(/\D/g, '')}`.padEnd(64, '0');
  return {
    extensionId,
    version,
    name: 'Copy',
    dir: `browser-extensions/${extensionId}/${version}-${treeHash.slice(0, 12)}`,
    source,
    treeHash,
    manifestSha256: '0'.repeat(64),
    permissions: { ...summarize({ manifest_version: 3, version, permissions: ['cookies', 'storage'], host_permissions: ['https://*/*'], web_accessible_resources: [{ resources: ['a.html'], matches: ['<all_urls>'], use_dynamic_url: true }] }) },
    verification: 'none',
    bytes: 10,
    importedAt: '2026-11-02T00:00:00.000Z',
    state: 'pending',
  };
}

function approvedStore(...ids: string[]): InMemoryExtensionStore {
  const store = new InMemoryExtensionStore();
  for (const id of ids) {
    const inserted = store.insert(row(id, '1.0'));
    store.approve(id, '1.0', inserted.treeHash, '2026-11-03T00:00:00.000Z');
  }
  return store;
}

describe('the run catalog', () => {
  it('starts with the catalog and takes a test entry once', () => {
    const catalog = new RunCatalog();
    expect(catalog.entries.map((entry) => entry.id), 'the catalog').toEqual([BITWARDEN.id]);
    const live = catalog.entries;
    catalog.add({ id: TEST_ID, name: 'Test', defaultAllowHosts: [], pageHosts: [] });
    catalog.add({ id: TEST_ID, name: 'Other', defaultAllowHosts: ['x.test'], pageHosts: [] });
    expect(live.map((entry) => entry.name), 'the same list grows, so a reader of it sees the entry').toEqual([BITWARDEN.name, 'Test']);
    expect(catalog.get(TEST_ID)?.name, 'the first entry stays').toBe('Test');
    expect(catalog.get('d'.repeat(32)), 'an id outside it').toBeUndefined();
  });
});

describe('the settings of a run', () => {
  it('keeps the catalog entries as resolveExtensionSettings has them and adds the run entries by the same rules', () => {
    const catalog = new RunCatalog();
    catalog.add({ id: TEST_ID, name: 'Test', defaultAllowHosts: ['vault.test'], pageHosts: [] });
    const input = {
      enabled: {
        [BITWARDEN.id]: { services: ['web' as const] },
        [TEST_ID]: { services: ['web' as const, 'web' as const, 'jira' as const] },
        ['d'.repeat(32)]: { services: ['web' as const] },
      },
      staleAfterDays: 30,
    };
    const resolved = resolveRunSettings(input, catalog);
    expect(resolved.enabled[BITWARDEN.id], 'the catalog entry').toEqual(resolveExtensionSettings(input).enabled[BITWARDEN.id]);
    expect(resolved.enabled[TEST_ID], 'the run entry, its services once and its default hosts').toEqual({ services: ['web', 'jira'], allowHosts: ['vault.test'] });
    expect(resolved.enabled['d'.repeat(32)], 'an id in neither').toBeUndefined();
    expect(resolved.staleAfterDays, 'the other keys').toBe(30);
  });

  it('keeps only valid, canonical host patterns of a run entry, each once', () => {
    const catalog = new RunCatalog();
    catalog.add({ id: TEST_ID, name: 'Test', defaultAllowHosts: [], pageHosts: [] });
    const resolved = resolveRunSettings({ enabled: { [TEST_ID]: { allowHosts: ['a.test', 'C.test', '*.com', 'a.test', '*.b.test'] } } }, catalog);
    expect(resolved.enabled[TEST_ID]?.allowHosts, 'the usable patterns').toEqual(['a.test', '*.b.test']);
    expect(resolved.enabled[TEST_ID]?.services, 'no service by default').toEqual([]);
  });
});

describe('the extensions a session loads', () => {
  it('lists approved copies enabled for the service with the folder under the data directory', () => {
    const catalog = new RunCatalog();
    catalog.add({ id: TEST_ID, name: 'Test', defaultAllowHosts: [], pageHosts: ['pages.test'] });
    const store = approvedStore(BITWARDEN.id, TEST_ID);
    const settings = resolveRunSettings({ enabled: { [BITWARDEN.id]: { services: ['web'] }, [TEST_ID]: { services: ['jira'], allowHosts: ['api.test'] } } }, catalog);
    const web = enabledEntries('web', { settings, catalog, store, dataDir: '/data' });
    expect(web.map((entry) => entry.id), 'web loads Bitwarden only').toEqual([BITWARDEN.id]);
    expect(web[0]!.dir, 'the absolute folder').toBe(`/data/${store.approved(BITWARDEN.id)!.dir}`);
    expect(web[0]!.allowHosts, 'the default hosts').toEqual(BITWARDEN.defaultAllowHosts);
    expect(web[0]!.pageHosts, 'the catalog page hosts').toEqual(BITWARDEN.pageHosts);
    expect(web[0]!.webAccessible, 'from the approved manifest').toEqual([{ resources: ['a.html'], matches: ['<all_urls>'], useDynamicUrl: true }]);
    expect([web[0]!.permissions, web[0]!.hostPermissions], 'the approved manifest\'s permissions and host permissions').toEqual([['cookies', 'storage'], ['https://*/*']]);
    const jira = enabledEntries('jira', { settings, catalog, store, dataDir: '/data' });
    expect(jira.map((entry) => [entry.id, entry.allowHosts, entry.pageHosts]), 'jira loads the test entry').toEqual([[TEST_ID, ['api.test'], ['pages.test']]]);
  });

  it('loads nothing for an approved row whose fields could name a folder outside the store, whatever its dir says', () => {
    const catalog = new RunCatalog();
    const settings = resolveRunSettings({ enabled: { [BITWARDEN.id]: { services: ['web'] } } }, catalog);
    const good = approvedStore(BITWARDEN.id).approved(BITWARDEN.id)!;
    const planted = (change: Partial<typeof good>) => ({ approved: () => ({ ...good, ...change }) });
    for (const [what, change] of [
      ['a version with a path', { version: '1.0/../../../etc' }],
      ['a tree hash that is not hex', { treeHash: '../'.repeat(22).slice(0, 64) }],
    ] as const) {
      expect(enabledEntries('web', { settings, catalog, store: planted(change), dataDir: '/data' }), what).toEqual([]);
    }
    const moved = enabledEntries('web', { settings, catalog, store: planted({ dir: '../../elsewhere' }), dataDir: '/data' });
    expect(moved.map((entry) => entry.dir), 'a dir that names another place is not read').toEqual([`/data/browser-extensions/${BITWARDEN.id}/1.0-${good.treeHash.slice(0, 12)}`]);
  });

  it('leaves out an extension without an approved copy, one that is no longer in the catalog and one switched off', () => {
    const catalog = new RunCatalog();
    const store = new InMemoryExtensionStore();
    store.insert(row(BITWARDEN.id, '1.0'));
    const settings = resolveRunSettings({ enabled: { [BITWARDEN.id]: { services: ['web'] } } }, catalog);
    expect(enabledEntries('web', { settings, catalog, store, dataDir: '/data' }), 'only a pending row').toEqual([]);
    const approved = approvedStore(TEST_ID);
    const unknown = { ...settings, enabled: { [TEST_ID]: { services: ['web' as const], allowHosts: [] } } };
    expect(enabledEntries('web', { settings: unknown, catalog, store: approved, dataDir: '/data' }), 'an id the catalog lacks').toEqual([]);
    const off = resolveRunSettings({ enabled: { [BITWARDEN.id]: { services: [] } } }, catalog);
    expect(enabledEntries('web', { settings: off, catalog, store: approvedStore(BITWARDEN.id), dataDir: '/data' }), 'switched off').toEqual([]);
  });
});
