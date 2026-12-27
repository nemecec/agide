import { expect, it } from 'vitest';
import { openStore } from '../../core/store/index';
import { databaseRows, relatedRows } from './foreignState';
it('includes indirect foreign rows and observations without a text marker', () => {
  const tables = [
    { name: 'sessions', primary: ['id'], rows: [{ id: 'guest', folder: 'second' }, { id: 'own', folder: 'first' }] },
    { name: 'observation_log', primary: ['id'], rows: [{ id: 'observation', session_id: 'guest', folder_id: 'second', text: 'neutral' }] },
    { name: 'details', primary: ['id'], rows: [{ id: 'detail', payload: '{"observation":"observation"}' }] },
  ];
  expect(relatedRows(tables, ['second'])).toHaveLength(3);
  expect(relatedRows([...tables].reverse(), ['second'])).toEqual(relatedRows(tables, ['second']));
  const before = relatedRows(tables, ['second']);
  Object.assign(tables[1]!.rows[0]!, { text: 'changed' });
  expect(relatedRows(tables, ['second'])).not.toEqual(before);
});

it('follows numeric foreign keys without treating other tables equal numbers as related', () => {
  const tables = [
    { name: 'observation_log', primary: ['id'], rows: [{ id: 1, folder_id: 'second' }] },
    { name: 'details', primary: ['id'], foreign: [{ from: 'observation', table: 'observation_log', to: 'id' }], rows: [{ id: 2, observation: 1 }] },
    { name: 'unrelated', primary: ['id'], rows: [{ id: 1, count: 2 }] },
  ];
  expect(relatedRows(tables, ['second'])).toHaveLength(2);
});

it('compares foreign observations and full text document rows by ownership', () => {
  const db = openStore(':memory:');
  try {
    db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, folder_id TEXT);
      CREATE VIRTUAL TABLE notes_fts USING fts5(title, body);
      CREATE TABLE observation_log (id INTEGER PRIMARY KEY, folder_id TEXT, bytes INTEGER);
      INSERT INTO notes VALUES ('document-a', 'first'), ('document-b', 'second');
      INSERT INTO notes_fts(rowid, title, body) VALUES (1, 'alpha', 'own'), (2, 'beta', 'neutral');
      INSERT INTO observation_log VALUES (1, 'second', 10);`);
    const before = databaseRows(db, ['second']);
    expect(before.some((row) => row.startsWith('observation_log '))).toBe(true);
    expect(before.some((row) => row.startsWith('notes_fts '))).toBe(true);
    expect(before.some((row) => row.startsWith('notes_fts_content '))).toBe(true);
    expect(before.some((row) => row.startsWith('notes_fts_docsize '))).toBe(true);
    db.exec("UPDATE notes_fts SET body = 'own edit' WHERE rowid = 1");
    expect(databaseRows(db, ['second'])).toEqual(before);
    db.exec("UPDATE notes_fts SET body = 'foreign edit' WHERE rowid = 2");
    expect(databaseRows(db, ['second'])).not.toEqual(before);
  } finally { db.close(); }
});

it('does not follow shared parts of composite keys or observations owned by another folder', () => {
  const tables = [
    { name: 'sessions', primary: ['id'], rows: [{ id: 'guest', folder_id: 'second' }, { id: 'own', folder_id: 'first' }] },
    { name: 'session_refs', primary: ['session_id', 'kind'], rows: [{ session_id: 'guest', kind: 'jira' }, { session_id: 'own', kind: 'jira' }] },
    { name: 'observation_log', primary: ['id'], rows: [{ id: 'log', folder_id: 'first', node_id: 'guest' }] },
  ];
  expect(relatedRows(tables, ['second'])).toHaveLength(2);
});

it('takes a run and a proposal that are seeds, and none that only names a thing of the folder', () => {
  const rows = (table: string) => relatedRows([{ name: table, primary: ['id'], rows: [{ id: 'in-it', names: 'elsewhere' }, { id: 'over-it', names: 'second' }] }], ['second', 'in-it']);
  for (const table of ['reader_runs', 'proposals']) expect(rows(table), table).toEqual([`${table} {"id":"in-it","names":"elsewhere"}`]);
});
