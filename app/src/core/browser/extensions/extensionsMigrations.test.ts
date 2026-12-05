import { describe, expect, it } from 'vitest';
import { migrate, openStore, type Database } from '../../store/Store';
import { EXTENSIONS_MODULE, extensionsMigrations } from './extensionsMigrations';

const ID = 'nngceckbapebfimnlniiiahkandclblb';
const HASH = 'a'.repeat(64);
const AT = '2026-12-04T10:00:00.000Z';

function database(): Database {
  const db = openStore(':memory:');
  migrate(db, EXTENSIONS_MODULE, extensionsMigrations);
  return db;
}

const base = {
  extension_id: ID,
  version: '2026.10.2',
  name: 'Bitwarden',
  dir: 'browser-extensions/x/2026.10.2-aaaaaaaaaaaa',
  source_kind: 'chrome_profile',
  source_profile: 'Default',
  source_written_at: AT,
  tree_hash: HASH,
  manifest_sha256: HASH,
  permissions_json: '{}',
  verification: 'webstore_signature',
  state: 'pending',
  refusal: null,
  bytes: 100,
  imported_at: AT,
  approved_at: null,
};

function insert(db: Database, change: Record<string, unknown> = {}): void {
  const row = { ...base, ...change };
  db.prepare(
    `INSERT INTO browser_extension_versions (extension_id, version, name, dir, source_kind, source_profile, source_written_at, tree_hash, manifest_sha256, permissions_json, verification, state, refusal, bytes, imported_at, approved_at)
     VALUES (:extension_id, :version, :name, :dir, :source_kind, :source_profile, :source_written_at, :tree_hash, :manifest_sha256, :permissions_json, :verification, :state, :refusal, :bytes, :imported_at, :approved_at)`,
  ).run(row as never);
}

