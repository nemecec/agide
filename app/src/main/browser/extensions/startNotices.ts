import { cutAtCharacter } from '../../../core/browser/extensions/manifestRules';
import { isDamaged, type ExtensionVersion, type StartChecks } from '../../../core/browser/extensions/types';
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

/**
 * The inbox items of the checks at start: an `alert` per approved copy that changed on disk, and an offer per newer version found
 * in a Chrome profile or the Web Store. The inbox has no `update` kind, so an offer is a `status` item; its dedupe key per id and
 * version gives one item for a version that both sources found.
 */
export function noticesOf(checks: StartChecks, catalog: RunCatalog): NewItem[] {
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
  const offers = checks.offers.map((offer): NewItem => {
    const name = catalog.get(offer.extensionId)?.name ?? `The extension ${offer.extensionId}`;
    const where = offer.source.kind === 'chrome_profile' ? `is in your Chrome profile ${offer.source.profile}. Import it?` : 'is in the Chrome Web Store. Download it?';
    return {
      ...base,
      kind: 'status',
      urgency: 'normal',
      message: line(`${name} ${offer.version} ${where}`),
      payload: { extensionId: offer.extensionId, version: offer.version, action: 'open_settings' },
      dedupeKey: `browser-extension-update:${offer.extensionId}:${offer.version}`,
    };
  });
  return [...alerts, ...damagedRecordAlerts(checks.changed, catalog), ...offers];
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
