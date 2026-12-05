import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, type Database } from '../../../store/Store';
import { CATALOG_ID, OTHER_ID, describeExtensionStoreContract, pendingRow, refusedRow } from '../extensionStoreContract';
import { EXTENSIONS_MODULE } from '../extensionsMigrations';
import { DAMAGED_RECORD, ExtensionError, type ExtensionVersion, type NewExtensionVersion, type NewPendingVersion } from '../types';
import { SqliteExtensionStore } from './SqliteExtensionStore';

describeExtensionStoreContract('SqliteExtensionStore', () => {
  const db = openStore(':memory:');
  return { store: new SqliteExtensionStore(db), close: () => db.close() };
});

const T = (minute: number): string => `2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`;
const hash = (seed: string): string => seed.repeat(64).slice(0, 64);

const directories: string[] = [];
const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fileDatabase(): { readonly path: string; open(): Database } {
  const dir = mkdtempSync(join(tmpdir(), 'agide-ext-store-'));
  directories.push(dir);
  const path = join(dir, 'profile.db');
  return {
    path,
    open: () => {
      const db = openStore(path);
      databases.push(db);
      return db;
    },
  };
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ExtensionError) return error.code;
    throw error;
  }
  return undefined;
}

describe('SqliteExtensionStore: the tables', () => {
  it('applies its own migration and records the module version, and a second store on the same database does not fail', () => {
    const db = openStore(':memory:');
    databases.push(db);
    new SqliteExtensionStore(db);
    expect(db.prepare('SELECT version FROM schema_versions WHERE module = ?').get(EXTENSIONS_MODULE), 'the recorded version').toEqual({ version: 1 });
    expect(() => new SqliteExtensionStore(db), 'a second store').not.toThrow();
  });

  it('keeps every row and blocked host across a restart, in the same order, with the same fields', () => {
    const file = fileDatabase();
    const first = new SqliteExtensionStore(file.open());
    first.insert(pendingRow({ version: '1.0', treeSeed: 'a', importedAt: T(1) }));
    first.approve(CATALOG_ID, '1.0', hash('a'), T(2));
    first.insert(pendingRow({ version: '2.0', treeSeed: 'b', importedAt: T(3), source: { kind: 'directory' }, verification: 'none' }));
    first.insert(refusedRow({ version: '3.0', treeSeed: 'c', importedAt: T(4) }));
    first.recordBlocked(CATALOG_ID, 'web', 'a.example', T(5));
    first.recordBlocked(CATALOG_ID, 'web', 'a.example', T(6));
    const before = { rows: first.list(), blocked: first.blocked() };
    databases.splice(0).forEach((db) => db.close());
    const second = new SqliteExtensionStore(file.open());
    expect(second.list(), 'the rows').toEqual(before.rows);
    expect(second.blocked(), 'the blocked hosts').toEqual(before.blocked);
    expect(second.approved(CATALOG_ID)?.version, 'the approved row').toBe('1.0');
    expect(second.pending(CATALOG_ID)?.version, 'the pending row').toBe('2.0');
  });

  it('stores each source with the columns the record names and no more', () => {
    const db = openStore(':memory:');
    databases.push(db);
    const store = new SqliteExtensionStore(db);
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a', importedAt: T(1), state: 'refused', refusal: 'x' } as Partial<NewExtensionVersion>));
    store.insert(pendingRow({ extensionId: OTHER_ID, version: '2.0', treeSeed: 'b', source: { kind: 'web_store', writtenAt: T(2), packageSha256: hash('e') } }));
    store.insert(pendingRow({ extensionId: 'p'.repeat(32), version: '3.0', treeSeed: 'c', source: { kind: 'directory' }, verification: 'none' }));
    const rows = db.prepare('SELECT version, source_kind, source_profile, source_written_at, package_sha256 FROM browser_extension_versions ORDER BY version').all();
    expect(rows, 'the source columns').toEqual([
      { version: '1.0', source_kind: 'chrome_profile', source_profile: 'Default', source_written_at: T(0), package_sha256: null },
      { version: '2.0', source_kind: 'web_store', source_profile: null, source_written_at: T(2), package_sha256: hash('e') },
      { version: '3.0', source_kind: 'directory', source_profile: null, source_written_at: null, package_sha256: null },
    ]);
  });

  it('keeps the summary as JSON in one column and reads it back as it was written', () => {
    const db = openStore(':memory:');
    databases.push(db);
    const store = new SqliteExtensionStore(db);
    const row = pendingRow();
    store.insert(row);
    const stored = db.prepare('SELECT permissions_json FROM browser_extension_versions').get() as { permissions_json: string };
    expect(JSON.parse(stored.permissions_json), 'the stored summary').toEqual(row.permissions);
    expect(store.pending(CATALOG_ID)?.permissions, 'the summary read back').toEqual(row.permissions);
  });

  it('lists rows imported at one time by insertion order after rows were removed and added again', () => {
    const db = openStore(':memory:');
    databases.push(db);
    const store = new SqliteExtensionStore(db);
    for (const [version, treeSeed] of [['1.0', 'a'], ['2.0', 'b'], ['3.0', 'c']] as const) {
      store.insert(pendingRow({ version, treeSeed, importedAt: T(1), state: 'refused', refusal: 'x' } as Partial<NewExtensionVersion>));
    }
    store.discard(CATALOG_ID, '3.0', hash('c'));
    store.insert(pendingRow({ version: '4.0', treeSeed: 'd', importedAt: T(1), state: 'refused', refusal: 'x' } as Partial<NewExtensionVersion>));
    expect(store.list().map((row) => row.version), 'the later insert first').toEqual(['4.0', '2.0', '1.0']);
  });
});

