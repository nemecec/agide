import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExtensionError, type ExtensionId, type ExtensionStore, type NewExtensionVersion, type NewPendingVersion } from './types';

export interface ExtensionStoreHarness {
  readonly store: ExtensionStore;
  close(): Promise<void> | void;
}

export const CATALOG_ID = 'nngceckbapebfimnlniiiahkandclblb';
export const OTHER_ID = 'ponmlkjihgfedcbaponmlkjihgfedcba';

const T = (minute: number): string => `2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`;
const hash = (seed: string): string => seed.repeat(64).slice(0, 64);

/** A row for a Chrome import. `treeSeed` is one hex character that makes the tree hash. */
export function pendingRow(overrides: Partial<NewExtensionVersion> & { readonly treeSeed?: string } = {}): NewExtensionVersion {
  const { treeSeed = 'a', ...rest } = overrides;
  const version = rest.version ?? '2026.10.2';
  return {
    extensionId: CATALOG_ID,
    version,
    name: 'Bitwarden Password Manager',
    dir: `browser-extensions/${CATALOG_ID}/${version}-${hash(treeSeed).slice(0, 12)}`,
    source: { kind: 'chrome_profile', profile: 'Default', writtenAt: T(0) },
    treeHash: hash(treeSeed),
    manifestSha256: hash('b'),
    permissions: {
      manifestVersion: 3,
      name: 'Bitwarden Password Manager',
      version,
      key: 'a2V5',
      permissions: ['storage', 'tabs'],
      optionalPermissions: ['nativeMessaging'],
      hostPermissions: ['https://*/*'],
      contentScriptMatches: ['https://*/*'],
      webAccessible: [{ resources: ['overlay/*.html'], matches: ['https://*/*'], useDynamicUrl: true }],
      commands: ['_execute_action'],
      popup: 'popup/index.html',
    },
    verification: 'webstore_signature',
    bytes: 58_000_000,
    importedAt: T(1),
    ...rest,
    state: rest.state ?? 'pending',
  } as NewExtensionVersion;
}

const newPendingRow = (overrides: Partial<NewPendingVersion> & { readonly treeSeed?: string } = {}): NewPendingVersion => pendingRow({ ...overrides, state: 'pending' } as Partial<NewExtensionVersion>) as NewPendingVersion;

export const refusedRow = (overrides: Partial<NewExtensionVersion> & { readonly treeSeed?: string } = {}): NewExtensionVersion =>
  pendingRow({ state: 'refused', refusal: 'The extension requires the permission nativeMessaging, which Agide does not allow.', ...overrides } as Partial<NewExtensionVersion>);

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ExtensionError) return error.code;
    throw error;
  }
  return undefined;
}

