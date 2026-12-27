import type { Database } from './Store';

/** Cleanup must preserve the error that made the write fail. */
export function rollback(db: Pick<Database, 'isTransaction' | 'exec'>, savepoint?: string): void {
  try {
    if (!db.isTransaction) return;
    if (savepoint === undefined) db.exec('ROLLBACK');
    else {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    }
  } catch { /* SQLite can end the transaction while reporting a write failure. */ }
}
