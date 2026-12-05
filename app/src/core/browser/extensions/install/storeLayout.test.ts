import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pendingRow } from '../extensionStoreContract';
import { STORE_DIRECTORY, relativeDir, storeRoot, versionFolder } from './storeLayout';

const ID = 'nngceckbapebfimnlniiiahkandclblb';
const HASH = `0123456789ab${'c'.repeat(52)}`;
const row = (over: Partial<{ extensionId: string; version: string; treeHash: string }> = {}) => ({ extensionId: ID, version: '2026.10.2', treeHash: HASH, ...over });

describe('storeLayout', () => {
  it('keeps the store in browser-extensions below the profile data directory', () => {
    expect(STORE_DIRECTORY, 'the folder name').toBe('browser-extensions');
    expect(storeRoot('/data/profile'), 'the root').toBe(join('/data/profile', 'browser-extensions'));
  });

  it('names the folder of a row <id>/<version>-<12 hex of the tree hash> and writes the same path relative to the data directory', () => {
    expect(versionFolder('/data/profile', row()), 'the folder').toBe(join('/data/profile', 'browser-extensions', ID, '2026.10.2-0123456789ab'));
    expect(relativeDir(row()), 'the relative path').toBe(`browser-extensions/${ID}/2026.10.2-0123456789ab`);
  });

  it('computes the folder from the id, the version and the tree hash and never reads the dir of the row', () => {
    const stored = pendingRow({ extensionId: ID, version: '1.0', treeSeed: 'a', dir: '../../outside' });
    expect(versionFolder('/data/profile', stored), 'the computed folder').toBe(join('/data/profile', 'browser-extensions', ID, '1.0-aaaaaaaaaaaa'));
  });

  it('gives no folder for an id, a version or a tree hash that could name another place', () => {
    const cases: [string, ReturnType<typeof row>][] = [
      ['an id with a slash', row({ extensionId: `${ID.slice(0, 20)}/../../etc` })],
      ['a path as an id', row({ extensionId: '../..' })],
      ['an id in capitals', row({ extensionId: ID.toUpperCase() })],
      ['a short id', row({ extensionId: ID.slice(1) })],
      ['an id with a letter after p', row({ extensionId: `${ID.slice(0, 31)}q` })],
      ['a version that is a path', row({ version: '../x' })],
      ['a version with five parts', row({ version: '1.2.3.4.5' })],
      ['an empty version', row({ version: '' })],
      ['a tree hash in capitals', row({ treeHash: HASH.toUpperCase() })],
      ['a short tree hash', row({ treeHash: HASH.slice(1) })],
      ['a tree hash that is a path', row({ treeHash: `../${'a'.repeat(61)}` })],
    ];
    for (const [what, key] of cases) expect(versionFolder('/data/profile', key), what).toBeUndefined();
  });
});
