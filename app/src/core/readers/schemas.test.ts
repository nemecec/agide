import { expect, it } from 'vitest';
import { openStore, migrate } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { READERS_MODULE, readerMigrations } from './readerMigrations';
import { readerStartInput } from './schemas';
import { READER_CANDIDATES_MAX } from './types';
it('accepts precisely the question and source pairs', () => {
  const sources = [undefined, { kind: 'pull-request', ref: 'sample/repo#1' }, { kind: 'tab', leafId: 'tab' }, { kind: 'session', sessionId: 'session' }];
  for (const question of ['triage', 'locate', 'session_state', 'page_refs']) for (const source of sources) {
    const expected = question === 'triage' ? source?.kind === 'pull-request' || source?.kind === 'tab' : question === 'locate' ? source === undefined : source?.kind === (question === 'page_refs' ? 'tab' : 'session');
    const value = { question, ...(source ? { source } : {}), ...(question === 'locate' ? { phrase: 'find work' } : {}) };
    expect(readerStartInput.safeParse(value).success, `${question} with ${source?.kind}`).toBe(expected);
  }
});
it('bounds named candidates, phrases and references', () => {
  const locate = { question: 'locate', phrase: 'find work' };
  const named = Array.from({ length: READER_CANDIDATES_MAX }, (_, i) => `node-${i}`);
  expect(readerStartInput.safeParse({ ...locate, candidates: named }).success, 'maximum named candidates').toBe(true);
  for (const candidates of [[], [...named, 'extra'], ['one', 'one']]) expect(readerStartInput.safeParse({ ...locate, candidates }).success, 'invalid candidates').toBe(false);
  for (const phrase of ['', 'a\nb', 'a\rb', 'a\u2028b', 'a\u200bb', 'a'.repeat(201), undefined]) expect(readerStartInput.safeParse({ ...locate, phrase }).success, 'invalid phrase').toBe(false);
  const page = { question: 'page_refs', source: { kind: 'tab', leafId: 'tab' } };
  for (const extra of [{ candidates: ['one'] }, { phrase: 'work' }, { extra: true }]) expect(readerStartInput.safeParse({ ...page, ...extra }).success, 'fields for wrong question').toBe(false);
  for (const ref of ['prompt', 'APP-1', 'a'.repeat(301)]) expect(readerStartInput.safeParse({ question: 'triage', source: { kind: 'pull-request', ref } }).success, 'invalid pull request').toBe(false);
});
it('migrates an existing inbox database twice with the start time', () => {
  const db = openStore(':memory:');
  try { new SqliteTreeService(db); migrate(db, INBOX_MODULE, inboxMigrations); migrate(db, READERS_MODULE, readerMigrations); migrate(db, READERS_MODULE, readerMigrations); expect(db.prepare('SELECT started_at FROM reader_runs').all(), 'empty reader table with start time').toEqual([]); } finally { db.close(); }
});
