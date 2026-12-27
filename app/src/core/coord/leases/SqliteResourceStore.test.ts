import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore } from '../../store/Store';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { builtinDefinition } from '../builtins';
import { CoordError, DOCKER_DISK_LIMIT_MIB, type ResourceDefinition } from '../types';
import { migrateCoord, SqliteResourceStore, type ResourceStoreEvent } from './SqliteResourceStore';

const NOW = new Date('2026-12-06T09:00:00.000Z');

function setup() {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  migrateCoord(db);
  const make = () => new SqliteResourceStore(db, { homeDir: '/home/u', now: () => NOW, isFolder: (id) => tree.get(id)?.kind === 'folder' });
  const store = make();
  const events: ResourceStoreEvent[] = [];
  store.subscribe((event) => events.push(event));
  return { db, tree, store, make, events };
}

const desktop = { id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive' as const, advice: 'Acquire before pnpm e2e' };

describe('SqliteResourceStore (coordinates: coord_resources of migration 1)', () => {
  it('writes the built-ins that are on by default once, whichever service ran the migration first', () => {
    const h = setup();
    expect(h.store.list().map((definition) => definition.id), 'free disk and the app-started count').toEqual(['disk-home', 'app-agents']);
    expect(h.store.get('disk-home'), 'the built-in definition').toEqual(builtinDefinition('disk-home', '/home/u', 0));
    h.store.remove('app-agents');
    h.store.remove('disk-home');
    migrateCoord(h.db);
    expect(h.make().list(), 'built-ins switched off stay off, all of them').toEqual([]);
    expect(h.db.prepare('SELECT key, value FROM coord_meta').all(), 'the marker of the module').toEqual([{ key: 'builtins', value: '1' }]);
    expect(h.db.prepare("SELECT module FROM schema_versions WHERE module LIKE 'coord%'").all(), 'no row in the migration table').toEqual([{ module: 'coord' }]);
  });

  it('writes the built-ins at the next start when the first start ended before it wrote them', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    migrateCoord(db);
    const options = { homeDir: '/home/u', now: () => NOW, isFolder: (id: string) => tree.get(id)?.kind === 'folder' };
    db.exec("CREATE TRIGGER refuse_builtin BEFORE INSERT ON coord_resources WHEN NEW.id = 'app-agents' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    expect(() => new SqliteResourceStore(db, options), 'the first start is interrupted').toThrow(/interrupted/);
    expect(db.prepare('SELECT (SELECT COUNT(*) FROM coord_resources) AS n, (SELECT COUNT(*) FROM coord_meta) AS meta').get(), 'nothing written, no marker').toEqual({ n: 0, meta: 0 });
    db.exec('DROP TRIGGER refuse_builtin');
    expect(new SqliteResourceStore(db, options).list().map((definition) => definition.id), 'written at the next start').toEqual(['disk-home', 'app-agents']);
  });

  it('round-trips a definition through the table, with the defaults of the schema', () => {
    const h = setup();
    const created = h.store.define(desktop);
    const expected: ResourceDefinition = {
      id: 'e2e-desktop',
      title: 'E2E desktop',
      kind: 'exclusive',
      measure: { source: 'none' },
      advice: 'Acquire before pnpm e2e',
      defaultHoldMinutes: 30,
      maxHoldMinutes: 120,
      idleReleaseMinutes: 5,
      yieldGraceMinutes: 2,
      folderId: null,
      rank: 2,
      builtin: false,
      paused: false,
    };
    expect(created, 'the stored definition').toEqual(expected);
    expect(h.make().get('e2e-desktop'), 'read back by a new store').toEqual(expected);
    expect(h.db.prepare("SELECT created_by FROM coord_resources WHERE id = 'e2e-desktop'").get(), 'the user created it').toEqual({ created_by: 'user' });
    expect(h.events, 'announced').toEqual([{ type: 'changed', resourceId: 'e2e-desktop' }]);
  });

  it('refuses a definition the schema refuses, a taken id and a folder that is not one', () => {
    const h = setup();
    expect(() => h.store.define({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count' }), 'a counted resource without a capacity').toThrow(/capacity/);
    h.store.define(desktop);
    expect(() => h.store.define(desktop), 'a taken id').toThrow(CoordError);
    const leaf = h.tree.createLeaf({ titleSource: 'user', title: 'Leaf', parentId: null, surfaceType: 'note', surfaceId: 'n1' });
    expect(() => h.store.define({ ...desktop, id: 'phone', folderId: leaf.id }), 'a leaf is no folder').toThrow(/no folder/);
    const folder = h.tree.createFolder({ titleSource: 'user', title: 'P' });
    expect(h.store.define({ ...desktop, id: 'phone', folderId: folder.id }).folderId, 'a folder').toBe(folder.id);
    expect(() => h.store.update('phone', { folderId: leaf.id }), 'a change to a leaf').toThrow(/no folder/);
    expect(h.make().get('phone')?.folderId, 'the stored folder').toBe(folder.id);
  });

  it('changes a definition and checks the changed one as a whole', () => {
    const h = setup();
    h.store.define({ id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 2, maxAmount: 1 });
    const changed = h.store.update('runs', { capacity: 3, maxAmount: null, advice: 'one per run' });
    expect([changed.capacity, changed.maxAmount, changed.advice], 'capacity up, maximum cleared, advice set').toEqual([3, undefined, 'one per run']);
    expect(() => h.store.update('runs', { defaultHoldMinutes: 200 }), 'a default above the maximum').toThrow(/default hold/);
    expect(h.store.get('runs')?.capacity, 'a refused change changes nothing').toBe(3);
    expect(() => h.store.update('nope', { title: 'x' }), 'an unknown resource').toThrow(/no resource/);
  });

  it('lets a built-in change its floor and keep its measure source', () => {
    const h = setup();
    expect(h.store.update('disk-home', { measure: { source: 'disk', folder: '/home/u', floorMiB: 1024 } }).measure, 'the floor').toEqual({ source: 'disk', folder: '/home/u', floorMiB: 1024 });
    expect(() => h.store.update('disk-home', { measure: { source: 'none' } }), 'another source').toThrow(/keeps its measure/);
    expect(() => h.store.update('app-agents', { capacity: 2 }), 'a measured built-in has no capacity').toThrow(/capacity/);
    expect(() => h.store.update('disk-home', { title: 'My disk' }), 'a built-in keeps its title').toThrow(/keeps its title/);
    expect(() => h.store.update('disk-home', { defaultHoldMinutes: 90, maxHoldMinutes: 60 }), 'a default above the maximum').toThrow(CoordError);
  });

  it('turns a built-in that is off back on, with its built-in kind and measure and the limit of the user', () => {
    const h = setup();
    const docker = h.store.define({ id: 'docker-disk', title: 'Mine', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 80_000 } });
    expect([docker.builtin, docker.title, docker.measure], 'built in, with the user limit').toEqual([true, 'Docker disk', { source: 'docker-disk', limitMiB: 80_000 }]);
    h.store.remove('docker-disk');
    const defaults = h.store.define({ id: 'docker-disk', title: 'Docker', kind: 'counted', unit: 'MiB', capacity: 5 });
    expect([defaults.measure, defaults.capacity], 'a measure of another source and a capacity are not used').toEqual([{ source: 'docker-disk', limitMiB: DOCKER_DISK_LIMIT_MIB }, undefined]);
  });

  it('announces a removal in the same call, also of a built-in, which is switched off', () => {
    const h = setup();
    h.store.remove('disk-home');
    expect(h.events, 'removed').toEqual([{ type: 'removed', resourceId: 'disk-home' }]);
    expect(h.store.get('disk-home'), 'gone from the list').toBeUndefined();
  });

  it('orders the named resources first and keeps the order of the rest', () => {
    const h = setup();
    h.store.define(desktop);
    h.store.define({ ...desktop, id: 'phone' });
    expect(h.store.reorder(['phone', 'disk-home']).map((definition) => [definition.id, definition.rank]), 'the new ranks').toEqual([
      ['phone', 0],
      ['disk-home', 1],
      ['app-agents', 2],
      ['e2e-desktop', 3],
    ]);
    expect(h.make().list().map((definition) => definition.id), 'stored').toEqual(['phone', 'disk-home', 'app-agents', 'e2e-desktop']);
    expect(() => h.store.reorder(['nope']), 'an unknown id').toThrow(/no resource/);
  });

  it('keeps the old order when a new rank cannot be written', () => {
    const h = setup();
    h.db.exec("CREATE TRIGGER refuse_rank BEFORE UPDATE OF rank ON coord_resources WHEN NEW.rank = 1 BEGIN SELECT RAISE(ABORT, 'rank refused'); END");
    expect(() => h.store.reorder(['app-agents']), 'the write fails').toThrow(/rank refused/);
    expect(h.make().list().map((definition) => [definition.id, definition.rank]), 'the stored order, rolled back').toEqual([
      ['disk-home', 0],
      ['app-agents', 1],
    ]);
  });

  describe('a stored measure that cannot be read', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each(['null', '[]', '{"source":"gpu","limitMiB":5}', '{"source":"disk","folder":"/home/u"}'])('leaves out the row that holds %s, with one warning, and lists the others', (measure) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const h = setup();
      h.store.define(desktop);
      h.db.prepare("UPDATE coord_resources SET measure = ? WHERE id = 'disk-home'").run(measure);
      const store = h.make();
      expect(store.list().map((definition) => definition.id), 'the start lists the readable rows').toEqual(['app-agents', 'e2e-desktop']);
      store.reload();
      expect(warn.mock.calls, 'one warning, which names the row').toEqual([[expect.stringContaining('disk-home')]]);
      expect(h.db.prepare("SELECT measure FROM coord_resources WHERE id = 'disk-home'").get(), 'the row stays as it is').toEqual({ measure });
    });

    it('gives its id to a new definition', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const h = setup();
      h.db.exec("UPDATE coord_resources SET measure = 'null', paused = 1 WHERE id = 'disk-home'");
      const store = h.make();
      const { rank: _rank, builtin: _builtin, paused: _paused, ...defaults } = builtinDefinition('disk-home', '/home/u', 0);
      expect(store.define(defaults), 'the built-in is on again').toEqual(builtinDefinition('disk-home', '/home/u', 2));
      expect(h.make().list().map((definition) => definition.id), 'stored once').toEqual(['app-agents', 'disk-home']);
    });

    it('stays in the table when the new definition of its id cannot be written, and gives its id to the next one', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const h = setup();
      h.store.define(desktop);
      h.db.exec("UPDATE coord_resources SET measure = 'null' WHERE id = 'e2e-desktop'");
      const store = h.make();
      h.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON coord_resources BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      expect(() => store.define(desktop), 'the write fails').toThrow(/disk full/);
      expect(h.db.prepare("SELECT measure FROM coord_resources WHERE id = 'e2e-desktop'").get(), 'the row stays').toEqual({ measure: 'null' });
      h.db.exec('DROP TRIGGER refuse');
      expect(store.define(desktop).id, 'the next try').toBe('e2e-desktop');
    });

    it('keeps a listed resource, on which leases can stand, when its row turns unreadable while the app runs', () => {
      const h = setup();
      h.db.exec("UPDATE coord_resources SET measure = 'null' WHERE id = 'disk-home'");
      h.store.reload();
      expect(h.events, 'no removal, which would end its leases').toEqual([]);
      expect(h.store.get('disk-home'), 'its definition').toEqual(builtinDefinition('disk-home', '/home/u', 0));
    });

    it('lets the readable rows be ordered again and again', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const h = setup();
      h.store.define(desktop);
      h.db.exec("UPDATE coord_resources SET measure = 'null' WHERE id = 'app-agents'");
      const store = h.make();
      const events: ResourceStoreEvent[] = [];
      store.subscribe((event) => events.push(event));
      for (const first of ['e2e-desktop', 'disk-home', 'e2e-desktop']) expect(store.reorder([first])[0]?.id, 'the named one is first').toBe(first);
      expect(events.map((event) => event.resourceId), 'the listed resources are announced').toEqual(['e2e-desktop', 'disk-home', 'disk-home', 'e2e-desktop', 'e2e-desktop', 'disk-home']);
      expect(h.db.prepare('SELECT id FROM coord_resources ORDER BY rank').all(), 'every row has a rank').toEqual([{ id: 'e2e-desktop' }, { id: 'disk-home' }, { id: 'app-agents' }]);
    });
  });

  it('stores a pause', () => {
    const h = setup();
    expect(h.store.setPaused('disk-home', true).paused, 'paused').toBe(true);
    expect(h.make().get('disk-home')?.paused, 'stored').toBe(true);
  });

  it('announces the resources a removed folder took with it when it reads the rows again', () => {
    const h = setup();
    const folder = h.tree.createFolder({ titleSource: 'user', title: 'P' });
    h.store.define({ ...desktop, folderId: folder.id });
    h.events.length = 0;
    h.tree.remove(folder.id);
    h.store.reload();
    expect(h.events, 'the cascade of the folder').toEqual([{ type: 'removed', resourceId: 'e2e-desktop' }]);
  });
});

it.each(['seed', 'reorder'])('preserves automatic rollback errors during %s', (operation) => {
  const h = setup();
  if (operation === 'seed') h.db.exec("DELETE FROM coord_meta; DELETE FROM coord_resources; CREATE TRIGGER fail_seed BEFORE INSERT ON coord_resources BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END");
  else h.db.exec("CREATE TRIGGER fail_reorder BEFORE UPDATE ON coord_resources BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END");
  expect(() => operation === 'seed' ? h.make() : h.store.reorder([]), 'the storage error survives automatic rollback').toThrow('disk full');
  h.db.close();
});