/** Whether an empty table takes a row with these changes, so that no other row or index decides the answer. */
function taken(change: Record<string, unknown> = {}): boolean {
  const db = database();
  try {
    insert(db, change);
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

describe('browser_extensions migration 1: versions', () => {
  it('takes a pending row from a Chrome profile', () => {
    expect(taken(), 'a valid pending row').toBe(true);
  });

  it('refuses an id that is not 32 letters from a to p', () => {
    expect(taken({ extension_id: 'a'.repeat(32) }), 'an id of 32 letters').toBe(true);
    expect(taken({ extension_id: 'a'.repeat(31) }), 'a short id').toBe(false);
    expect(taken({ extension_id: 'a'.repeat(33) }), 'a long id').toBe(false);
    expect(taken({ extension_id: `${'a'.repeat(31)}q` }), 'a letter past p').toBe(false);
    expect(taken({ extension_id: `${'a'.repeat(31)}A` }), 'an upper-case letter').toBe(false);
    expect(taken({ extension_id: `${'a'.repeat(31)}1` }), 'a digit').toBe(false);
  });

  it('refuses a version that does not start with a digit or is longer than 32 characters', () => {
    expect(taken({ version: 'v1.0' }), 'a letter first').toBe(false);
    expect(taken({ version: `1.${'0'.repeat(31)}` }), 'a version of 33 characters').toBe(false);
    expect(taken({ version: `1.${'0'.repeat(30)}` }), 'a version of 32 characters').toBe(true);
  });

  it('refuses a name over 80 characters and hashes that are not 64 characters', () => {
    expect(taken({ name: 'n'.repeat(81) }), 'a name of 81 characters').toBe(false);
    expect(taken({ name: 'n'.repeat(80) }), 'a name of 80 characters').toBe(true);
    for (const hash of ['abc', 'a'.repeat(63), 'a'.repeat(65)]) {
      expect(taken({ tree_hash: hash }), `a tree hash of ${String(hash.length)} characters`).toBe(false);
      expect(taken({ manifest_sha256: hash }), `a manifest hash of ${String(hash.length)} characters`).toBe(false);
    }
    expect(taken({ bytes: -1 }), 'a negative size').toBe(false);
    expect(taken({ bytes: 0 }), 'a size of zero').toBe(true);
  });

  it('refuses a source, a verification and a state that are not in the lists', () => {
    expect(taken({ source_kind: 'usb' }), 'a source').toBe(false);
    expect(taken({ verification: 'trusted' }), 'a verification').toBe(false);
    expect(taken({ state: 'loaded' }), 'a state').toBe(false);
    for (const verification of ['webstore_signature', 'tree_hashes', 'none']) expect(taken({ verification }), `verification ${verification}`).toBe(true);
    for (const state of ['pending', 'refused', 'changed']) expect(taken({ state, refusal: state === 'refused' ? 'why' : null }), `state ${state}`).toBe(true);
    for (const state of ['approved', 'previous']) expect(taken({ state, approved_at: AT }), `state ${state}`).toBe(true);
    expect(taken({ source_kind: 'directory', source_profile: null, source_written_at: null }), 'the source directory').toBe(true);
  });

  it('has a refusal exactly when the state is refused', () => {
    expect(taken({ state: 'refused', refusal: null }), 'refused without a reason').toBe(false);
    expect(taken({ state: 'pending', refusal: 'why' }), 'a reason on a pending row').toBe(false);
    expect(taken({ state: 'refused', refusal: 'native messaging' }), 'refused with a reason').toBe(true);
  });

  it('has an approval time when the state is approved or previous', () => {
    expect(taken({ state: 'approved', approved_at: null }), 'approved without a time').toBe(false);
    expect(taken({ state: 'previous', approved_at: null }), 'previous without a time').toBe(false);
    expect(taken({ state: 'approved', approved_at: AT }), 'approved with a time').toBe(true);
  });

  it('names the profile of a row from a Chrome or an Ardia profile', () => {
    expect(taken({ source_profile: null }), 'a Chrome row without a profile').toBe(false);
    expect(taken({ source_kind: 'ardia_profile', source_profile: null }), 'an Ardia row without a profile').toBe(false);
    expect(taken({ source_kind: 'directory', source_profile: null, source_written_at: null }), 'a directory row').toBe(true);
  });

  it('takes a row from an Ardia profile', () => {
    expect(taken({ source_kind: 'ardia_profile', source_profile: 'Profile 1' }), 'an Ardia row').toBe(true);
  });

  it('refuses a source kind that the record does not hold', () => {
    expect(taken({ source_kind: 'web_store', source_profile: null }), 'a download').toBe(false);
    expect(taken({ source_kind: 'firefox_profile' }), 'an unknown kind').toBe(false);
  });

  it('has no column for a package hash', () => {
    const db = database();
    try {
      const columns = (db.prepare('PRAGMA table_info(browser_extension_versions)').all() as { name: string }[]).map((column) => column.name);
      expect(columns, 'the columns of the source').toEqual(expect.arrayContaining(['source_kind', 'source_profile', 'source_written_at']));
      expect(columns, 'no package hash').not.toContain('package_sha256');
    } finally {
      db.close();
    }
  });

  it('keys a row by id, version and tree hash', () => {
    const db = database();
    const refused = { state: 'refused', refusal: 'x' };
    insert(db, refused);
    expect(() => insert(db, { ...refused, refusal: 'y' }), 'the same key twice, as a refused row so that no index but the key can refuse it').toThrow(/UNIQUE constraint failed: browser_extension_versions\.extension_id, browser_extension_versions\.version, browser_extension_versions\.tree_hash/);
    expect(() => insert(db, { ...refused, tree_hash: 'f'.repeat(64) }), 'the same version with another tree').not.toThrow();
    expect(() => insert(db, { ...refused, version: '2.0' }), 'another version with the same tree').not.toThrow();
    db.close();
  });

  it('allows one approved row and one pending row per extension', () => {
    const db = database();
    insert(db, { state: 'approved', approved_at: AT });
    expect(() => insert(db, { state: 'approved', approved_at: AT, version: '2.0', tree_hash: 'b'.repeat(64) }), 'a second approved row').toThrow();
    expect(() => insert(db, { state: 'pending', version: '3.0', tree_hash: 'c'.repeat(64) }), 'a pending row beside the approved one').not.toThrow();
    expect(() => insert(db, { state: 'pending', version: '4.0', tree_hash: 'd'.repeat(64) }), 'a second pending row').toThrow();
    expect(() => insert(db, { state: 'previous', approved_at: AT, version: '0.9', tree_hash: 'e'.repeat(64) }), 'a previous row').not.toThrow();
    const other = 'p'.repeat(32);
    expect(() => insert(db, { extension_id: other, state: 'approved', approved_at: AT }), 'an approved row of another extension').not.toThrow();
    db.close();
  });
});

describe('browser_extensions migration 1: blocked hosts', () => {
  const blocked = (db: Database, change: Record<string, unknown> = {}) =>
    db
      .prepare('INSERT INTO browser_extension_blocked_hosts (extension_id, service, host, count, first_at, last_at) VALUES (:extension_id, :service, :host, :count, :first_at, :last_at)')
      .run({ extension_id: ID, service: 'web', host: 'evil.example', count: 1, first_at: AT, last_at: AT, ...change } as never);

  it('counts a host per extension and service and refuses a count of zero or a host over 253 characters', () => {
    const db = database();
    expect(() => blocked(db), 'a first row').not.toThrow();
    expect(() => blocked(db), 'the same extension, service and host').toThrow();
    expect(() => blocked(db, { service: 'github' }), 'the same host in another service').not.toThrow();
    expect(() => blocked(db, { host: 'h.example', count: 0 }), 'a count of zero').toThrow();
    expect(() => blocked(db, { host: 'h'.repeat(254) }), 'a host of 254 characters').toThrow();
    expect(() => blocked(db, { host: 'h'.repeat(253) }), 'a host of 253 characters').not.toThrow();
    db.close();
  });
});

describe('browser_extensions migration list', () => {
  it('has one migration at version 1 and applies it once', () => {
    expect(extensionsMigrations.map((migration) => migration.version), 'the versions').toEqual([1]);
    const db = database();
    expect(migrate(db, EXTENSIONS_MODULE, extensionsMigrations), 'a second run changes nothing').toBe(1);
    expect(EXTENSIONS_MODULE, 'the module name').toBe('browser_extensions');
    db.close();
  });
});
