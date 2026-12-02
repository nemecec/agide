import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openStore, type Database } from '../store/Store';
import { SWARM_MODULE, swarmMigrations } from '../swarm/manager/swarmMigrations';
import { gitBlobId } from './gitBlob';
import { SqliteUserEdits } from './SqliteUserEdits';
import type { UserEdit } from './types';

let db: Database | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

function open(): { db: Database; store: SqliteUserEdits } {
  db = openStore(':memory:');
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  migrate(db, SWARM_MODULE, swarmMigrations);
  const insertSwarm = db.prepare("INSERT INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES (?, 0, '{}', 'running', 1, 't', 't')");
  insertSwarm.run('sw1');
  insertSwarm.run('sw2');
  return { db, store: new SqliteUserEdits(db) };
}

const edit = (id: string, extra: Partial<UserEdit> = {}): UserEdit => ({
  id,
  swarmId: 'sw1',
  agent: 'worker',
  path: 'src/a.ts',
  beforeBlob: gitBlobId('before'),
  afterBlob: gitBlobId('after'),
  createdAt: '2026-12-02T10:00:00.000Z',
  mentionedIn: null,
  ...extra,
});

describe('SqliteUserEdits', () => {
  it('stores an edit with its blob ids and gives it back for its agent only, oldest first', () => {
    const { store } = open();
    store.add(edit('ue_2', { createdAt: '2026-12-02T10:00:02.000Z', path: 'b.ts' }));
    store.add(edit('ue_1'));
    store.add(edit('ue_3', { agent: 'other' }));
    store.add(edit('ue_4', { swarmId: 'sw2' }));
    expect(store.list('sw1', 'worker').map((row) => row.id), 'the agent of the swarm, by time').toEqual(['ue_1', 'ue_2']);
    expect(store.list('sw1', 'worker')[0], 'the whole edit round-trips').toEqual(edit('ue_1'));
  });

  it('keeps the order of edits made in the same instant by the order they were added', () => {
    const { store } = open();
    for (const id of ['ue_b', 'ue_a', 'ue_c']) store.add(edit(id));
    expect(store.list('sw1', 'worker').map((row) => row.id), 'insertion order inside one timestamp').toEqual(['ue_b', 'ue_a', 'ue_c']);
  });

  it('returns only the edits after a time when `since` is given, exclusive', () => {
    const { store } = open();
    store.add(edit('ue_1'));
    store.add(edit('ue_2', { createdAt: '2026-12-02T10:00:05.000Z' }));
    expect(store.list('sw1', 'worker', '2026-12-02T10:00:00.000Z').map((row) => row.id), 'after the first').toEqual(['ue_2']);
    expect(store.list('sw1', 'worker', '2026-12-02T10:00:05.000Z'), 'exclusive').toEqual([]);
  });

  it('names the send-back that mentioned an edit once, and ignores ids it does not know', () => {
    const { store } = open();
    store.add(edit('ue_1'));
    store.add(edit('ue_2'));
    store.markMentioned(['ue_1'], 'dec_1');
    store.markMentioned(['ue_1', 'ue_2', 'ue_none'], 'dec_2');
    expect(store.list('sw1', 'worker').map((row) => row.mentionedIn), 'the first decision stays, the other edit gets the second').toEqual(['dec_1', 'dec_2']);
  });

  it('applies its migration once and keeps the rows when it is opened again', () => {
    const { db: opened, store } = open();
    store.add(edit('ue_1'));
    expect(new SqliteUserEdits(opened).list('sw1', 'worker'), 'a second store over the same database').toHaveLength(1);
  });

  it('refuses an edit of a swarm that does not exist and removes the edits with their swarm', () => {
    const { db: opened, store } = open();
    expect(() => store.add(edit('ue_x', { swarmId: 'nobody' })), 'no swarm, no edit').toThrow();
    store.add(edit('ue_1'));
    opened.prepare("DELETE FROM swarms WHERE id = 'sw1'").run();
    expect(store.list('sw1', 'worker'), 'gone with the swarm').toEqual([]);
  });
});