/** Behaviour every `ExtensionStore` shows. */
export function describeExtensionStoreContract(name: string, setup: () => Promise<ExtensionStoreHarness> | ExtensionStoreHarness): void {
  describe(`${name} (ExtensionStore contract)`, () => {
    let h: ExtensionStoreHarness;
    let store: ExtensionStore;
    beforeEach(async () => {
      h = await setup();
      store = h.store;
    });
    afterEach(async () => {
      await h.close();
    });

    /** A pending row approved at `minute`; returns the version row. */
    const approve = (version: string, seed: string, minute: number, id: ExtensionId = CATALOG_ID) => {
      store.insert(pendingRow({ extensionId: id, version, treeSeed: seed }));
      return store.approve(id, version, hash(seed), T(minute));
    };

    it('stores a pending row and reads back every field', () => {
      const row = pendingRow();
      const stored = store.insert(row);
      expect(stored, 'the stored row').toEqual({ ...row, state: 'pending' });
      expect(store.find(CATALOG_ID, '2026.10.2', hash('a')), 'by its key').toEqual(stored);
      expect(store.pending(CATALOG_ID), 'as the pending row').toEqual(stored);
      expect(store.approved(CATALOG_ID), 'not approved').toBeUndefined();
      expect(store.previous(CATALOG_ID), 'no previous').toBeUndefined();
      expect(store.find(CATALOG_ID, '2026.10.2', hash('c')), 'another tree hash').toBeUndefined();
    });

    it('stores the source of a profile import of each browser and of a directory import as they were given', () => {
      const profile = pendingRow({ version: '2.0', treeSeed: 'd', source: { kind: 'chrome_profile', profile: 'Profile 2', writtenAt: T(2) } });
      const directory = pendingRow({ extensionId: OTHER_ID, version: '3.0', treeSeed: 'f', source: { kind: 'directory' }, verification: 'none' });
      expect(store.insert(profile).source, 'a Chrome import').toEqual({ kind: 'chrome_profile', profile: 'Profile 2', writtenAt: T(2) });
      expect(store.insert(directory).source, 'a directory').toEqual({ kind: 'directory' });
      store.insert(refusedRow({ version: '2.1', treeSeed: 'g', source: { kind: 'ardia_profile', profile: 'Profile 3', writtenAt: T(3) } }));
      expect(store.list(CATALOG_ID).find((row) => row.version === '2.1')?.source, 'an Ardia import, read back').toEqual({ kind: 'ardia_profile', profile: 'Profile 3', writtenAt: T(3) });
      expect(store.pending(CATALOG_ID)?.source, 'the Chrome import, read back').toEqual({ kind: 'chrome_profile', profile: 'Profile 2', writtenAt: T(2) });
    });

    it('stores a refused row with its reason and lets it stand beside a pending row', () => {
      const refused = store.insert(refusedRow({ treeSeed: 'c' }));
      expect(refused.state, 'a refused row').toBe('refused');
      expect(refused.refusal, 'with the reason').toContain('nativeMessaging');
      expect(() => store.insert(pendingRow({ version: '2026.10.3', treeSeed: 'd' })), 'a pending row beside it').not.toThrow();
      expect(store.pending(CATALOG_ID)?.version, 'the pending row is not the refused one').toBe('2026.10.3');
    });

    it('refuses a second pending row of an extension and the same key twice, with a conflict', () => {
      store.insert(pendingRow());
      expect(code(() => store.insert(pendingRow({ version: '2026.10.3', treeSeed: 'c' }))), 'a second pending row').toBe('conflict');
      expect(code(() => store.insert(pendingRow())), 'the same key').toBe('conflict');
      expect(() => store.insert(pendingRow({ extensionId: OTHER_ID })), 'a pending row of another extension').not.toThrow();
      expect(store.list(CATALOG_ID), 'the refused inserts left nothing').toHaveLength(1);
    });

    it('refuses the same key twice for a refused row as well, with a conflict', () => {
      store.insert(refusedRow({ treeSeed: 'c' }));
      expect(code(() => store.insert(refusedRow({ treeSeed: 'c' }))), 'the same refused key').toBe('conflict');
      expect(() => store.insert(refusedRow({ treeSeed: 'd' })), 'a refused row of another tree').not.toThrow();
      expect(store.list(CATALOG_ID), 'the refused insert left nothing').toHaveLength(2);
    });

    it('lists the newest import first, for one extension or for all', () => {
      store.insert(pendingRow({ version: '1.0', treeSeed: 'a', importedAt: T(1), state: 'refused', refusal: 'x' } as Partial<NewExtensionVersion>));
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b', importedAt: T(3), state: 'refused', refusal: 'x' } as Partial<NewExtensionVersion>));
      store.insert(pendingRow({ extensionId: OTHER_ID, version: '9.0', treeSeed: 'c', importedAt: T(2) }));
      expect(store.list(CATALOG_ID).map((row) => row.version), 'one extension').toEqual(['2.0', '1.0']);
      expect(store.list().map((row) => row.version), 'all extensions').toEqual(['2.0', '9.0', '1.0']);
      expect(store.list('p'.repeat(32)), 'an extension with no rows').toEqual([]);
    });

    it('lists rows imported at the same time with the later insert first', () => {
      for (const [version, treeSeed] of [['1.0', 'a'], ['2.0', 'b'], ['3.0', 'c']] as const) {
        store.insert(pendingRow({ version, treeSeed, importedAt: T(1), state: 'refused', refusal: 'x' } as Partial<NewExtensionVersion>));
      }
      expect(store.list(CATALOG_ID).map((row) => row.version), 'rows of one time').toEqual(['3.0', '2.0', '1.0']);
    });

    it('approves the pending row: it becomes approved with the time, and the pending slot is free again', () => {
      const result = approve('2026.10.2', 'a', 5);
      expect(result.approved, 'the approved row').toMatchObject({ state: 'approved', approvedAt: T(5), version: '2026.10.2' });
      expect(result.previous, 'nothing was approved before').toBeUndefined();
      expect(result.removed, 'nothing to remove').toEqual([]);
      expect(store.approved(CATALOG_ID)?.treeHash, 'the approved row is found').toBe(hash('a'));
      expect(store.pending(CATALOG_ID), 'no pending row').toBeUndefined();
      expect(() => store.insert(pendingRow({ version: '2026.10.3', treeSeed: 'b' })), 'a new pending row can come').not.toThrow();
    });

    it('moves the approved row to previous at the next approval and drops the one before it', () => {
      approve('1.0', 'a', 1);
      const second = approve('2.0', 'b', 2);
      expect(second.previous, 'the first becomes previous').toMatchObject({ version: '1.0', state: 'previous', approvedAt: T(1) });
      expect(second.removed, 'nothing was dropped yet').toEqual([]);
      const third = approve('3.0', 'c', 3);
      expect(third.previous?.version, 'the second becomes previous').toBe('2.0');
      expect(third.removed.map((row) => row.version), 'the first is dropped, with its folder to delete').toEqual(['1.0']);
      expect(store.list(CATALOG_ID).map((row) => [row.version, row.state]).sort(), 'one approved, one previous').toEqual([['2.0', 'previous'], ['3.0', 'approved']]);
    });

    it('drops refused and changed rows of the extension when it approves a newer version', () => {
      approve('1.0', 'a', 1);
      store.insert(refusedRow({ version: '1.5', treeSeed: 'c' }));
      store.markChanged(CATALOG_ID, '1.0', hash('a'));
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
      const result = store.approve(CATALOG_ID, '2.0', hash('b'), T(4));
      expect(result.removed.map((row) => row.state).sort(), 'the refused and the changed rows').toEqual(['changed', 'refused']);
      expect(store.list(CATALOG_ID).map((row) => row.state), 'only the approved row is left').toEqual(['approved']);
    });

    it('leaves another extension\'s rows alone when it approves', () => {
      approve('1.0', 'a', 1, OTHER_ID);
      approve('1.0', 'a', 2);
      approve('2.0', 'b', 3);
      expect(store.approved(OTHER_ID)?.version, 'the other extension keeps its approved row').toBe('1.0');
      expect(store.previous(OTHER_ID), 'and has no previous').toBeUndefined();
    });

    it('refuses to approve a row that is not pending or whose tree hash is not the pending one', () => {
      store.insert(pendingRow());
      expect(code(() => store.approve(CATALOG_ID, '2026.10.2', hash('c'), T(5))), 'another tree hash').toBe('not_found');
      expect(code(() => store.approve(CATALOG_ID, '9.9', hash('a'), T(5))), 'another version').toBe('not_found');
      expect(code(() => store.approve(OTHER_ID, '2026.10.2', hash('a'), T(5))), 'another extension').toBe('not_found');
      store.insert(refusedRow({ version: '1.0', treeSeed: 'd' }));
      expect(code(() => store.approve(CATALOG_ID, '1.0', hash('d'), T(5))), 'a refused row').toBe('conflict');
      approve('0.1', 'e', 6, OTHER_ID);
      expect(code(() => store.approve(OTHER_ID, '0.1', hash('e'), T(7))), 'an approved row').toBe('conflict');
      expect(store.pending(CATALOG_ID)?.state, 'the pending row is unchanged').toBe('pending');
    });

    it('rolls back by swapping the approved row and the previous row', () => {
      approve('1.0', 'a', 1);
      approve('2.0', 'b', 2);
      const rolled = store.rollback(CATALOG_ID, T(9));
      expect(rolled.approved, 'the previous row is approved again').toMatchObject({ version: '1.0', state: 'approved', approvedAt: T(9) });
      expect(rolled.previous, 'the row that was approved is previous').toMatchObject({ version: '2.0', state: 'previous', approvedAt: T(2) });
      expect(store.approved(CATALOG_ID)?.version, 'the store agrees').toBe('1.0');
      expect(store.previous(CATALOG_ID)?.version, 'and keeps the other for rolling forward').toBe('2.0');
    });

    it('rolls back from a changed copy to the previous version and leaves no previous row', () => {
      approve('1.0', 'a', 1);
      approve('2.0', 'b', 2);
      store.markChanged(CATALOG_ID, '2.0', hash('b'));
      const rolled = store.rollback(CATALOG_ID, T(9));
      expect(rolled.approved.version, 'the previous row is approved').toBe('1.0');
      expect(rolled.previous, 'nothing was approved to demote').toBeUndefined();
      expect(store.previous(CATALOG_ID), 'no previous row now').toBeUndefined();
      expect(store.list(CATALOG_ID).map((row) => [row.version, row.state]).sort(), 'the changed row stays for the user to discard').toEqual([['1.0', 'approved'], ['2.0', 'changed']]);
    });

    it('refuses a rollback without a previous row and a rollback of an unknown extension', () => {
      approve('1.0', 'a', 1);
      expect(code(() => store.rollback(CATALOG_ID, T(2))), 'no previous row').toBe('conflict');
      expect(code(() => store.rollback(OTHER_ID, T(2))), 'no rows at all').toBe('not_found');
    });

    it('discards a pending, refused or changed row and returns it, and refuses an approved or previous row', () => {
      approve('1.0', 'a', 1);
      approve('2.0', 'b', 2);
      store.insert(pendingRow({ version: '3.0', treeSeed: 'c' }));
      store.insert(refusedRow({ version: '3.5', treeSeed: 'd' }));
      expect(store.discard(CATALOG_ID, '3.0', hash('c')), 'the pending row').toMatchObject({ version: '3.0', state: 'pending' });
      expect(store.discard(CATALOG_ID, '3.5', hash('d')), 'the refused row').toMatchObject({ version: '3.5', state: 'refused' });
      expect(code(() => store.discard(CATALOG_ID, '2.0', hash('b'))), 'the approved row').toBe('conflict');
      expect(code(() => store.discard(CATALOG_ID, '1.0', hash('a'))), 'the previous row').toBe('conflict');
      expect(code(() => store.discard(CATALOG_ID, '3.0', hash('c'))), 'a row that is gone').toBe('not_found');
      store.markChanged(CATALOG_ID, '2.0', hash('b'));
      expect(store.discard(CATALOG_ID, '2.0', hash('b')).state, 'the changed row').toBe('changed');
      expect(store.pending(CATALOG_ID), 'the pending slot is free after a discard').toBeUndefined();
    });

    it('marks the approved row changed, so no approved row is left, and refuses the other states', () => {
      approve('1.0', 'a', 1);
      expect(store.markChanged(CATALOG_ID, '1.0', hash('a')), 'the row').toMatchObject({ state: 'changed', approvedAt: T(1) });
      expect(store.approved(CATALOG_ID), 'no approved row').toBeUndefined();
      expect(code(() => store.markChanged(CATALOG_ID, '1.0', hash('a'))), 'a row that is already changed').toBe('conflict');
      expect(code(() => store.markChanged(CATALOG_ID, '1.0', hash('c'))), 'another tree hash').toBe('not_found');
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
      expect(code(() => store.markChanged(CATALOG_ID, '2.0', hash('b'))), 'a pending row').toBe('conflict');
    });

    it('lets a changed copy be imported again and approved in its place', () => {
      approve('1.0', 'a', 1);
      store.markChanged(CATALOG_ID, '1.0', hash('a'));
      store.discard(CATALOG_ID, '1.0', hash('a'));
      store.insert(pendingRow({ version: '1.0', treeSeed: 'a' }));
      expect(store.approve(CATALOG_ID, '1.0', hash('a'), T(8)).approved.state, 'approved again').toBe('approved');
    });

    it('removes every row and blocked host of one extension and returns its rows', () => {
      approve('1.0', 'a', 1);
      approve('2.0', 'b', 2);
      approve('1.0', 'a', 3, OTHER_ID);
      store.recordBlocked(CATALOG_ID, 'web', 'a.example', T(4));
      store.recordBlocked(OTHER_ID, 'web', 'b.example', T(4));
      expect(store.remove(CATALOG_ID).map((row) => row.version).sort(), 'the rows that went').toEqual(['1.0', '2.0']);
      expect(store.list(CATALOG_ID), 'no rows').toEqual([]);
      expect(store.blocked(CATALOG_ID), 'no blocked hosts').toEqual([]);
      expect(store.list(OTHER_ID), 'the other extension is untouched').toHaveLength(1);
      expect(store.blocked(OTHER_ID), 'and so are its blocked hosts').toHaveLength(1);
      expect(store.remove(CATALOG_ID), 'removing again').toEqual([]);
    });

    it('counts a blocked request per extension, service and host, and keeps the first time', () => {
      expect(store.recordBlocked(CATALOG_ID, 'web', 'evil.example', T(1)), 'the first request').toEqual({ extensionId: CATALOG_ID, service: 'web', host: 'evil.example', count: 1, firstAt: T(1), lastAt: T(1) });
      expect(store.recordBlocked(CATALOG_ID, 'web', 'evil.example', T(5)), 'the second request').toMatchObject({ count: 2, firstAt: T(1), lastAt: T(5) });
      store.recordBlocked(CATALOG_ID, 'github', 'evil.example', T(2));
      store.recordBlocked(CATALOG_ID, 'web', 'other.example', T(3));
      store.recordBlocked(OTHER_ID, 'web', 'evil.example', T(4));
      expect(store.blocked(CATALOG_ID).map((row) => [row.service, row.host, row.count]), 'a row per service and host, the latest first').toEqual([
        ['web', 'evil.example', 2],
        ['web', 'other.example', 1],
        ['github', 'evil.example', 1],
      ]);
      expect(store.blocked().map((row) => row.extensionId), 'all extensions').toHaveLength(4);
    });

    it('stores a host and nothing else', () => {
      store.recordBlocked(CATALOG_ID, 'web', 'evil.example', T(1));
      expect(Object.keys(store.blocked()[0] ?? {}).sort(), 'the columns of a blocked host').toEqual(['count', 'extensionId', 'firstAt', 'host', 'lastAt', 'service']);
    });

    it('clears one blocked host and says whether it was there', () => {
      store.recordBlocked(CATALOG_ID, 'web', 'evil.example', T(1));
      store.recordBlocked(CATALOG_ID, 'github', 'evil.example', T(1));
      expect(store.clearBlocked(CATALOG_ID, 'web', 'evil.example'), 'a row that exists').toBe(true);
      expect(store.clearBlocked(CATALOG_ID, 'web', 'evil.example'), 'a row that is gone').toBe(false);
      expect(store.blocked(CATALOG_ID).map((row) => row.service), 'the other service stays').toEqual(['github']);
      expect(store.recordBlocked(CATALOG_ID, 'web', 'evil.example', T(9)).count, 'counting starts again').toBe(1);
    });

    it('removes blocked hosts last seen before a time and keeps the others', () => {
      store.recordBlocked(CATALOG_ID, 'web', 'old.example', T(1));
      store.recordBlocked(CATALOG_ID, 'web', 'edge.example', T(10));
      store.recordBlocked(CATALOG_ID, 'web', 'new.example', T(20));
      store.recordBlocked(CATALOG_ID, 'web', 'old.example', T(30));
      expect(store.pruneBlocked(T(10)), 'rows strictly older than the time').toBe(0);
      expect(store.pruneBlocked(T(15)), 'the row last seen at minute 10').toBe(1);
      expect(store.blocked().map((row) => row.host).sort(), 'what stays').toEqual(['new.example', 'old.example']);
    });

    it('replaces the pending row of the extension with a new one, returns the row that went, and leaves every other row alone', () => {
      approve('1.0', 'a', 1);
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
      store.insert(pendingRow({ extensionId: OTHER_ID, version: '2.0', treeSeed: 'c' }));
      store.insert(refusedRow({ version: '9.0', treeSeed: 'e' }));
      const result = store.replacePending(newPendingRow({ version: '3.0', treeSeed: 'd' }));
      expect(result.row, 'the new row as the store holds it').toEqual(store.find(CATALOG_ID, '3.0', hash('d')));
      expect(result.row.state, 'the new row waits for approval').toBe('pending');
      expect(result.replaced, 'the row that went').toMatchObject({ version: '2.0', treeHash: hash('b'), state: 'pending' });
      expect(store.pending(CATALOG_ID)?.version, 'the new row is the pending row').toBe('3.0');
      expect(store.find(CATALOG_ID, '2.0', hash('b')), 'the earlier pending row is gone').toBeUndefined();
      expect(store.approved(CATALOG_ID)?.version, 'the approved row stays').toBe('1.0');
      expect(store.pending(OTHER_ID)?.version, 'the pending row of another extension stays').toBe('2.0');
      expect(store.find(CATALOG_ID, '9.0', hash('e'))?.state, 'a refused row stays').toBe('refused');
    });

    it('inserts the new row and replaces nothing when the extension has no pending row', () => {
      approve('1.0', 'a', 1);
      const result = store.replacePending(newPendingRow({ version: '2.0', treeSeed: 'b' }));
      expect(result.replaced, 'nothing went').toBeUndefined();
      expect(store.pending(CATALOG_ID)?.version, 'the new row is pending').toBe('2.0');
      expect(store.approved(CATALOG_ID)?.version, 'the approved row stays').toBe('1.0');
    });

    it('replaces a pending row with a row of the same key, so the row that went and the new row share it', () => {
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b', importedAt: T(1) }));
      const result = store.replacePending(newPendingRow({ version: '2.0', treeSeed: 'b', importedAt: T(5) }));
      expect(result.replaced?.importedAt, 'the row that went').toBe(T(1));
      expect(result.row.importedAt, 'the new row').toBe(T(5));
      expect(store.list(CATALOG_ID), 'one row').toHaveLength(1);
    });

    it('keeps the pending row that was there, and every other row, when the new row has the key of a row that is recorded', () => {
      approve('1.0', 'a', 1);
      store.insert(pendingRow({ version: '2.0', treeSeed: 'b' }));
      store.insert(refusedRow({ version: '9.0', treeSeed: 'e' }));
      const before = store.list();
      expect(code(() => store.replacePending(newPendingRow({ version: '1.0', treeSeed: 'a' }))), 'the key of the approved row').toBe('conflict');
      expect(code(() => store.replacePending(newPendingRow({ version: '9.0', treeSeed: 'e' }))), 'the key of the refused row').toBe('conflict');
      expect(store.list(), 'nothing changed').toEqual(before);
      expect(store.pending(CATALOG_ID)?.version, 'the pending row that was there stays pending').toBe('2.0');
    });

    it('keeps a copy of the row it was given, so changing that row later changes nothing in the store', () => {
      const row = pendingRow();
      store.insert(row);
      (row.permissions.permissions as string[]).push('debugger');
      expect(store.pending(CATALOG_ID)?.permissions.permissions, 'the permission list').toEqual(['storage', 'tabs']);
    });

    it('hands out copies from every read and every result that names a row it keeps, so a caller cannot change what the store holds', () => {
      approve('1.0', 'a', 1);
      const second = approve('2.0', 'b', 2);
      const inserted = store.insert(pendingRow({ version: '3.0', treeSeed: 'c' }));
      const untouched = (what: string): void => {
        for (const row of store.list()) expect(row.permissions.permissions, `${what}: the permission list of ${row.version}`).toEqual(['storage', 'tabs']);
      };
      const spoil = (what: string, row: { readonly permissions: { readonly permissions: readonly string[]; readonly webAccessible: readonly { readonly resources: readonly string[] }[] } } | undefined): void => {
        expect(row, `${what} gives a row`).toBeDefined();
        (row!.permissions.permissions as string[]).push('debugger');
        (row!.permissions.webAccessible[0]!.resources as string[]).push('x');
        untouched(what);
      };
      spoil('the row that insert() returns', inserted);
      spoil('approved()', store.approved(CATALOG_ID));
      spoil('previous()', store.previous(CATALOG_ID));
      spoil('pending()', store.pending(CATALOG_ID));
      spoil('find()', store.find(CATALOG_ID, '3.0', hash('c')));
      spoil('list()', store.list()[0]);
      spoil('the approved row of approve()', second.approved);
      spoil('the previous row of approve()', second.previous);
      spoil('the approved row of rollback()', store.rollback(CATALOG_ID, T(3)).approved);
      spoil('the previous row of rollback()', store.rollback(CATALOG_ID, T(4)).previous);
      spoil('markChanged()', store.markChanged(CATALOG_ID, '2.0', hash('b')));
      expect(store.find(CATALOG_ID, '3.0', hash('c'))?.permissions.webAccessible[0]?.resources, 'the resource list').toEqual(['overlay/*.html']);
      const replaced = store.replacePending(newPendingRow({ version: '4.0', treeSeed: 'd' }));
      spoil('the new row of replacePending()', replaced.row);
      spoil('the row that replacePending() replaced', replaced.replaced);
    });
  });
}
