import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate, openStore, type Database } from '../store/index';
import { ASSISTANT_MODULE, assistantMigrations, AssistantPreferencesRows, AssistantSessionRows, SqliteAuditStore } from './auditStore';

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
      'undo_claimed_at',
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

afterEach(() => db.close());

const start = { sessionId: 's', command: 'assistant_organise', summary: { activity: 'title marker', handover: 'make a folder' } };
describe('SqliteAuditStore', () => {
  it('orders writes at the same time and paginates without repeating rows', () => {
    const store = new SqliteAuditStore(db, { now: () => new Date(0) });
    const ids = Array.from({ length: 4 }, () => store.begin(start));
    expect(store.list({ limit: 2 }).map(row => row.auditId), 'latest writes first').toEqual(ids.slice(2).reverse());
    expect(store.list({ limit: 10, before: ids[2] }).map(row => row.auditId), 'older writes').toEqual(ids.slice(0, 2).reverse());
    expect(store.list({ limit: 10, before: 'unknown' }), 'unknown cursor').toEqual([]);
    expect(store.get('unknown'), 'unknown row').toBeUndefined();
    expect(store.handoverRows().map(row => row.summary), 'handover column only').toEqual(ids.map(() => 'make a folder'));
    store.finish(ids[0]!, 'refused', 'protected');
    store.finish(ids[0]!, 'ok');
    expect(store.get(ids[0]!), 'finished row immutable').toMatchObject({ outcome: 'refused', code: 'protected' });
  });
  it('bounds summaries by UTF-16 units and codes by their limit', () => {
    const store = new SqliteAuditStore(db);
    for (const text of ['x'.repeat(500), 'x'.repeat(501), '😀'.repeat(500)]) {
      const id = store.begin({ ...start, summary: { activity: text, handover: text } });
      store.finish(id, 'failed', 'x'.repeat(50));
      expect(store.get(id)!.summary.length, 'activity bound').toBeLessThanOrEqual(500);
      expect(store.handoverRows(1)[0]!.summary.length, 'handover bound').toBeLessThanOrEqual(500);
      expect(store.get(id)!.code!.length, 'code bound').toBe(40);
    }
  });
  it('validates undo data and preserves it when finish has no replacement', () => {
    const store = new SqliteAuditStore(db);
    const undo = { op: 'create_folder' as const, after: { parentId: null, index: 0, title: 'Title', titleSource: 'assistant' as const } };
    const id = store.begin({ ...start, undo });
    store.finish(id, 'ok');
    expect(store.get(id)?.undo, 'original undo').toEqual(undo);
    const next = store.begin(start);
    store.finish(next, 'ok', undefined, { ...undo, nodeId: 'folder' });
    expect(store.get(next)?.undo?.nodeId, 'finished undo includes id').toBe('folder');
    db.prepare('UPDATE assistant_audit SET undo = ? WHERE id = ?').run('{"op":"unknown"}', id);
    expect(store.get(id)?.undo, 'invalid stored shape').toBeUndefined();
  });
  it('claims once, releases, persists the claim and leaves ended undos intact', () => {
    const store = new SqliteAuditStore(db);
    const id = store.begin(start);
    expect(store.claimUndo(id), 'first claim').toBe(true);
    expect(store.claimUndo(id), 'second claim').toBe(false);
    expect(store.claimUndo('unknown'), 'unknown claim').toBe(false);
    expect(new SqliteAuditStore(db).get(id)?.undoClaimedAt, 'durable claim').toBeDefined();
    store.releaseUndo(id);
    expect(store.claimUndo(id), 'claim after release').toBe(true);
    store.markUndone(id);
    store.releaseUndo(id);
    expect(store.get(id)?.undoClaimedAt, 'ended claim retained').toBeDefined();
    expect(store.claimUndo(id), 'ended undo').toBe(false);
    store.interrupt();
    expect(store.get(id), 'interruption preserves claim').toMatchObject({ outcome: 'failed', code: 'interrupted', undoClaimedAt: expect.any(String) });
  });
  it('interrupts pending rows alone and notifies once per write', () => {
    const written = vi.fn();
    const store = new SqliteAuditStore(db, { written });
    const first = store.begin(start), second = store.begin(start);
    store.finish(first, 'ok');
    store.interrupt();
    expect(store.get(first)?.outcome, 'finished row stays').toBe('ok');
    expect(store.get(second)?.code, 'pending row interrupted').toBe('interrupted');
    expect(written.mock.calls.flat(), 'each changed row announced').toEqual([first, second, first, second]);
  });
  it('logs notification and finish failures while begin failures throw', () => {
    const log = vi.fn();
    const store = new SqliteAuditStore(db, { written: () => { throw Error('notice'); }, log });
    const id = store.begin(start);
    expect(store.get(id), 'notice failure does not lose row').toBeDefined();
    db.exec("CREATE TRIGGER reject_finish BEFORE UPDATE ON assistant_audit BEGIN SELECT RAISE(FAIL, 'write'); END;");
    expect(() => store.finish(id, 'ok'), 'finish failure contained').not.toThrow();
    expect(log, 'both failures logged').toHaveBeenCalledTimes(2);
    expect(() => store.begin({ ...start, command: '' }), 'failed begin propagates').toThrow();
  });
  it('adds the claim column to a profile with the first migration', () => {
    const old = openStore(':memory:');
    migrate(old, ASSISTANT_MODULE, assistantMigrations.slice(0, 1));
    old.prepare("INSERT INTO assistant_audit (id, at, session_id, command, summary, handover_summary, outcome) VALUES ('old', 'time', 's', 'call', 'activity', 'handover', 'ok')").run();
    migrate(old, ASSISTANT_MODULE, assistantMigrations);
    expect(new SqliteAuditStore(old).get('old'), 'row survives migration').toMatchObject({ summary: 'activity', outcome: 'ok' });
    old.close();
  });
});