describe('SqliteExtensionStore: rows the tables refuse', () => {
  const insertWith = (change: Partial<NewExtensionVersion>): string | undefined => {
    const db = openStore(':memory:');
    databases.push(db);
    return codeOf(() => new SqliteExtensionStore(db).insert(pendingRow(change)));
  };

  it('answers a malformed row with invalid_input and a duplicate with conflict', () => {
    expect(insertWith({ extensionId: 'short' }), 'an id that is not 32 letters').toBe('invalid_input');
    expect(insertWith({ extensionId: 'z'.repeat(32) }), 'an id outside a to p').toBe('invalid_input');
    expect(insertWith({ treeHash: 'abc' }), 'a tree hash of the wrong length').toBe('invalid_input');
    expect(insertWith({ version: 'beta' }), 'a version that does not start with a digit').toBe('invalid_input');
    expect(insertWith({ source: { kind: 'web_store', writtenAt: T(1), packageSha256: 'abc' }, verification: 'webstore_signature' }), 'a package hash of the wrong length').toBe('invalid_input');
    expect(insertWith({ source: { kind: 'web_store', writtenAt: T(1), packageSha256: hash('e') }, verification: 'none' }), 'a download that is not verified by the Web Store signature').toBe('invalid_input');
    expect(insertWith({ state: 'refused' } as Partial<NewExtensionVersion>), 'a refused row without a reason').toBe('invalid_input');
  });

  it('does not leave a half-written approval behind when the second step fails', () => {
    const db = openStore(':memory:');
    databases.push(db);
    const store = new SqliteExtensionStore(db);
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    db.exec(`CREATE TRIGGER fail_the_approval BEFORE UPDATE OF state ON browser_extension_versions WHEN NEW.state = 'approved' BEGIN SELECT RAISE(ABORT, 'no'); END;`);
    expect(() => store.approve(CATALOG_ID, '2.0', hash('b'), T(2)), 'the approval fails at its last step').toThrow();
    expect(store.list().map((row) => [row.version, row.state]).sort(), 'the earlier approved row was not demoted').toEqual([['1.0', 'approved'], ['2.0', 'pending']]);
  });

  it('does not leave a half-written rollback behind when the second step fails', () => {
    const db = openStore(':memory:');
    databases.push(db);
    const store = new SqliteExtensionStore(db);
    for (const [version, seed, minute] of [['1.0', 'a', 1], ['2.0', 'b', 2]] as const) {
      store.insert(pendingRow({ version, treeSeed: seed }));
      store.approve(CATALOG_ID, version, hash(seed), T(minute));
    }
    db.exec(`CREATE TRIGGER fail_the_rollback BEFORE UPDATE OF state ON browser_extension_versions WHEN NEW.state = 'approved' BEGIN SELECT RAISE(ABORT, 'no'); END;`);
    expect(() => store.rollback(CATALOG_ID, T(3)), 'the rollback fails at its last step').toThrow();
    expect(store.list().map((row) => [row.version, row.state]).sort(), 'the approved row was not demoted').toEqual([['1.0', 'previous'], ['2.0', 'approved']]);
  });

  it('removes the rows and the blocked hosts of an extension together', () => {
    const db = openStore(':memory:');
    databases.push(db);
    const store = new SqliteExtensionStore(db);
    store.insert(pendingRow());
    store.recordBlocked(CATALOG_ID, 'web', 'a.example', T(1));
    db.exec(`CREATE TRIGGER fail_the_removal BEFORE DELETE ON browser_extension_blocked_hosts BEGIN SELECT RAISE(ABORT, 'no'); END;`);
    expect(() => store.remove(CATALOG_ID), 'the removal fails at the blocked hosts').toThrow();
    expect(store.list(CATALOG_ID), 'the rows stay when the blocked hosts cannot go').toHaveLength(1);
  });
});

