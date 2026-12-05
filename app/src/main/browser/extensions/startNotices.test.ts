import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG } from '../../../core/browser/extensions/catalog';
import { DAMAGED_RECORD, type ExtensionVersion } from '../../../core/browser/extensions/types';
import type { NewItem } from '../../../core/inbox/types';
import { RunCatalog } from './extensionState';
import { EXTENSION_ORIGIN, extensionIdOfUpdateKey, noticesOf, offerNotice, updateKey } from './startNotices';

const ID = EXTENSION_CATALOG[0]!.id;
const NAME = EXTENSION_CATALOG[0]!.name;

const changed = { extensionId: ID, version: '2026.10.2', treeHash: 'f'.repeat(64), name: 'Bitwarden' } as ExtensionVersion;

describe('the inbox items of the checks at start', () => {
  it('posts an alert per copy changed on disk, keyed by id and tree hash', () => {
    const [item, ...rest] = noticesOf({ changed: [changed] }, new RunCatalog());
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

  it('names an extension outside the catalog by its record and cuts a long message to the inbox limit', () => {
    const long = { ...changed, extensionId: 'c'.repeat(32), name: 'N'.repeat(200) };
    const [item] = noticesOf({ changed: [long] }, new RunCatalog());
    expect(item!.message.length, 'at most 140 characters').toBeLessThanOrEqual(140);
    expect(item!.message.endsWith('…'), 'cut').toBe(true);
  });
});

describe('the update item of a newer version', () => {
  it('names the Chrome profile as Chrome shows it, keyed by id and version', () => {
    const item = offerNotice({ extensionId: ID, version: '2026.11.0', source: { kind: 'chrome_profile', profile: 'Profile 1', profileName: 'Work' } }, new RunCatalog());
    expect(item, 'the item').toEqual<NewItem>({
      folderId: null,
      kind: 'status',
      urgency: 'normal',
      source: 'app',
      origin: EXTENSION_ORIGIN,
      message: `${NAME} 2026.11.0 is in your Chrome profile Work. Import it?`,
      textAuthor: 'app',
      payload: { extensionId: ID, version: '2026.11.0', action: 'open_settings' },
      dedupeKey: `browser-extension-update:${ID}:2026.11.0`,
    });
  });

  it('names the Ardia profile, and the folder of a profile without a name', () => {
    expect(offerNotice({ extensionId: ID, version: '2026.12.0', source: { kind: 'ardia_profile', profile: 'Profile 2', profileName: 'Home' } }, new RunCatalog()).message, 'Ardia').toBe(`${NAME} 2026.12.0 is in your Ardia profile Home. Import it?`);
    expect(offerNotice({ extensionId: ID, version: '2026.12.0', source: { kind: 'ardia_profile', profile: 'Profile 2' } }, new RunCatalog()).message, 'no name').toBe(`${NAME} 2026.12.0 is in your Ardia profile Profile 2. Import it?`);
  });

  it('keys the item by id and version only, so the same version in another profile or browser is one item', () => {
    const chrome = updateKey({ extensionId: ID, version: '1.0', source: { kind: 'chrome_profile', profile: 'Default' } });
    expect(updateKey({ extensionId: ID, version: '1.0', source: { kind: 'ardia_profile', profile: 'Profile 1' } }), 'the same key').toBe(chrome);
    expect(updateKey({ extensionId: ID, version: '1.1', source: { kind: 'chrome_profile', profile: 'Default' } }), 'another version').not.toBe(chrome);
  });

  it('reads the extension id back from a key that updateKey made, and nothing from any other key', () => {
    expect(extensionIdOfUpdateKey(updateKey({ extensionId: ID, version: '2026.12.0', source: { kind: 'chrome_profile', profile: 'Default' } })), 'the id').toBe(ID);
    expect(extensionIdOfUpdateKey(`browser-extension-update:${'q'.repeat(32)}:1.0`), 'a letter after p').toBeUndefined();
    expect(extensionIdOfUpdateKey(`browser-extension-update:${'a'.repeat(31)}:1.0`), 'a short id').toBeUndefined();
    expect(extensionIdOfUpdateKey(`browser-extension-update:${ID}:`), 'no version').toBeUndefined();
    expect(extensionIdOfUpdateKey(`browser-extension-update:${ID}`), 'no version part').toBeUndefined();
    expect(extensionIdOfUpdateKey(`browser-extension-update:${ID}:1.0:2.0`), 'a second colon').toBeUndefined();
    expect(extensionIdOfUpdateKey(`browser-extension-changed:${ID}:1.0`), 'another prefix').toBeUndefined();
    expect(extensionIdOfUpdateKey(`x-browser-extension-update:${ID}:1.0`), 'text before the prefix').toBeUndefined();
  });

  it('names an extension outside the catalog by its id and cuts a long message to the inbox limit', () => {
    const offer = offerNotice({ extensionId: 'd'.repeat(32), version: '1.0', source: { kind: 'chrome_profile', profile: 'Default' } }, new RunCatalog());
    expect(offer.message, 'an id without a name').toBe(`The extension ${'d'.repeat(32)} 1.0 is in your Chrome profile Default. Import it?`);
    const long = offerNotice({ extensionId: ID, version: '1.0', source: { kind: 'chrome_profile', profile: 'Default', profileName: 'P'.repeat(200) } }, new RunCatalog());
    expect(long.message.length, 'at most 140 characters').toBeLessThanOrEqual(140);
  });
});

describe('the inbox items of a row whose stored record is damaged', () => {
  const damaged = { extensionId: ID, version: '2026.10.2', treeHash: 'e'.repeat(64), name: 'Bitwarden', state: 'refused', refusal: DAMAGED_RECORD, damagedFrom: 'approved' } as ExtensionVersion;

  it('posts an alert that says the extension was not loaded and what to do when the table holds the row as the approved copy, keyed by id and tree hash, with no claim that files changed', () => {
    const [item, ...rest] = noticesOf({ changed: [damaged] }, new RunCatalog());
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
    const [item, ...rest] = noticesOf({ changed: [{ ...damaged, damagedFrom: heldAs }] }, new RunCatalog());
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
    expect(noticesOf({ changed: [unknown] }, new RunCatalog())[0]!.message, 'the text for an old record').toBe(`An old record of ${NAME} is damaged. Discard it.`);
  });

  it('keeps the alert of a copy changed on disk beside it', () => {
    const items = noticesOf({ changed: [changed, damaged] }, new RunCatalog());
    expect(items.map((item) => item.dedupeKey), 'the changed copy, the damaged row').toEqual([
      `browser-extension-changed:${ID}:${'f'.repeat(64)}`,
      `browser-extension-damaged:${ID}:${'e'.repeat(64)}`,
    ]);
  });

  it('names an extension outside the catalog by its record and cuts a long message to the inbox limit', () => {
    const [item] = noticesOf({ changed: [{ ...damaged, extensionId: 'c'.repeat(32), name: 'Short name' }] }, new RunCatalog());
    expect(item!.message, 'the name of the record').toBe('Short name has a damaged record and was not loaded. Remove it and import it again.');
    const [long] = noticesOf({ changed: [{ ...damaged, extensionId: 'c'.repeat(32), name: 'N'.repeat(200) }] }, new RunCatalog());
    expect(long!.message.length, 'at most 140 characters').toBeLessThanOrEqual(140);
  });
});
