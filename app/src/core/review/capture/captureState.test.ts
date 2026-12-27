import { afterEach, expect, it, vi } from 'vitest';
import { migrate, openStore, type Database } from '../../store/Store';
import { REVIEW_MODULE, reviewMigrations } from '../store/reviewMigrations';
import { NoSnapshotError, ReviewError } from '../types';
import { InMemoryCaptureState, SqliteCaptureState, type StoredSnapshot } from './captureState';
import { GitCaptureService, type GitCaptureServiceDeps } from './GitCaptureService';

const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.restoreAllMocks(); });
const stateOf = (): { db: Database; state: SqliteCaptureState } => {
  const db = openStore(':memory:');
  dbs.push(db);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('CREATE TABLE swarms (id TEXT PRIMARY KEY)');
  migrate(db, REVIEW_MODULE, reviewMigrations);
  return { db, state: new SqliteCaptureState(db) };
};
const snapshot: StoredSnapshot = {
  swarmId: 'sw1', commonDir: '/repo/.git', configHash: 'c', hooksHash: 'h', infoAttributesHash: 'a', userConfigHash: 'u', policyHash: 'p', baseDiffers: false, createdAt: '2026-12-27T10:00:00.000Z',
  refs: { 'refs/heads/main': '1'.repeat(40) },
  checkout: '/repo',
  places: { config: { '.git/config': 'x' }, hooks: { '.husky/pre-commit': 'y' }, attributes: {} },
  armedAccepted: ['config:1'],
  refsAccepted: [{ ref: 'refs/heads/main', change: 'moved', old: '1', new: '2' }],
};

it('reads a snapshot as it was stored, with every field', () => {
  const { state } = stateOf();
  state.putSnapshot(snapshot);
  expect(state.snapshot('sw1'), 'the whole snapshot').toEqual(snapshot);
});

it('reads a snapshot of a version that stored no places', () => {
  const { db, state } = stateOf();
  state.putSnapshot(snapshot);
  db.prepare('UPDATE review_repo_snapshots SET refs = ?').run(JSON.stringify({ refs: snapshot.refs, armedAccepted: null }));
  const { checkout: _checkout, places: _places, ...rest } = snapshot;
  expect(state.snapshot('sw1'), 'the fields of that version').toEqual({ ...rest, armedAccepted: null, refsAccepted: [] });
});

it.each([{ places: { hooks: 'y' } }, { places: { other: {} } }, { checkout: 5 }])('gives no snapshot for stored places that it cannot read: %j', (damage) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { db, state } = stateOf();
  state.putSnapshot({ ...snapshot, swarmId: `sw-${JSON.stringify(damage)}` });
  db.prepare('UPDATE review_repo_snapshots SET refs = ?').run(JSON.stringify({ refs: snapshot.refs, armedAccepted: null, ...damage }));
  expect(state.snapshot(`sw-${JSON.stringify(damage)}`), 'no part of it is used').toBeUndefined();
  expect(warn, 'the log names the row').toHaveBeenCalledOnce();
});

it.each(['checkout', 'places'])('fails the comparison of a snapshot with damaged %s, which is told apart from no snapshot', async (field) => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { db, state } = stateOf();
  state.putSnapshot(snapshot);
  db.prepare('UPDATE review_repo_snapshots SET refs = ?').run(JSON.stringify({ refs: snapshot.refs, armedAccepted: null, [field]: 5 }));
  const service = new GitCaptureService({ state } as unknown as GitCaptureServiceDeps);
  const error: unknown = await service.compareRepo('sw1').catch((reason: unknown) => reason);
  expect(error, 'the comparison fails').toBeInstanceOf(ReviewError);
  expect(error, 'a reviewer starts only for a swarm without a snapshot').not.toBeInstanceOf(NoSnapshotError);
  expect(error, 'the person reads the cause').toMatchObject({ message: 'the stored repository snapshot of swarm sw1 cannot be read' });
  await expect(service.compareRepo('other'), 'a swarm without a snapshot').rejects.toBeInstanceOf(NoSnapshotError);
});

it.each([['in memory', () => new InMemoryCaptureState()], ['in SQLite', () => stateOf().state]])('says %s which swarm has a snapshot', (_name, make) => {
  const state = make();
  state.putSnapshot(snapshot);
  expect([state.hasSnapshot('sw1'), state.hasSnapshot('sw2')], 'the stored swarm and another').toEqual([true, false]);
});