import { startRetention } from '../inbox/retention';
it('purges completed old rows through retention and keeps pending rows', () => {
  const store = new SqliteAuditStore(db, { now: () => new Date(0) });
  const done = store.begin(start), pending = store.begin(start);
  store.finish(done, 'ok');
  const callbacks: (() => void)[] = [];
  const stop = startRetention({ inbox: store, now: () => new Date(10 * 86400000), retentionDays: () => 1, timers: { setTimeout: fn => { callbacks.push(fn); return fn; }, clearTimeout: vi.fn() } });
  expect(store.get(done), 'old completed row purged').toBeUndefined();
  expect(store.get(pending), 'pending row retained').toBeDefined();
  store.finish(pending, 'ok');
  callbacks[0]!();
  expect(store.get(pending), 'next retention pass').toBeUndefined();
  stop();
});

import { AssistantSpend } from './auditStore';
it('persists estimates, unknown costs and wake reservations across days and restarts', () => {
  const spend = new AssistantSpend(db);
  spend.book('2026-12-27', 'one', 0.3); spend.book('2026-12-28', 'one', 0.5);
  expect(spend.today('2026-12-28').costUsd, 'new day contains only the difference').toBeCloseTo(0.2);
  spend.book('2026-12-27', 'one', 0.6);
  expect(spend.today('2026-12-27').costUsd, 'clock reversal subtracts every other day').toBeCloseTo(0.4);
  spend.book('2026-12-27', 'unknown', undefined);
  spend.woke('2026-12-27', 'one', '2026-12-27T12:00:00.000Z');
  spend.woke('2026-12-27', 'one', '2026-12-27T12:15:00.000Z');
  spend.takeBack('2026-12-27', 'one', '2026-12-27T12:00:00.000Z');
  const restarted = new AssistantSpend(db);
  expect(restarted.today('2026-12-27'), 'unknown cost and retained wake survive reopening').toMatchObject({ incomplete: true, wakes: 1 });
  expect(restarted.lastWake(), 'rollback restores interval').toBe('2026-12-27T12:00:00.000Z');
  spend.book('2026-12-27', 'unknown', 0);
  expect(spend.today('2026-12-27').incomplete, 'known zero clears incomplete').toBe(false);
});

it('replaces recovery trust and journal together and rolls back an interrupted transaction', () => {
  const rows = new AssistantPreferencesRows(db);
  const old = { noteId: 'old', revision: 3, body: 'old trusted', trustedAt: new Date().toISOString() };
  const next = { ...old, noteId: 'new', revision: 1, body: 'starter' };
  rows.put(old);
  const put = vi.spyOn(rows, 'put').mockImplementationOnce(() => { throw new Error('write failed'); });
  expect(() => rows.replaceForRecovery('old', next, 'folder'), 'failed new row aborts handoff').toThrow();
  expect(rows.get('old'), 'rollback retains old trusted row').toEqual(old);
  expect(rows.pendingRecovery(), 'rollback creates no journal').toBeUndefined();
  put.mockRestore(); rows.replaceForRecovery('old', next, 'folder');
  expect(rows.get('old'), 'committed handoff removes old row').toBeUndefined();
  expect(new AssistantPreferencesRows(db).pendingRecovery(), 'new row facade reads durable journal').toEqual({ oldNoteId: 'old', noteId: 'new', folderId: 'folder' });
  rows.finishRecovery('unrelated');
  expect(rows.pendingRecovery()?.noteId, 'wrong identity cannot clear journal').toBe('new');
  rows.finishRecovery('new');
  expect(rows.pendingRecovery(), 'completed identity clears journal').toBeUndefined();
});
