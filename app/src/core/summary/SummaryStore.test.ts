import { describe, expect, it } from 'vitest';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { migrate, openStore } from '../store/index';
import { treeMigrations, TREE_MODULE } from '../tree/treeMigrations';
import { SummaryStore, isStale } from './SummaryStore';
import { SUMMARY_STALE_TRANSCRIPT_BYTES, SUMMARY_STALE_TURNS } from './types';

function fresh() {
  const db = openStore(':memory:');
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, INBOX_MODULE, inboxMigrations);
  return { db, store: new SummaryStore(db) };
}

describe('isStale', () => {
  const at = { turns: 2, bytes: 1_000 };

  it('is stale at the turn count of the record and not one turn before', () => {
    expect(isStale(at, { turns: 2 + SUMMARY_STALE_TURNS - 1, transcriptBytes: 1_000 }), 'one turn short').toBe(false);
    expect(isStale(at, { turns: 2 + SUMMARY_STALE_TURNS, transcriptBytes: 1_000 }), 'exactly the turn count').toBe(true);
  });

  it('is stale at the transcript growth of the record and not one byte before', () => {
    expect(isStale(at, { turns: 2, transcriptBytes: 1_000 + SUMMARY_STALE_TRANSCRIPT_BYTES - 1 }), 'one byte short').toBe(false);
    expect(isStale(at, { turns: 2, transcriptBytes: 1_000 + SUMMARY_STALE_TRANSCRIPT_BYTES }), 'exactly the growth').toBe(true);
  });

  it('is never stale on a counter that was not recorded', () => {
    expect(isStale({ turns: null, bytes: null }, { turns: 99, transcriptBytes: 9_999_999 }), 'a summary without counters').toBe(false);
    expect(isStale({ turns: 0, bytes: 5 }, { turns: 0, transcriptBytes: null }), 'a session without a recorded size').toBe(false);
  });
});

describe('SummaryStore', () => {
  it('returns null for a session without a summary', () => {
    expect(fresh().store.get('s1'), 'no summary').toBeNull();
  });

  it('saves a summary that is not stale and replaces the earlier one of the session', () => {
    const { store } = fresh();
    expect(store.save('s1', 'First.', 'haiku', '2026-12-04T10:00:00.000Z', { turns: 0, transcriptBytes: 100 }), 'the saved view').toEqual({ sessionId: 's1', summary: 'First.', model: 'haiku', generatedAt: '2026-12-04T10:00:00.000Z', stale: false });
    store.save('s1', 'Second.', 'haiku', '2026-12-04T11:00:00.000Z', { turns: 0, transcriptBytes: 200 });
    expect(store.get('s1')?.summary, 'the new text replaces the old').toBe('Second.');
  });

  it('turns stale after the turns of the record and starts again from the new summary', () => {
    const { store } = fresh();
    store.recordTurn('s1', 't', 10);
    store.save('s1', 'A.', 'haiku', 't', { turns: 1, transcriptBytes: 10 });
    for (let turn = 0; turn < SUMMARY_STALE_TURNS - 1; turn += 1) store.recordTurn('s1', 't', 10);
    expect(store.get('s1')?.stale, 'two turns after the summary').toBe(false);
    store.recordTurn('s1', 't', 10);
    expect(store.get('s1')?.stale, 'three turns after the summary').toBe(true);
    store.save('s1', 'B.', 'haiku', 't', { turns: 1 + SUMMARY_STALE_TURNS, transcriptBytes: 10 });
    expect(store.get('s1')?.stale, 'a new summary is current').toBe(false);
  });

  it('turns stale after the transcript growth of the record', () => {
    const { store } = fresh();
    store.recordTurn('s1', 't', 1_000);
    store.save('s1', 'A.', 'haiku', 't', { turns: 1, transcriptBytes: 1_000 });
    store.recordTurn('s1', 't', 1_000 + SUMMARY_STALE_TRANSCRIPT_BYTES);
    expect(store.get('s1')?.stale, 'the transcript grew by the limit in one turn').toBe(true);
  });

  it('keeps the last known size when a turn is counted without one', () => {
    const { store } = fresh();
    store.recordTurn('s1', 't', 500);
    store.recordTurn('s1', 't', undefined);
    expect(store.counters('s1'), 'two turns and the earlier size').toEqual({ turns: 2, transcriptBytes: 500 });
  });

  it('reads a summary written before the counters existed as current', () => {
    const { db, store } = fresh();
    db.prepare("INSERT INTO session_summaries (session_id, summary, generated_at) VALUES ('old', 'Written by the command.', 't')").run();
    store.recordTurn('old', 't', 999_999_999);
    for (let turn = 0; turn < 10; turn += 1) store.recordTurn('old', 't', 999_999_999);
    expect(store.get('old'), 'no counters at the summary: never stale, model unknown').toMatchObject({ stale: false, model: 'unknown' });
  });

  it('forgets the summary and the counters of a session', () => {
    const { db, store } = fresh();
    store.recordTurn('s1', 't', 1);
    store.save('s1', 'A.', 'haiku', 't', { turns: 1, transcriptBytes: 1 });
    store.forget('s1');
    expect(store.get('s1'), 'the summary is gone').toBeNull();
    expect(db.prepare('SELECT count(*) AS n FROM session_activity').get(), 'the counters are gone').toEqual({ n: 0 });
  });

  it('refuses a summary above the length of the column', () => {
    expect(() => fresh().store.save('s1', 'x'.repeat(401), 'haiku', 't', { turns: 0, transcriptBytes: 1 }), 'the column holds at most 400 characters').toThrow();
  });
});
