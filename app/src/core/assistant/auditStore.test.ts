import { beforeEach, describe, expect, it } from 'vitest';
import { migrate, openStore, type Database } from '../store/index';
import { ASSISTANT_MODULE, assistantMigrations, AssistantPreferencesRows, AssistantSessionRows } from './auditStore';

let db: Database;
beforeEach(() => {
  db = openStore(':memory:');
  migrate(db, ASSISTANT_MODULE, assistantMigrations);
});

describe('the table assistant_audit', () => {
  const add = (over: Record<string, string | null> = {}): void => {
    const row: Record<string, string | null> = {
      id: 'aud_1',
      at: '2026-12-25T10:00:00.000Z',
      session_id: 's1',
      command: 'assistant_organise',
      summary: 'Moved a node',
      handover_summary: 'move n1',
      outcome: 'ok',
      ...over,
    };
    const names = Object.keys(row);
    db.prepare(`INSERT INTO assistant_audit (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
  };

  it('has the columns of the record and an index by time', () => {
    const columns = db.prepare('PRAGMA table_info(assistant_audit)').all() as { name: string }[];
    expect(columns.map((column) => column.name), 'the columns in their order').toEqual([
      'id',
      'at',
      'session_id',
      'command',
      'summary',
      'handover_summary',
      'outcome',
      'code',
      'undo',
      'undone_at',
    ]);
    const indexes = db.prepare('PRAGMA index_list(assistant_audit)').all() as { name: string }[];
    expect(indexes.map((index) => index.name), 'the index by time').toContain('assistant_audit_by_time');
  });

  it('takes a handover summary of 500 characters and refuses a longer or a missing one', () => {
    expect(() => add({ handover_summary: 'x'.repeat(500) }), '500 characters').not.toThrow();
    expect(() => add({ id: 'aud_2', handover_summary: 'x'.repeat(501) }), '501 characters').toThrow(/CHECK/);
    expect(() => add({ id: 'aud_3', handover_summary: null }), 'no handover summary').toThrow(/NOT NULL/);
  });

  it('refuses an outcome outside the list', () => {
    for (const outcome of ['ok', 'refused', 'failed', 'pending']) expect(() => add({ id: `aud_${outcome}`, outcome }), `the outcome ${outcome}`).not.toThrow();
    expect(() => add({ id: 'aud_other', outcome: 'done' }), 'an outcome the table does not know').toThrow(/CHECK/);
  });
});

describe('AssistantSessionRows', () => {
  const at = (minute: number): string => `2026-12-25T10:0${minute}:00.000Z`;

  it('stores a session, then its leaf', () => {
    const rows = new AssistantSessionRows(db);
    rows.insert({ sessionId: 's1', folderId: 'f1', startedAt: at(0) });
    expect(rows.get('s1'), 'the row before the leaf exists').toEqual({ sessionId: 's1', folderId: 'f1', startedAt: at(0) });
    rows.setLeaf('s1', 'l1');
    expect(rows.get('s1'), 'the row with its leaf').toEqual({ sessionId: 's1', folderId: 'f1', leafId: 'l1', startedAt: at(0) });
    expect(rows.get('s2'), 'a session without a row').toBeUndefined();
  });

  it('refuses a second row of a session and keeps the first', () => {
    const rows = new AssistantSessionRows(db);
    rows.insert({ sessionId: 's1', folderId: 'f1', startedAt: at(0) });
    expect(() => rows.insert({ sessionId: 's1', folderId: 'f2', startedAt: at(1) }), 'a second insert').toThrow();
    expect(rows.get('s1')?.folderId, 'the folder of the first row').toBe('f1');
  });

  it('keeps the first time of a retirement and touches no other row', () => {
    const rows = new AssistantSessionRows(db);
    rows.insert({ sessionId: 's1', folderId: 'f1', startedAt: at(0) });
    rows.insert({ sessionId: 's2', folderId: 'f1', startedAt: at(1) });
    rows.retire('s1', at(2));
    rows.retire('s1', at(3));
    expect(rows.get('s1')?.retiredAt, 'the time of the first retirement').toBe(at(2));
    expect(rows.get('s2')?.retiredAt, 'the other session').toBeUndefined();
  });

  it('lists the rows oldest first', () => {
    const rows = new AssistantSessionRows(db);
    rows.insert({ sessionId: 'late', folderId: 'f1', startedAt: at(5) });
    rows.insert({ sessionId: 'early', folderId: 'f1', startedAt: at(1) });
    rows.insert({ sessionId: 'middle', folderId: 'f1', startedAt: at(3) });
    expect(rows.list().map((row) => row.sessionId), 'the order of the starts').toEqual(['early', 'middle', 'late']);
  });
});

describe('AssistantPreferencesRows', () => {
  const row = { noteId: 'n1', revision: 1, body: 'Reviews go to Work', trustedAt: '2026-12-25T10:00:00.000Z' };

  it('inserts, replaces and deletes the row of a note', () => {
    const rows = new AssistantPreferencesRows(db);
    expect(rows.get('n1'), 'no row yet').toBeUndefined();
    rows.put(row);
    expect(rows.get('n1'), 'the stored row').toEqual(row);
    const next = { ...row, revision: 4, body: 'Reviews go to Inbox', trustedAt: '2026-12-25T11:00:00.000Z' };
    rows.put(next);
    expect(rows.get('n1'), 'the row after a second put').toEqual(next);
    rows.delete('n1');
    expect(rows.get('n1'), 'the row after the delete').toBeUndefined();
  });

  it('refuses a revision below 1 and keeps the row', () => {
    const rows = new AssistantPreferencesRows(db);
    rows.put(row);
    expect(() => rows.put({ ...row, revision: 0 }), 'the revision 0').toThrow(/CHECK/);
    expect(rows.get('n1'), 'the row after the refusal').toEqual(row);
  });
});
