import { expect, it } from 'vitest';
import { openStore } from '../store/Store';
import { MemorySessionRefsStore } from './MemorySessionRefsStore';
import { SqliteSessionRefsStore } from './SqliteSessionRefsStore';
import { describeSessionRefsStoreContract } from './sessionRefsStoreContract';

describeSessionRefsStoreContract('memory', notify => ({ store: new MemorySessionRefsStore(notify), close() {} }));
describeSessionRefsStoreContract('sqlite', notify => {
  const db = openStore(':memory:');
  return { store: new SqliteSessionRefsStore(db, notify), close: () => db.close() };
});

it('registers the profile migration and enforces row identity and checks', () => {
  const db = openStore(':memory:');
  try {
    new SqliteSessionRefsStore(db);
    expect(db.prepare('SELECT version FROM schema_versions WHERE module = ?').get('sessionrefs')?.version).toBe(1);
    expect(db.prepare('PRAGMA table_info(session_ref_scan)').all().map(row => row.name)).toEqual(
      expect.arrayContaining(['identity', 'fingerprint']),
    );
    const insert = db.prepare('INSERT INTO session_refs(session_id,ref_kind,ref_key,relation,added_by,first_seen_at) VALUES (?,?,?,?,?,?)');
    const values = ['s', 'pr', 'a/b#1', 'mentioned', 'scan', 'today'];
    insert.run(...values);
    expect(() => insert.run(...values)).toThrow();
    for (const [field, invalid] of [[1, 'issue'], [3, 'read'], [4, 'tool']] as const) {
      expect(() => insert.run(...values.map((v, i) => i === 0 ? invalid : i === field ? invalid : v))).toThrow();
    }
    expect(() => insert.run('jira', 'jira', 'TEST-' + 9, 'review', 'scan', 'today')).toThrow();
  } finally { db.close(); }
});
