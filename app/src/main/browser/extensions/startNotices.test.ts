import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG } from '../../../core/browser/extensions/catalog';
import { DAMAGED_RECORD, type ExtensionVersion } from '../../../core/browser/extensions/types';
import type { NewItem } from '../../../core/inbox/types';
import { RunCatalog } from './extensionState';
import { EXTENSION_ORIGIN, noticesOf } from './startNotices';

const ID = EXTENSION_CATALOG[0]!.id;
const NAME = EXTENSION_CATALOG[0]!.name;

const changed = { extensionId: ID, version: '2026.10.2', treeHash: 'f'.repeat(64), name: 'Bitwarden' } as ExtensionVersion;

describe('the inbox items of the checks at start', () => {
  it('posts an alert per copy changed on disk, keyed by id and tree hash', () => {
    const [item, ...rest] = noticesOf({ changed: [changed], offers: [] }, new RunCatalog());
    expect(rest, 'one item').toEqual([]);
    expect(item, 'the alert').toEqual<NewItem>({
      folderId: null,
      kind: 'alert',
      urgency: 'high',
      source: 'app',
      origin: EXTENSION_ORIGIN,
      message: `${NAME} was changed on disk and was not loaded`,
      textAuthor: 'app',
      payload: { extensionId: ID, version: '2026.10.2', treeHash: 'f'.repeat(64), action: 'import_again' },
      dedupeKey: `browser-extension-changed:${ID}:${'f'.repeat(64)}`,
    });
  });

  it('offers each newer version once, from Chrome or from the Web Store, keyed by id and version', () => {
    const items = noticesOf(
      {
        changed: [],
        offers: [
          { extensionId: ID, version: '2026.11.0', source: { kind: 'chrome_profile', profile: 'Profile 1' } },
          { extensionId: ID, version: '2026.12.0', source: { kind: 'web_store' } },
        ],
      },
      new RunCatalog(),
    );
    expect(
      items.map((item) => [item.kind, item.urgency, item.message, item.dedupeKey]),
      'two offers',
    ).toEqual([
      ['status', 'normal', `${NAME} 2026.11.0 is in your Chrome profile Profile 1. Import it?`, `browser-extension-update:${ID}:2026.11.0`],
      ['status', 'normal', `${NAME} 2026.12.0 is in the Chrome Web Store. Download it?`, `browser-extension-update:${ID}:2026.12.0`],
    ]);
    expect(items[0]!.payload, 'what the settings open').toEqual({ extensionId: ID, version: '2026.11.0', action: 'open_settings' });
  });

  it('names an extension outside the catalog by its record and cuts a long message to the inbox limit', () => {
    const long = { ...changed, extensionId: 'c'.repeat(32), name: 'N'.repeat(200) };
    const [item] = noticesOf({ changed: [long], offers: [{ extensionId: 'd'.repeat(32), version: '1.0', source: { kind: 'web_store' } }] }, new RunCatalog());
    expect(item!.message.length, 'at most 140 characters').toBeLessThanOrEqual(140);
    expect(item!.message.endsWith('…'), 'cut').toBe(true);
    const [, offer] = noticesOf({ changed: [long], offers: [{ extensionId: 'd'.repeat(32), version: '1.0', source: { kind: 'web_store' } }] }, new RunCatalog());
    expect(offer!.message, 'an id without a name').toBe(`The extension ${'d'.repeat(32)} 1.0 is in the Chrome Web Store. Download it?`);
  });
});

describe('the inbox items of a row whose stored record is damaged', () => {
  const damaged = { extensionId: ID, version: '2026.10.2', treeHash: 'e'.repeat(64), name: 'Bitwarden', state: 'refused', refusal: DAMAGED_RECORD, damagedFrom: 'approved' } as ExtensionVersion;

  it('posts an alert that says the extension was not loaded and what to do when the table holds the row as the approved copy, keyed by id and tree hash, with no claim that files changed', () => {
    const [item, ...rest] = noticesOf({ changed: [damaged], offers: [] }, new RunCatalog());
    expect(rest, 'one item').toEqual([]);
    expect(item, 'the alert').toEqual<NewItem>({
      folderId: null,
      kind: 'alert',
      urgency: 'high',
      source: 'app',
      origin: EXTENSION_ORIGIN,
      message: `${NAME} has a damaged record and was not loaded. Remove it and import it again.`,
      textAuthor: 'app',
      payload: { extensionId: ID, version: '2026.10.2', treeHash: 'e'.repeat(64), action: 'open_settings' },
      dedupeKey: `browser-extension-damaged:${ID}:${'e'.repeat(64)}`,
    });
    expect(item!.message, 'not the text of a copy that changed on disk').not.toContain('changed on disk');
  });

  it.each(['pending', 'previous', 'refused', 'changed'] as const)('says that an old record is damaged, and to discard it, when the table holds the row as %s', (heldAs) => {
    const [item, ...rest] = noticesOf({ changed: [{ ...damaged, damagedFrom: heldAs }], offers: [] }, new RunCatalog());
    expect(rest, 'one item').toEqual([]);
    expect(item!.message, 'the text for an old record').toBe(`An old record of ${NAME} is damaged. Discard it.`);
    expect([item!.kind, item!.urgency, item!.payload, item!.dedupeKey], 'the rest of the alert is the same').toEqual([
      'alert',
      'high',
      { extensionId: ID, version: '2026.10.2', treeHash: 'e'.repeat(64), action: 'open_settings' },
      `browser-extension-damaged:${ID}:${'e'.repeat(64)}`,
    ]);
  });

  it('words a row without a stored state as an old record, since it does not say that it held the approved copy', () => {
    const { damagedFrom: _held, ...unknown } = damaged;
    expect(noticesOf({ changed: [unknown], offers: [] }, new RunCatalog())[0]!.message, 'the text for an old record').toBe(`An old record of ${NAME} is damaged. Discard it.`);
  });

  it('keeps the alert of a copy changed on disk beside it, and puts the alerts before the offers', () => {
    const items = noticesOf({ changed: [changed, damaged], offers: [{ extensionId: ID, version: '2026.12.0', source: { kind: 'web_store' } }] }, new RunCatalog());
    expect(items.map((item) => item.dedupeKey), 'the changed copy, the damaged row, the offer').toEqual([
      `browser-extension-changed:${ID}:${'f'.repeat(64)}`,
      `browser-extension-damaged:${ID}:${'e'.repeat(64)}`,
      `browser-extension-update:${ID}:2026.12.0`,
    ]);
  });

  it('names an extension outside the catalog by its record and cuts a long message to the inbox limit', () => {
    const [item] = noticesOf({ changed: [{ ...damaged, extensionId: 'c'.repeat(32), name: 'Short name' }], offers: [] }, new RunCatalog());
    expect(item!.message, 'the name of the record').toBe('Short name has a damaged record and was not loaded. Remove it and import it again.');
    const [long] = noticesOf({ changed: [{ ...damaged, extensionId: 'c'.repeat(32), name: 'N'.repeat(200) }], offers: [] }, new RunCatalog());
    expect(long!.message.length, 'at most 140 characters').toBeLessThanOrEqual(140);
  });
});