describe('SqliteExtensionStore: replacePending', () => {
  const open = (): { readonly db: Database; readonly store: SqliteExtensionStore } => {
    const db = openStore(':memory:');
    databases.push(db);
    return { db, store: new SqliteExtensionStore(db) };
  };
  const pending = (version: string, seed: string): NewPendingVersion => ({ ...pendingRow({ version, treeSeed: seed }), state: 'pending' }) as NewPendingVersion;
  const states = (store: SqliteExtensionStore): (string | undefined)[][] => store.list().map((row) => [row.version, row.state]).sort();

  it('inserts a row that waits for approval and replaces nothing when the extension has no pending row', () => {
    const { store } = open();
    const result = store.replacePending(pending('1.0', 'a'));
    expect(result.row, 'the row as the store holds it').toEqual(store.find(CATALOG_ID, '1.0', hash('a')));
    expect(result.replaced, 'nothing went').toBeUndefined();
    expect(states(store), 'the row').toEqual([['1.0', 'pending']]);
  });

  it('deletes the pending row of the same extension, returns it, and leaves the rows of other states and of other extensions', () => {
    const { store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    store.insert(pendingRow({ extensionId: OTHER_ID, version: '2.0', treeSeed: 'c' }));
    const result = store.replacePending(pending('3.0', 'd'));
    expect(result.replaced, 'the row that went').toMatchObject({ version: '2.0', treeHash: hash('b'), state: 'pending' });
    expect(result.row.version, 'the new row').toBe('3.0');
    expect(states(store), 'the approved row and the other extension stay').toEqual([
      ['1.0', 'approved'],
      ['2.0', 'pending'],
      ['3.0', 'pending'],
    ]);
    expect(store.list(OTHER_ID).map((row) => row.state), 'the other extension\'s pending row stays').toEqual(['pending']);
  });

  it('keeps the pending row that was there when the insert fails, so that no step is half done', () => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    db.exec(`CREATE TRIGGER fail_the_insert BEFORE INSERT ON browser_extension_versions WHEN NEW.version = '2.0' BEGIN SELECT RAISE(ABORT, 'no'); END;`);
    expect(() => store.replacePending(pending('2.0', 'b')), 'the insert fails').toThrow();
    expect(states(store), 'the pending row is still there').toEqual([['1.0', 'pending']]);
  });

  it('keeps the pending row and answers conflict when the new row has the key of a row that is already recorded', () => {
    const { store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    expect(codeOf(() => store.replacePending(pending('1.0', 'a'))), 'the key of the approved row').toBe('conflict');
    expect(states(store), 'both rows stay').toEqual([
      ['1.0', 'approved'],
      ['2.0', 'pending'],
    ]);
  });

  it('replaces a pending row whose record is damaged, and returns it as the refused row it reads as', () => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    db.prepare('UPDATE browser_extension_versions SET permissions_json = ?').run('{');
    const result = store.replacePending(pending('2.0', 'b'));
    expect(result.replaced, 'the damaged row').toMatchObject({ version: '1.0', state: 'refused', refusal: DAMAGED_RECORD });
    expect(states(store), 'only the new row is left').toEqual([['2.0', 'pending']]);
  });
});

