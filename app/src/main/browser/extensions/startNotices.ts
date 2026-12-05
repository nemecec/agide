import { cutAtCharacter } from '../../../core/browser/extensions/manifestRules';
import { BROWSER_NAMES, browserOfSource } from '../../../core/browser/extensions/profileBrowsers';
import { isDamaged, type ExtensionId, type ExtensionVersion, type StartChecks, type UpdateOffer } from '../../../core/browser/extensions/types';
import type { NewItem } from '../../../core/inbox/types';
import type { RunCatalog } from './extensionState';

/** The origin of the extension items in the inbox. */
export const EXTENSION_ORIGIN = 'browser:extension';

const MESSAGE_LIMIT = 140;

const line = (text: string): string => (text.length <= MESSAGE_LIMIT ? text : `${cutAtCharacter(text, MESSAGE_LIMIT - 1)}…`);

/** The alert of checks that failed: the host loads no extension until a check succeeds. */
export const CHECKS_FAILED_NOTICE: NewItem = {
  folderId: null,
  source: 'app',
  origin: EXTENSION_ORIGIN,
  textAuthor: 'app',
  kind: 'alert',
  urgency: 'high',
  message: 'Agide could not check the saved extensions and loaded none. Change an extension setting or restart Agide to try again.',
  dedupeKey: 'browser-extension-checks-failed',
};

/** The start of the dedupe key of every update item. */
export const UPDATE_KEY_PREFIX = 'browser-extension-update:';

/** The dedupe key of the update offer of a version of an extension. */
export const updateKey = (offer: UpdateOffer): string => `${UPDATE_KEY_PREFIX}${offer.extensionId}:${offer.version}`;

const UPDATE_KEY = /^browser-extension-update:([a-p]{32}):[^:]+$/;

/** The extension id of an update item's dedupe key, or `undefined` for a key that `updateKey` did not make. */
export function extensionIdOfUpdateKey(key: string): ExtensionId | undefined {
  return UPDATE_KEY.exec(key)?.[1];
}

/**
 * The inbox item of a newer version found in a Chrome or Ardia profile. The inbox has no `update` kind, so an offer is a `status`
 * item; its dedupe key is per id and version. The profile is named as the browser shows it, or by its folder when it has no name.
 */
export function offerNotice(offer: UpdateOffer, catalog: RunCatalog): NewItem {
  const name = catalog.get(offer.extensionId)?.name ?? `The extension ${offer.extensionId}`;
  const browser = BROWSER_NAMES[browserOfSource(offer.source.kind)];
  return {
    folderId: null,
    source: 'app',
    origin: EXTENSION_ORIGIN,
    textAuthor: 'app',
    kind: 'status',
    urgency: 'normal',
    message: line(`${name} ${offer.version} is in your ${browser} profile ${offer.source.profileName ?? offer.source.profile}. Import it?`),
    payload: { extensionId: offer.extensionId, version: offer.version, action: 'open_settings' },
    dedupeKey: updateKey(offer),
  };
}

/** The alerts of the checks at start: one per approved copy that changed on disk, and one per record that cannot be read. */
export function noticesOf(checks: Pick<StartChecks, 'changed'>, catalog: RunCatalog): NewItem[] {
  const base = { folderId: null, source: 'app', origin: EXTENSION_ORIGIN, textAuthor: 'app' } as const;
  const alerts = checks.changed.filter((row) => !isDamaged(row)).map(
    (row): NewItem => ({
      ...base,
      kind: 'alert',
      urgency: 'high',
      message: line(`${catalog.get(row.extensionId)?.name ?? row.name} was changed on disk and was not loaded`),
      payload: { extensionId: row.extensionId, version: row.version, treeHash: row.treeHash, action: 'import_again' },
      dedupeKey: `browser-extension-changed:${row.extensionId}:${row.treeHash}`,
    }),
  );
  return [...alerts, ...damagedRecordAlerts(checks.changed, catalog)];
}

/**
 * The alert of each row whose stored record cannot be read. When the table holds the row as the approved copy, the extension is not
 * loaded and the way out is to remove it in the settings and import it again. A row of any other state is an old record next to a
 * copy that loads, and the way out is to discard it. The dedupe key is per id and tree hash, so a row that stays damaged is one item.
 */
function damagedRecordAlerts(rows: readonly ExtensionVersion[], catalog: RunCatalog): NewItem[] {
  return rows.filter(isDamaged).map((row): NewItem => {
    const name = catalog.get(row.extensionId)?.name ?? row.name;
    return {
      folderId: null,
      source: 'app',
      origin: EXTENSION_ORIGIN,
      textAuthor: 'app',
      kind: 'alert',
      urgency: 'high',
      message: line(row.damagedFrom === 'approved' ? `${name} has a damaged record and was not loaded. Remove it and import it again.` : `An old record of ${name} is damaged. Discard it.`),
      payload: { extensionId: row.extensionId, version: row.version, treeHash: row.treeHash, action: 'open_settings' },
      dedupeKey: `browser-extension-damaged:${row.extensionId}:${row.treeHash}`,
    };
  });
}
