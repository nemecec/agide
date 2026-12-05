import { EXTENSION_CATALOG } from '../../../core/browser/extensions/catalog';
import { versionFolder } from '../../../core/browser/extensions/install/storeLayout';
import { resolveExtensionSettings, type BrowserExtensionSettingsInput, type ResolvedExtensionSettings } from '../../../core/browser/extensions/settings';
import type { CatalogEntry, ExtensionId, ExtensionStore } from '../../../core/browser/extensions/types';
import type { ServiceId } from '../../../core/browser/types';
import type { EnabledExtensionEntry } from './ExtensionHost';

/**
 * The catalog of this run: `EXTENSION_CATALOG`, and in a hidden run the extensions the test seam imported. `entries` is one list
 * that grows, so the installer and the handlers that hold it see an entry the seam adds.
 */
export class RunCatalog {
  readonly entries: CatalogEntry[];

  constructor(base: readonly CatalogEntry[] = EXTENSION_CATALOG) {
    this.entries = [...base];
  }

  get(id: ExtensionId): CatalogEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  add(entry: CatalogEntry): void {
    if (this.get(entry.id) === undefined) this.entries.push(entry);
  }
}

/** The stored settings resolved over the run's catalog, which holds the program's catalog and, in a hidden run, the seam's imports. */
export function resolveRunSettings(input: BrowserExtensionSettingsInput | undefined, catalog: RunCatalog): ResolvedExtensionSettings {
  return resolveExtensionSettings(input, (id) => catalog.get(id));
}

export interface EnabledDeps {
  readonly settings: ResolvedExtensionSettings;
  readonly catalog: RunCatalog;
  readonly store: Pick<ExtensionStore, 'approved'>;
  /** The profile's data directory, which the rows' folders are relative to. */
  readonly dataDir: string;
}

/** The approved copies that the settings enable for the service, each from the folder that `versionFolder` gives its row. */
export function enabledEntries(service: ServiceId, deps: EnabledDeps): EnabledExtensionEntry[] {
  const entries: EnabledExtensionEntry[] = [];
  for (const [id, setting] of Object.entries(deps.settings.enabled)) {
    if (!setting.services.includes(service)) continue;
    const known = deps.catalog.get(id);
    const approved = deps.store.approved(id);
    if (known === undefined || approved === undefined) continue;
    // The folder comes from the row's id, version and tree hash, never from its `dir`, so a damaged row loads nothing.
    const dir = versionFolder(deps.dataDir, approved);
    if (dir === undefined) continue;
    entries.push({
      id,
      dir,
      webAccessible: approved.permissions.webAccessible,
      allowHosts: setting.allowHosts,
      pageHosts: known.pageHosts,
      permissions: approved.permissions.permissions,
      hostPermissions: approved.permissions.hostPermissions,
    });
  }
  return entries;
}
