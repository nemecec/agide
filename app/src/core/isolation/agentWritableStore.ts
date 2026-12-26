import { HIDDEN } from '../summary/summaryText';
import type { AdderRow } from './agentWritable';
import { databaseFile, migrate, type Database, type Migration } from '../store/Store';

export const AGENT_WRITABLE_MODULE = 'agent_writable';

const TABLE = 'agent_writable_directories';
const ADDERS = 'agent_writable_adders';

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  path TEXT PRIMARY KEY CHECK (length(path) > 0),
  recorded_at TEXT NOT NULL
);`;

/** The version that makes the table, and the version that stands for the one-time add of the directories of the stored sessions. */
const TABLE_VERSION = 1;
const STORED_VERSION = 2;

/**
 * One row for each directory that an agent of the profile was able to write. A `lookup:` prefix marks a directory
 * excluded from program lookup that grants no permission to follow links. The app adds rows and never deletes one.
 * The second version changes nothing in the database: `AgentWritableStore.finishStoredAdd` applies it once the rows of
 * the stored sessions are written, so a database that already has the table gets the add too, once.
 */
export const agentWritableMigrations: readonly Migration[] = [
  { version: TABLE_VERSION, sql: CREATE_TABLE },
  { version: STORED_VERSION, sql: 'SELECT 1' },
];

/** A word in single quotes for a POSIX shell: nothing inside is expanded, also `!` in an interactive zsh or bash. */
const shellWord = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;

/** A text in single quotes for SQL. */
const sqlText = (text: string): string => HIDDEN.test(text) ? `CAST(X'${Buffer.from(text).toString('hex')}' AS TEXT)` : `'${text.replace(/'/g, "''")}'`;

function tableExists(db: Database): boolean {
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE) !== undefined;
  } catch {
    return true;
  }
}

/**
 * The directories and adders of `AgentWritableRegistry` in the profile database, so the set survives a closed session, a changed
 * option and a restart: what an agent planted in a directory stays there. The database lies in the data directory of
 * the profile. No sandboxed agent or check may write it; a check may not read it, and the srt provider denies a session
 * the read of the database files of every profile (`buildSrtSettings`). The constructor makes the table when it is
 * missing, also when the version table says that it exists; it never throws, and `load` and `record` throw what the
 * database says, which the registry reports and tries again later.
 */
export class AgentWritableStore {
  /**
   * True until the directories of the stored sessions are added once (`finishStoredAdd`): the database comes from a
   * build without the table, from a build whose table had no such add, or its table was lost.
   */
  readonly storedAddDue: boolean;

  constructor(private readonly db: Database) {
    let due = false;
    try {
      // A table that is gone counts as not made, whatever the version table says.
      if (!tableExists(db)) db.prepare('DELETE FROM schema_versions WHERE module = ?').run(AGENT_WRITABLE_MODULE);
      const before = (db.prepare('SELECT version FROM schema_versions WHERE module = ?').get(AGENT_WRITABLE_MODULE) as { version: number } | undefined)?.version ?? 0;
      // The table only: the second version waits for the add of the stored sessions.
      migrate(db, AGENT_WRITABLE_MODULE, agentWritableMigrations.filter((migration) => migration.version <= Math.max(before, TABLE_VERSION)));
      due = before < STORED_VERSION;
    } catch {
      // A version this build does not know, or a database that cannot be written: `load` and `record` report it.
    }
    try {
      db.exec(CREATE_TABLE);
      db.exec(`CREATE TABLE IF NOT EXISTS agent_writable_adders (path TEXT NOT NULL CHECK (length(path) > 0), adder TEXT NOT NULL CHECK (length(adder) > 0), PRIMARY KEY (path, adder));`);
    } catch {
      // As above.
    }
    this.storedAddDue = due;
  }

  /** Marks the one-time add of the stored sessions as done, after their rows are written; a failure leaves it due, so the next start adds the rows again. */
  finishStoredAdd(): void {
    migrate(this.db, AGENT_WRITABLE_MODULE, agentWritableMigrations);
  }

  load(): string[] {
    return (this.db.prepare(`SELECT path FROM ${TABLE} ORDER BY path`).all() as { path: string }[]).map((row) => row.path);
  }

  adders(): AdderRow[] {
    return this.db.prepare(`SELECT path, adder FROM ${ADDERS} ORDER BY path, adder`).all() as unknown as AdderRow[];
  }

  record(paths: readonly string[], adders: readonly AdderRow[] = [], at: Date = new Date()): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = this.db.prepare(`INSERT INTO ${TABLE} (path, recorded_at) VALUES (?, ?) ON CONFLICT(path) DO NOTHING`);
      const insertAdder = this.db.prepare(`INSERT INTO ${ADDERS} (path, adder) VALUES (?, ?) ON CONFLICT(path, adder) DO NOTHING`);
      for (const path of paths) insert.run(path, at.toISOString());
      for (const row of adders) insertAdder.run(row.path, row.adder);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may have ended the transaction. */ }
      throw error;
    }
  }

  /** `sqlite3 '<database>' 'DROP TABLE agent_writable_directories; DROP TABLE IF EXISTS agent_writable_adders'`, which makes the table anew at the next start, or undefined for a database in memory. */
  resetCommand(): string | undefined {
    const file = databaseFile(this.db);
    return file === undefined ? undefined : `sqlite3 ${shellWord(file)} ${shellWord(`DROP TABLE ${TABLE}; DROP TABLE IF EXISTS agent_writable_adders`)}`;
  }

  /** `sqlite3 '<database>' 'DELETE FROM agent_writable_directories WHERE path IN (...); DELETE FROM agent_writable_adders WHERE path IN (...)'`, each part one shell word in single quotes, or undefined for a database in memory. */
  forgetCommand(paths: readonly string[]): string | undefined {
    const file = databaseFile(this.db);
    if (file === undefined) return undefined;
    return `sqlite3 ${shellWord(file)} ${shellWord(`DELETE FROM ${TABLE} WHERE path IN (${paths.map(sqlText).join(', ')}); DELETE FROM ${ADDERS} WHERE path IN (${paths.map(sqlText).join(', ')})`)}`;
  }
}
