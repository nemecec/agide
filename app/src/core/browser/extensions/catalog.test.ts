import { describe, expect, it } from 'vitest';
import { catalogEntry, EXTENSION_CATALOG } from './catalog';
import { hostAllowed, parseHostPattern } from './hostRules';
import { extensionIdSchema } from './schemas';

describe('the extension catalog', () => {
  it('holds Bitwarden under the id of its Chrome Web Store listing', () => {
    expect(
      EXTENSION_CATALOG.map((entry) => [entry.id, entry.name]),
      'the entries',
    ).toEqual([['nngceckbapebfimnlniiiahkandclblb', 'Bitwarden Password Manager']]);
  });

  it('has ids that the id schema accepts, each once', () => {
    const ids = EXTENSION_CATALOG.map((entry) => entry.id);
    for (const id of ids) expect(extensionIdSchema.safeParse(id).success, `"${id}" is an extension id`).toBe(true);
    expect(new Set(ids).size, 'ids are unique').toBe(ids.length);
  });

  it('lists host patterns that the host rules accept in their canonical spelling', () => {
    for (const entry of EXTENSION_CATALOG) {
      for (const pattern of [...entry.defaultAllowHosts, ...entry.pageHosts]) expect(parseHostPattern(pattern), `"${pattern}" of ${entry.name}`).toEqual({ ok: true, pattern });
    }
  });

  it('lets Bitwarden reach its US and EU clouds and its icon server by default, and no other host', () => {
    const hosts = catalogEntry('nngceckbapebfimnlniiiahkandclblb')!.defaultAllowHosts;
    for (const host of ['bitwarden.com', 'vault.bitwarden.com', 'api.bitwarden.com', 'bitwarden.eu', 'vault.bitwarden.eu', 'icons.bitwarden.net']) {
      expect(hostAllowed(host, hosts), `${host} is allowed`).toBe(true);
    }
    for (const host of ['bitwarden.net', 'api.bitwarden.net', 'evilbitwarden.com', 'bitwarden.com.example.test', 'example.com']) {
      expect(hostAllowed(host, hosts), `${host} is not allowed`).toBe(false);
    }
  });

  it('opens tabs for Bitwarden on the same hosts as its default servers', () => {
    for (const entry of EXTENSION_CATALOG) expect(entry.pageHosts, `page hosts of ${entry.name}`).toEqual(entry.defaultAllowHosts);
  });

  it('finds an entry by id and answers undefined for any other text', () => {
    expect(catalogEntry(EXTENSION_CATALOG[0]!.id), 'a catalog id').toBe(EXTENSION_CATALOG[0]);
    expect(catalogEntry('a'.repeat(32)), 'an id that is not listed').toBeUndefined();
    expect(catalogEntry(''), 'no id').toBeUndefined();
  });
});
