import type { DatabaseSync } from 'node:sqlite';
import { PAGE, type ImportLog, type ImportRow, type NewImportRow } from '../types';
import { history, page, pendingBatch, type Outcome } from './rows';

export function immediate<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const columns = `import_id AS importId, source_session_id AS sourceSessionId, source_folder AS sourceFolder,
  source_email AS sourceEmail, source_org AS sourceOrg, source_cwd AS sourceCwd, source_title AS sourceTitle,
  target_profile AS targetProfile, new_session_id AS newSessionId, mode, target_folder_id AS targetFolderId,
  folder_title AS folderTitle, state, requested_at AS requestedAt, finished_at AS finishedAt,
  result_session_id AS resultSessionId, result_leaf_id AS resultLeafId, error`;
function readRow(row: Record<string, unknown>): ImportRow {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as unknown as ImportRow;
}
export class SqliteImportLog implements ImportLog {
  constructor(private readonly db: DatabaseSync, private readonly now = () => new Date()) { }
  enqueue(rows: readonly NewImportRow[]) {
    const insert = this.db.prepare(`INSERT INTO imports (import_id,source_session_id,source_folder,source_email,source_org,
      source_cwd,source_title,target_profile,new_session_id,mode,target_folder_id,folder_title,state,requested_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`);
    const at = this.now().toISOString();
    return immediate(this.db, () => pendingBatch(rows, at).map(r => {
      insert.run(r.importId, r.sourceSessionId, r.sourceFolder, r.sourceEmail ?? null, r.sourceOrg ?? null, r.sourceCwd, r.sourceTitle,
        r.targetProfile, r.newSessionId, r.mode, r.targetFolderId ?? null, r.folderTitle ?? null, at);
      return r.importId;
    }));
  }
  /** Saves the chosen folder for the whole request before adopting its first session. */
  folderFor(row: ImportRow, create: () => string): string {
    if (row.targetFolderId !== undefined) return row.targetFolderId;
    return immediate(this.db, () => {
      const current = this.db.prepare('SELECT target_folder_id FROM imports WHERE import_id=?').get(row.importId);
      if (typeof current?.['target_folder_id'] === 'string') return current['target_folder_id'];
      const folder = create();
      const requestPrefix = row.importId.split(':', 1)[0] + ':';
      this.db.prepare(`UPDATE imports SET target_folder_id=?
        WHERE target_profile=? AND folder_title IS ? AND target_folder_id IS NULL AND state IN ('pending','running')
        AND (import_id=? OR instr(import_id, ?) = 1)`).run(folder, row.targetProfile, row.folderTitle ?? null, row.importId, requestPrefix);
      return folder;
    });
  }

  claim(profileId: string) {
    return immediate(this.db, () => {
      const jobs = this.db.prepare(`SELECT ${columns} FROM imports WHERE target_profile=? AND state='pending' ORDER BY requested_at, import_id`).all(profileId);
      const take = this.db.prepare("UPDATE imports SET state='running' WHERE import_id=? AND state='pending'");
      const claimed: ImportRow[] = [];
      for (const job of jobs.map(readRow)) {
        if (take.run(job.importId).changes === 1) claimed.push({ ...job, state: 'running' });
      }
      return claimed;
    });
  }
  resetRunning(profileId: string) {
    this.db.prepare("UPDATE imports SET state='pending' WHERE target_profile=? AND state='running'").run(profileId);
  }
  finish(id: string, outcome: Outcome) {
    this.db.prepare(`UPDATE imports SET state=?, finished_at=?, result_session_id=?, result_leaf_id=?, error=?
      WHERE import_id=? AND state='running'`).run(outcome.state, this.now().toISOString(), outcome.resultSessionId ?? null, outcome.resultLeafId ?? null, outcome.error ?? null, id);
  }
  stop(id: string) {
    return this.db.prepare("UPDATE imports SET state='cancelled', finished_at=? WHERE import_id=? AND state='pending'").run(this.now().toISOString(), id).changes === 1;
  }
  importedIds(ids: readonly string[]) {
    const rows = this.db.prepare(`WITH wanted AS (SELECT lower(value) FROM json_each(?))
      SELECT ${columns} FROM imports WHERE state IN ('pending','running','imported')
      AND (lower(source_session_id) IN wanted OR lower(result_session_id) IN wanted) ORDER BY requested_at DESC, import_id DESC`).all(JSON.stringify(ids));
    return history(rows.map(readRow), ids);
  }
  list(profileId: string, ownFolder: string | undefined, cursor?: string) {
    const rows = this.db.prepare(`SELECT ${columns} FROM imports WHERE (target_profile=? OR source_folder=?)
      AND (? IS NULL OR requested_at || '|' || import_id < ?) ORDER BY requested_at DESC, import_id DESC LIMIT ?`)
      .all(profileId, ownFolder ?? null, cursor ?? null, cursor ?? null, PAGE + 1);
    return page(rows.map(readRow));
  }
  byIds(ids: readonly string[]) {
    return this.db.prepare(`SELECT ${columns} FROM imports WHERE import_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)).map(readRow);
  }
  remove(ids: readonly string[]) {
    return Number(this.db.prepare("DELETE FROM imports WHERE import_id IN (SELECT value FROM json_each(?)) AND state IN ('failed','imported','cancelled')").run(JSON.stringify(ids)).changes);
  }
  dataVersion() {
    return Number(this.db.prepare('PRAGMA data_version').get()!['data_version']);
  }
  close() { this.db.close(); }
}
