import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore } from '../store/index';
import { describeObservationServiceContract } from './observationServiceContract';
import { SqliteObservationService, SqliteTabStore } from './SqliteBrowserStore';
import { TabCatalog } from './TabCatalog';

describeObservationServiceContract('SqliteObservationService', (now) => new SqliteObservationService(openStore(':memory:'), now));

const ui = { kind: 'ui' } as const;
afterEach(() => void vi.restoreAllMocks());

describe('SqliteObservationService storage', () => {
  it('keeps the switch of a surface across a restart and drops it when the surface is forgotten', () => {
    const db = openStore(':memory:');
    const first = new SqliteObservationService(db);
    first.register('s1', 'github');
    first.setMode('s1', 'live', ui);
    const second = new SqliteObservationService(db);
    second.register('s1', 'github');
    expect(second.mode('s1'), 'switch after restart').toBe('live');
    second.forget('s1');
    second.register('s1', 'github');
    expect(second.mode('s1'), 'default again after forget').toBe('on-demand');
  });

  it('stores origin, outcome and size and no content columns', () => {
    const db = openStore(':memory:');
    new SqliteObservationService(db);
    const columns = (db.prepare("PRAGMA table_info('observation_log')").all() as { name: string }[]).map((column) => column.name);
    expect(columns, 'log columns').toEqual(['id', 'at', 'session_id', 'folder_id', 'node_id', 'kind', 'origin', 'bytes', 'outcome']);
  });
});

describe('tab catalog on SQLite', () => {
  it('restores tab states and never reuses a number after the tab is removed and the app restarts', () => {
    const db = openStore(':memory:');
    const catalog = new TabCatalog(new SqliteTabStore(db));
    const a = catalog.add({ leafId: 'l1', surfaceId: 's1', service: 'web', url: 'https://a.example/', title: 'A', observe: 'on-demand', createdBy: 'user' });
    const b = catalog.add({ leafId: 'l2', surfaceId: 's2', service: 'github', url: 'https://github.com/', title: 'B', observe: 'on-demand', createdBy: 'sess' });
    expect(catalog.bySurface('s1')?.leafId).toBe('l1');
    expect(catalog.bySurface('s2')?.leafId).toBe('l2');
    expect(catalog.bySurface('missing')).toBeUndefined();
    catalog.update('l1', { url: 'https://a.example/next', title: 'A2' });
    catalog.remove('l2');
    const restarted = new TabCatalog(new SqliteTabStore(db));
    expect(restarted.get('l1')?.state, 'state restored').toMatchObject({ url: 'https://a.example/next', title: 'A2', tabNumber: a.state.tabNumber });
    expect(restarted.get('l2'), 'removed tab stays removed').toBeUndefined();
    const c = restarted.add({ leafId: 'l3', surfaceId: 's3', service: 'web', url: 'about:blank', title: 'C', observe: 'on-demand', createdBy: 'user' });
    expect(c.state.tabNumber, 'a removed number is not reused').toBeGreaterThan(b.state.tabNumber);
    expect(restarted.byNumber(a.state.tabNumber)?.leafId, 'lookup by number').toBe('l1');
  });

  describe('after damage of what is stored', () => {
    const tab = (leafId: string) => ({ leafId, surfaceId: `surface-${leafId}`, service: 'web', url: `https://${leafId}.example/`, title: leafId, observe: 'on-demand', createdBy: 'user' }) as const;
    /** Two stored tabs, `bad` with number 1 and `good` with number 2. */
    const stored = () => {
      const db = openStore(':memory:');
      const catalog = new TabCatalog(new SqliteTabStore(db));
      catalog.add(tab('bad'));
      catalog.add(tab('good'));
      return { db, warn: vi.spyOn(console, 'warn').mockImplementation(() => {}) };
    };
    const stateOf = (db: ReturnType<typeof openStore>) => (db.prepare("SELECT state FROM browser_tabs WHERE leaf_id = 'bad'").get() as { state: string }).state;

    it.each([
      ['text that is not JSON', () => '{"url": "https://private.example/'],
      ['JSON of another shape', () => 'null'],
      ['a number that is none', (state: string) => state.replace('"tabNumber":1', '"tabNumber":null')],
      ['a service that this version does not know', (state: string) => state.replace('"service":"web"', '"service":"future"')],
    ])('leaves out a tab with %s, keeps the others and names the leaf only', (_name, damage) => {
      const { db, warn } = stored();
      const damaged = damage(stateOf(db));
      db.prepare("UPDATE browser_tabs SET state = ? WHERE leaf_id = 'bad'").run(damaged);
      const restarted = new TabCatalog(new SqliteTabStore(db));
      expect(restarted.list().map((record) => record.leafId), 'the tabs of the catalog').toEqual(['good']);
      expect(restarted.byNumber(2)?.leafId, 'the good tab has its number').toBe('good');
      expect(warn.mock.calls, 'one warning without the content').toEqual([['Ignoring a browser tab whose stored state cannot be read', 'bad']]);
      expect(stateOf(db), 'the row stays as it is').toBe(damaged);
    });

    it('keeps a tab whose history cannot be read, without the history', () => {
      const { db, warn } = stored();
      db.prepare("UPDATE browser_tabs SET state = ? WHERE leaf_id = 'bad'").run(stateOf(db).replace('"zoom":1', '"zoom":1,"history":{"pages":[]}'));
      const record = new TabCatalog(new SqliteTabStore(db)).get('bad');
      expect(record?.state).toMatchObject({ url: 'https://bad.example/', tabNumber: 1 });
      expect(record?.state.history).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['soon', '', '-4', '2.5'])('numbers new tabs after the stored ones when the counter is "%s"', (counter) => {
      const { db, warn } = stored();
      db.prepare("UPDATE browser_meta SET value = ? WHERE key = 'next_tab'").run(counter);
      const restarted = new TabCatalog(new SqliteTabStore(db));
      expect(restarted.add(tab('new')).state.tabNumber, 'the number after the highest stored one').toBe(3);
      expect(warn, 'the damage is reported').toHaveBeenCalledTimes(1);
      warn.mockClear();
      expect(new TabCatalog(new SqliteTabStore(db)).add(tab('later')).state.tabNumber, 'the counter is stored again').toBe(4);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