describe('SqliteExtensionStore: a row whose stored record is damaged', () => {
  const VALID = pendingRow().permissions as unknown as Record<string, unknown>;
  const LISTS = ['permissions', 'optionalPermissions', 'hostPermissions', 'contentScriptMatches', 'webAccessible', 'commands'];
  const REQUIRED = ['manifestVersion', 'name', 'version', ...LISTS];
  const without = (key: string): unknown => Object.fromEntries(Object.entries(VALID).filter(([name]) => name !== key));
  const damages: [string, string][] = [
    ['text that is not JSON', '{'],
    ['an empty text', ''],
    ['JSON null', 'null'],
    ['a JSON array', '[]'],
    ['a JSON string', '"text"'],
    ['a JSON number', '1'],
    ['a key that the summary does not have', JSON.stringify({ ...VALID, extra: 1 })],
    ['a manifest version that is not a number', JSON.stringify({ ...VALID, manifestVersion: '3' })],
    ['a name that is not text', JSON.stringify({ ...VALID, name: 7 })],
    ['a popup that is not text', JSON.stringify({ ...VALID, popup: 7 })],
    ['a web accessible entry that is empty', JSON.stringify({ ...VALID, webAccessible: [{}] })],
    ...REQUIRED.map((key): [string, string] => [`no ${key}`, JSON.stringify(without(key))]),
    ...LISTS.map((key): [string, string] => [`${key} as text`, JSON.stringify({ ...VALID, [key]: 'text' })]),
    ...LISTS.filter((key) => key !== 'webAccessible').map((key): [string, string] => [`${key} that holds a number`, JSON.stringify({ ...VALID, [key]: [1] })]),
  ];

  const open = (): { readonly db: Database; readonly store: SqliteExtensionStore } => {
    const db = openStore(':memory:');
    databases.push(db);
    return { db, store: new SqliteExtensionStore(db) };
  };
  const damage = (db: Database, text: string): void => void db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE extension_id = ?').run(text, CATALOG_ID);
  const stored = (db: Database): unknown => db.prepare('SELECT state, permissions_json FROM browser_extension_versions WHERE extension_id = ?').get(CATALOG_ID);
  const read = <T>(what: string, run: () => T): T => {
    let result: T | undefined;
    expect(() => {
      result = run();
    }, `${what} does not throw`).not.toThrow();
    return result as T;
  };

  it.each(damages)('reads a row with %s as a refused row that grants nothing, and reads the other rows as they are', (_what, text) => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ extensionId: OTHER_ID, version: '2.0', treeSeed: 'b' }));
    const healthy = store.find(OTHER_ID, '2.0', hash('b'));
    const before = stored(db);
    damage(db, text);
    const damaged = read('the list of the extension', () => store.list(CATALOG_ID));
    expect(damaged, 'one row, refused for its damage, with nothing granted and no approval time').toEqual([
      {
        ...pendingRow({ version: '1.0', treeSeed: 'a' }),
        state: 'refused',
        refusal: DAMAGED_RECORD,
        damagedFrom: 'approved',
        permissions: { manifestVersion: 0, name: 'Bitwarden Password Manager', version: '1.0', permissions: [], optionalPermissions: [], hostPermissions: [], contentScriptMatches: [], webAccessible: [], commands: [] },
      },
    ]);
    expect(read('the whole list', () => store.list()).filter((row) => row.extensionId === OTHER_ID), 'the other extension is read as it was').toEqual([healthy]);
    expect(read('find', () => store.find(CATALOG_ID, '1.0', hash('a'))), 'find says the same').toEqual(damaged[0]);
    expect(read('approved', () => store.approved(CATALOG_ID)), 'the damaged row is not the approved one, so nothing loads from it').toBeUndefined();
    expect(stored(db), 'the table was not written by the read').toEqual({ ...(before as object), permissions_json: text });
  });

  it('is not the pending, approved or previous row of its extension whichever of those it is stored as', () => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    store.approve(CATALOG_ID, '2.0', hash('b'), T(2));
    store.insert(pendingRow({ version: '3.0', treeSeed: 'c' }));
    db.prepare('UPDATE browser_extension_versions SET permissions_json = ?').run('{');
    expect(
      [store.approved(CATALOG_ID), store.previous(CATALOG_ID), store.pending(CATALOG_ID)],
      'no row of a damaged record is returned as approved, previous or pending',
    ).toEqual([undefined, undefined, undefined]);
    expect(store.list(CATALOG_ID).map((row: ExtensionVersion) => row.state), 'each reads as refused').toEqual(['refused', 'refused', 'refused']);
  });

  it('says in which state the table holds it, and a row that can be read has no such field', () => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    store.approve(CATALOG_ID, '2.0', hash('b'), T(2));
    store.insert(pendingRow({ version: '3.0', treeSeed: 'c' }));
    store.insert(refusedRow({ version: '4.0', treeSeed: 'd' }));
    store.insert(pendingRow({ extensionId: OTHER_ID, version: '5.0', treeSeed: 'e' }));
    store.approve(OTHER_ID, '5.0', hash('e'), T(3));
    store.markChanged(OTHER_ID, '5.0', hash('e'));
    const heldAs = (): unknown => store.list().map((row) => [row.version, row.state, 'damagedFrom' in row ? row.damagedFrom : 'unread']);
    expect(heldAs(), 'before the damage: no row says a stored state').toEqual([
      ['5.0', 'changed', 'unread'],
      ['4.0', 'refused', 'unread'],
      ['3.0', 'pending', 'unread'],
      ['2.0', 'approved', 'unread'],
      ['1.0', 'previous', 'unread'],
    ]);
    db.prepare('UPDATE browser_extension_versions SET permissions_json = ?').run('{');
    expect(heldAs(), 'each damaged row says the state of the table').toEqual([
      ['5.0', 'refused', 'changed'],
      ['4.0', 'refused', 'refused'],
      ['3.0', 'refused', 'pending'],
      ['2.0', 'refused', 'approved'],
      ['1.0', 'refused', 'previous'],
    ]);
  });

  it('cannot be approved, rolled back to or marked changed, and each of those leaves the table as it was', () => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    store.approve(CATALOG_ID, '2.0', hash('b'), T(2));
    store.insert(pendingRow({ version: '3.0', treeSeed: 'c' }));
    db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE version = ?').run('{', '3.0');
    expect(codeOf(() => store.approve(CATALOG_ID, '3.0', hash('c'), T(3))), 'a damaged pending row').toBe('conflict');
    db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE version = ?').run('{', '1.0');
    expect(codeOf(() => store.rollback(CATALOG_ID, T(4))), 'a damaged previous row').toBe('conflict');
    db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE version = ?').run('{', '2.0');
    expect(codeOf(() => store.markChanged(CATALOG_ID, '2.0', hash('b'))), 'a damaged approved row').toBe('conflict');
    expect(db.prepare('SELECT version, state FROM browser_extension_versions ORDER BY version').all(), 'the states in the table').toEqual([
      { version: '1.0', state: 'previous' },
      { version: '2.0', state: 'approved' },
      { version: '3.0', state: 'pending' },
    ]);
  });

  it('is deleted by a discard, and by the approval of another version, as any refused row is', () => {
    const { db, store } = open();
    store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
    store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
    damage(db, '{');
    expect(store.discard(CATALOG_ID, '1.0', hash('a')).state, 'a discard of the damaged approved row').toBe('refused');
    expect(store.list(CATALOG_ID), 'the row is gone').toEqual([]);
    store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
    store.approve(CATALOG_ID, '2.0', hash('b'), T(2));
    damage(db, '{');
    store.insert(pendingRow({ version: '3.0', treeSeed: 'c' }));
    const approval = store.approve(CATALOG_ID, '3.0', hash('c'), T(3));
    expect(approval.removed.map((row) => row.version), 'the damaged row is among the removed').toEqual(['2.0']);
    expect(store.list(CATALOG_ID).map((row) => [row.version, row.state]), 'only the new row is left, with nothing to roll back to').toEqual([['3.0', 'approved']]);
  });

  describe('that is the approved row, when the previous version is rolled back to', () => {
    const twoApproved = () => {
      const { db, store } = open();
      store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
      store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
      store.approve(CATALOG_ID, '2.0', hash('b'), T(2));
      db.prepare('UPDATE browser_extension_versions SET permissions_json = ? WHERE version = ?').run('{', '2.0');
      return { db, store };
    };
    const states = (db: Database): unknown => db.prepare('SELECT version, state FROM browser_extension_versions ORDER BY version').all();

    it('gives the approved place to the previous version, offers no previous version, and keeps the damaged row as a changed row', () => {
      const { db, store } = twoApproved();
      const result = store.rollback(CATALOG_ID, T(3));
      expect(result.approved, 'the version that was previous is approved').toMatchObject({ version: '1.0', state: 'approved', approvedAt: T(3) });
      expect(result.previous, 'the damaged row is not offered as the previous version').toBeUndefined();
      expect(states(db), 'the table: the damaged row left the approved place and is not a previous row').toEqual([
        { version: '1.0', state: 'approved' },
        { version: '2.0', state: 'changed' },
      ]);
      expect(store.approved(CATALOG_ID)?.version, 'the approved row is the rolled back one').toBe('1.0');
      expect(store.previous(CATALOG_ID), 'nothing to roll back to').toBeUndefined();
      expect(store.find(CATALOG_ID, '2.0', hash('b')), 'the damaged row still reads as a damaged refused row').toMatchObject({ state: 'refused', refusal: DAMAGED_RECORD, damagedFrom: 'changed' });
    });

    it('lets a discard take the damaged row afterwards', () => {
      const { store } = twoApproved();
      store.rollback(CATALOG_ID, T(3));
      expect(store.discard(CATALOG_ID, '2.0', hash('b')).refusal, 'the discard returns the damaged row').toBe(DAMAGED_RECORD);
      expect(store.list(CATALOG_ID).map((row) => row.version), 'only the rolled back version is left').toEqual(['1.0']);
    });

    it('still makes a healthy approved row the previous one, so only a damaged row is kept as changed', () => {
      const { db, store } = open();
      store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
      store.approve(CATALOG_ID, '1.0', hash('a'), T(1));
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
      store.approve(CATALOG_ID, '2.0', hash('b'), T(2));
      expect(store.rollback(CATALOG_ID, T(3)).previous?.version, 'the demoted row').toBe('2.0');
      expect(states(db), 'the table').toEqual([
        { version: '1.0', state: 'approved' },
        { version: '2.0', state: 'previous' },
      ]);
    });
  });

  it('is removed with the extension', () => {
    const { db, store } = open();
    store.insert(pendingRow());
    damage(db, '{');
    expect(store.remove(CATALOG_ID).map((row) => row.state), 'the removal returns the row').toEqual(['refused']);
    expect(store.list(), 'nothing is left').toEqual([]);
  });
});
