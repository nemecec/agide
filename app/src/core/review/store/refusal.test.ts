import { describe, expect, it } from 'vitest';
import { openStore } from '../../store/Store';
import { ReviewError } from '../types';
import { isConstraintError, refusal } from './SqliteChangesetStore';

function database() {
  const db = openStore(':memory:');
  db.exec(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, size INTEGER CHECK (size >= 0));
    CREATE TABLE child (parent_id INTEGER REFERENCES parent (id));
    CREATE TRIGGER no_big BEFORE INSERT ON parent WHEN NEW.size > 100 BEGIN SELECT RAISE(ABORT, 'too big'); END;
  `);
  return db;
}

function thrown(work: () => void): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error('the statement did not fail');
}

describe('refusal of a SQLite error', () => {
  it('maps every kind of violated constraint to refused', () => {
    const db = database();
    db.exec("INSERT INTO parent (name, size) VALUES ('a', 1)");
    const cases: [string, () => void][] = [
      ['UNIQUE', () => db.exec("INSERT INTO parent (name, size) VALUES ('a', 1)")],
      ['CHECK', () => db.exec("INSERT INTO parent (name, size) VALUES ('b', -1)")],
      ['NOT NULL', () => db.exec('INSERT INTO parent (name, size) VALUES (NULL, 1)')],
      ['FOREIGN KEY', () => db.exec('INSERT INTO child (parent_id) VALUES (99)')],
      ['the abort of a trigger', () => db.exec("INSERT INTO parent (name, size) VALUES ('c', 101)")],
    ];
    for (const [kind, work] of cases) {
      const error = thrown(work);
      expect(isConstraintError(error), `${kind} is a constraint error`).toBe(true);
      const refused = refusal(error);
      expect(refused, `${kind} becomes a ReviewError`).toBeInstanceOf(ReviewError);
      expect(refused, `${kind} is refused with the message of the database`).toMatchObject({ code: 'refused', message: (error as Error).message });
    }
    db.close();
  });

  it('leaves an error of the database that is not a violated constraint as it is, also when its text names a check', () => {
    const db = database();
    const missing = thrown(() => db.exec('SELECT * FROM review_checks'));
    expect((missing as Error).message, 'the text names a check').toContain('review_checks');
    expect(isConstraintError(missing), 'a missing table is not a constraint error').toBe(false);
    expect(refusal(missing), 'it is thrown on as it is').toBe(missing);
    const syntax = thrown(() => db.exec('SELEC check'));
    expect(refusal(syntax), 'a syntax error is thrown on as it is').toBe(syntax);
    db.close();
  });

  it('leaves an error that does not come from the database as it is, whatever its text says', () => {
    for (const message of ['CHECK constraint failed: x', 'UNIQUE constraint failed: y', 'FOREIGN KEY constraint failed', 'the check of the runner failed']) {
      const error = new Error(message);
      expect(isConstraintError(error), `"${message}" is not a constraint error`).toBe(false);
      expect(refusal(error), `"${message}" is thrown on as it is`).toBe(error);
    }
    const lookalike = Object.assign(new Error('constraint failed'), { code: 'ERR_SQLITE_ERROR', errcode: 1 });
    expect(refusal(lookalike), 'a database error with another result code is thrown on as it is').toBe(lookalike);
    expect(refusal('FOREIGN KEY'), 'a value that is not an error is thrown on as it is').toBe('FOREIGN KEY');
  });
});
