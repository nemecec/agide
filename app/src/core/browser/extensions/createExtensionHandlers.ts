import { CommandError } from '../../commands/types';
import type { ServiceId } from '../types';
import { EXTENSION_CATALOG } from './catalog';
import { NOT_BUILT_EXTENSION_HANDLERS, type ExtensionCommandHandlers } from './commands';
import { firstRefusedPattern, hostAllowed } from './hostRules';
import { compareVersions } from './manifestRules';
import { resolveExtensionSettings, type BrowserExtensionSettingsInput } from './settings';
import {
  ExtensionError,
  type BlockedHost,
  type BrowserExtensionEvent,
  type CatalogEntry,
  type ExtensionId,
  type ExtensionInstaller,
  type ExtensionStatus,
  type ExtensionStore,
  type ExtensionVersion,
  type UpdateOffer,
} from './types';
import { withoutPath } from './withoutPath';

/** The profile's `browserExtensions` settings: read as stored and written whole. */
export interface ExtensionSettingsPort {
  stored(): BrowserExtensionSettingsInput | undefined;
  write(next: BrowserExtensionSettingsInput): void;
}

export interface ExtensionHandlerDeps {
  readonly store: ExtensionStore;
  readonly installer: ExtensionInstaller;
  readonly settings: ExtensionSettingsPort;
  readonly now: () => Date;
  /** The extensions the handlers know; the settings resolve over it. A list that grows is read as it is at each call. */
  readonly catalog?: readonly CatalogEntry[];
  /** The offers that the checks at start found; the status adds what the scan command finds later. */
  readonly startOffers?: () => readonly UpdateOffer[];
  readonly emit: (event: BrowserExtensionEvent) => void;
  /** Reloads the open tabs of a service and answers how many. */
  readonly reloadTabs: (service: ServiceId) => number | Promise<number>;
  /** Clears what the extension stored in every service's session; it must work whether or not the extension is loaded. */
  readonly clearData: (extensionId: ExtensionId) => Promise<void>;
}

export type ExtensionHandlers = ExtensionCommandHandlers & {
  /** One entry per catalog extension: the rows, the settings, the age, the update offer and the blocked requests. */
  status(): ExtensionStatus[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A failure of the store or the installer reaches the caller as a command error; anything else is a bug and passes as it is. An
 * error of the operating system, which holds a path in its message, is made an `unavailable` error first, wherever it came from:
 * the installer, the clearing of the extension's data, the write of the settings or the reload of the tabs.
 */
function asCommandError(error: unknown): unknown {
  if (!(error instanceof ExtensionError)) return error;
  switch (error.code) {
    case 'not_found':
    case 'invalid_input':
      return new CommandError(error.code, error.message);
    case 'refused':
      return new CommandError('refused', error.message, error.reason === undefined ? undefined : { reason: error.reason });
    case 'conflict':
    case 'unavailable':
      return new CommandError('failed', error.message, { reason: error.code });
  }
}

async function guarded<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw asCommandError(withoutPath(error));
  }
}

/** When Chrome wrote the folder or the package was downloaded; a directory that a test imported has only its import time. */
function writtenAtMs(row: ExtensionVersion): number | undefined {
  const time = Date.parse(row.source.kind === 'directory' ? row.importedAt : row.source.writtenAt);
  return Number.isNaN(time) ? undefined : time;
}

/**
 * Whether a row says that the approved copy is not loaded: a row marked `changed`, or a row that the table holds as the approved
 * copy and whose record cannot be read. A damaged row of another state leaves the approved copy as it is.
 */
const isNotLoaded = (row: ExtensionVersion): boolean => row.state === 'changed' || row.damagedFrom === 'approved';

/** The newest offer that is newer than the approved version and is not the version that waits for approval; the Chrome profile wins a tie. */
function bestOffer(offers: readonly UpdateOffer[], approved: ExtensionVersion | null, pending: ExtensionVersion | null): UpdateOffer | null {
  let best: UpdateOffer | null = null;
  for (const offer of offers) {
    if (approved !== null && compareVersions(offer.version, approved.version) <= 0) continue;
    if (pending !== null && offer.version === pending.version) continue;
    if (best === null) {
      best = offer;
      continue;
    }
    const order = compareVersions(offer.version, best.version);
    if (order > 0 || (order === 0 && offer.source.kind === 'chrome_profile' && best.source.kind !== 'chrome_profile')) best = offer;
  }
  return best;
}

/**
 * The handlers of the extension commands. The user's commands go to the installer and the store; each change says
 * `browser.extensions_changed`, which the host and the settings section follow. The commands that need the Chrome Web Store answer
 * `not_built`. Settings are the user's intent: the services and hosts an extension runs with are written to the profile's
 * `browserExtensions` and everything else in them stays as it was.
 */
