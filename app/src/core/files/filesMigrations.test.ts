import { describe, expect, it } from 'vitest';
import { migrate, openStore } from '../store/Store';
import { SWARM_MODULE, swarmMigrations } from '../swarm/manager/swarmMigrations';
import { gitBlobId } from './gitBlob';
import { FILES_MODULE, filesMigrations } from './filesMigrations';

function database() {
  const db = openStore(':memory:');
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  migrate(db, SWARM_MODULE, swarmMigrations);
  migrate(db, FILES_MODULE, filesMigrations);
  db.prepare("INSERT INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES ('sw1', 0, '{}', 'running', 1, 't', 't')").run();
  return db;
}

const insert = (db: ReturnType<typeof database>, extra: Record<string, unknown> = {}) =>
  db
    .prepare('INSERT INTO file_user_edits (id, swarm_id, agent, path, before_blob, after_blob, mentioned_in, created_at) VALUES (:id, :swarm_id, :agent, :path, :before_blob, :after_blob, :mentioned_in, :created_at)')
    .run({ id: 'ue_1', swarm_id: 'sw1', agent: 'worker', path: 'src/a.ts', before_blob: gitBlobId('a'), after_blob: gitBlobId('b'), mentioned_in: null, created_at: 't', ...extra } as never);

describe('files migration 1', () => {
  it('stores an edit with blob ids and refuses a path or blob id that does not fit', () => {
    const db = database();
    expect(() => insert(db), 'a valid edit').not.toThrow();
    expect(() => insert(db, { id: 'ue_2', before_blob: null }), 'a new file has no blob before').not.toThrow();
    expect(() => insert(db, { id: 'ue_3', path: '' }), 'an empty path').toThrow();
    expect(() => insert(db, { id: 'ue_4', path: 'p'.repeat(4_097) }), 'a path over 4096 characters').toThrow();
    expect(() => insert(db, { id: 'ue_5', after_blob: 'abc' }), 'a blob id that is not 40 characters').toThrow();
    expect(() => insert(db, { id: 'ue_6', after_blob: null }), 'no blob after').toThrow();
    expect(() => insert(db, { id: 'ue_7', swarm_id: 'nobody' }), 'a swarm that does not exist').toThrow();
    db.close();
  });

  it('removes the edits of a swarm with it', () => {
    const db = database();
    insert(db);
    db.prepare("DELETE FROM swarms WHERE id = 'sw1'").run();
    expect((db.prepare('SELECT COUNT(*) AS n FROM file_user_edits').get() as { n: number }).n, 'the edits went with the swarm').toBe(0);
    db.close();
  });
});