export function createExtensionHandlers(deps: ExtensionHandlerDeps): ExtensionHandlers {
  const { store, installer } = deps;
  const catalog = deps.catalog ?? EXTENSION_CATALOG;
  const lookup = (id: ExtensionId): CatalogEntry | undefined => catalog.find((entry) => entry.id === id);
  const scanOffers = new Map<ExtensionId, UpdateOffer>();

  const changed = (extensionId: ExtensionId): void => deps.emit({ type: 'browser.extensions_changed', extensionId });

  const requireCatalog = (extensionId: ExtensionId): void => {
    if (!catalog.some((entry) => entry.id === extensionId)) throw new ExtensionError('refused', 'This extension is not in the catalog.', 'not_in_catalog');
  };

  const changeEntry = (extensionId: ExtensionId, change: { readonly services?: ServiceId[]; readonly allowHosts?: string[] }): void => {
    const stored = deps.settings.stored();
    const enabled = { ...stored?.enabled };
    enabled[extensionId] = { ...enabled[extensionId], ...change };
    deps.settings.write({ ...stored, enabled });
  };

  const dropEntry = (extensionId: ExtensionId): void => {
    const stored = deps.settings.stored();
    if (stored?.enabled?.[extensionId] === undefined) return;
    const { [extensionId]: _gone, ...rest } = stored.enabled;
    deps.settings.write({ ...stored, enabled: rest });
  };

  const status = (): ExtensionStatus[] => {
    const settings = resolveExtensionSettings(deps.settings.stored(), lookup);
    const nowMs = deps.now().getTime();
    const startOffers = deps.startOffers?.() ?? [];
    return catalog.map((entry) => {
      const approved = store.approved(entry.id) ?? null;
      const pending = store.pending(entry.id) ?? null;
      const enabled = settings.enabled[entry.id];
      const written = approved === null ? undefined : writtenAtMs(approved);
      const age = written === undefined ? undefined : nowMs - written;
      const scanned = scanOffers.get(entry.id);
      const allowHosts = enabled?.allowHosts ?? entry.defaultAllowHosts;
      // A row whose host the list allows now is not blocked, whatever the order of the change and of a request under the old list.
      const blocked: BlockedHost[] = store.blocked(entry.id).filter((row) => !hostAllowed(row.host, allowHosts));
      return {
        extensionId: entry.id,
        name: approved?.name ?? pending?.name ?? entry.name,
        approved,
        pending,
        previous: store.previous(entry.id) ?? null,
        changedOnDisk: store.list(entry.id).some(isNotLoaded),
        services: enabled?.services ?? [],
        allowHosts,
        ageDays: age === undefined ? null : Math.max(0, Math.floor(age / DAY_MS)),
        stale: age !== undefined && age > settings.staleAfterDays * DAY_MS,
        update: bestOffer([...(scanned === undefined ? [] : [scanned]), ...startOffers.filter((offer) => offer.extensionId === entry.id)], approved, pending),
        blocked,
      };
    });
  };

  const handlers: ExtensionCommandHandlers = {
    ...NOT_BUILT_EXTENSION_HANDLERS,
    browser_extensions_state: () => ({ extensions: status() }),
    browser_extensions_scan: () =>
      guarded(async () => {
        const candidates = await installer.scan();
        scanOffers.clear();
        for (const entry of catalog) {
          const newest = candidates.find((candidate) => candidate.extensionId === entry.id);
          if (newest !== undefined) scanOffers.set(entry.id, { extensionId: entry.id, version: newest.version, source: { kind: 'chrome_profile', profile: newest.profileFolder } });
        }
        return { candidates };
      }),
    browser_extension_import: (input) =>
      guarded(async () => {
        const version = await installer.importFromChrome(input);
        changed(input.extensionId);
        return { version };
      }),
    browser_extension_approve: (input) =>
      guarded(async () => {
        const version = await installer.approve(input);
        changed(input.extensionId);
        return { version };
      }),
    browser_extension_discard: (input) =>
      guarded(async () => {
        await installer.discard(input);
        changed(input.extensionId);
        return { discarded: true };
      }),
    browser_extension_rollback: (input) =>
      guarded(async () => {
        const version = await installer.rollback(input.extensionId);
        changed(input.extensionId);
        return { version };
      }),
    browser_extension_set_services: (input) =>
      guarded(() => {
        requireCatalog(input.extensionId);
        changeEntry(input.extensionId, { services: [...input.services] });
        changed(input.extensionId);
        return { services: input.services };
      }),
    browser_extension_set_hosts: (input) =>
      guarded(() => {
        requireCatalog(input.extensionId);
        const refused = firstRefusedPattern(input.allowHosts);
        if (refused !== undefined) throw new ExtensionError('invalid_input', `The server pattern "${refused.pattern}" cannot be used: ${refused.reason}.`);
        // The rows the new list allows go first, so a failure leaves the settings as they were.
        for (const row of store.blocked(input.extensionId)) if (hostAllowed(row.host, input.allowHosts)) store.clearBlocked(row.extensionId, row.service, row.host);
        changeEntry(input.extensionId, { allowHosts: [...input.allowHosts] });
        changed(input.extensionId);
        return { allowHosts: input.allowHosts };
      }),
    browser_extension_remove: (input) =>
      guarded(async () => {
        const known = store.list(input.extensionId).length > 0 || deps.settings.stored()?.enabled?.[input.extensionId] !== undefined;
        if (!known) throw new ExtensionError('not_found', 'This extension is not imported.');
        if (input.clearData) await deps.clearData(input.extensionId);
        await installer.remove(input.extensionId);
        dropEntry(input.extensionId);
        changed(input.extensionId);
        return { removed: true };
      }),
    browser_extension_reload_tabs: (input) => guarded(async () => ({ reloaded: await deps.reloadTabs(input.service) })),
  };
  return { ...handlers, status };
}
