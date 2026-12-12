import type { ImportLog, ImportRow, NewImportRow } from '../types';
import { history, page, pendingBatch, type Outcome } from './rows';

function compare(a: ImportRow, b: ImportRow) {
  return a.requestedAt.localeCompare(b.requestedAt) || a.importId.localeCompare(b.importId);
}

export class MemoryImportLog implements ImportLog {
  private readonly rows = new Map<string, ImportRow>();
  constructor(private readonly now = () => new Date()) { }

  enqueue(input: readonly NewImportRow[]) {
    const at = this.now().toISOString();
    return pendingBatch(input, at).map(row => {
      this.rows.set(row.importId, row);
      return row.importId;
    });
  }
  claim(profileId: string) {
    const jobs: ImportRow[] = [];
    for (const row of this.rows.values()) {
      if (row.targetProfile !== profileId || row.state !== 'pending') continue;
      const job = { ...row, state: 'running' as const };
      this.rows.set(row.importId, job);
      jobs.push(job);
    }
    return jobs.sort(compare);
  }
  resetRunning(profileId: string) {
    for (const row of this.rows.values()) {
      if (row.targetProfile === profileId && row.state === 'running') this.rows.set(row.importId, { ...row, state: 'pending' });
    }
  }
  finish(id: string, outcome: Outcome) {
    const row = this.rows.get(id);
    if (row?.state === 'running') this.rows.set(id, { ...row, ...outcome, finishedAt: this.now().toISOString() });
  }
  stop(id: string) {
    const row = this.rows.get(id);
    if (row?.state !== 'pending') return false;
    this.rows.set(id, { ...row, state: 'cancelled', finishedAt: this.now().toISOString() });
    return true;
  }
  importedIds(ids: readonly string[]) {
    return history([...this.rows.values()].filter(r => ['pending', 'running', 'imported'].includes(r.state)).sort(compare).reverse(), ids);
  }
  list(profileId: string, ownFolder: string | undefined, cursor?: string) {
    return page([...this.rows.values()].filter(r =>
      (r.targetProfile === profileId || r.sourceFolder === ownFolder) && (cursor === undefined || r.requestedAt + '|' + r.importId < cursor)
    ).sort(compare).reverse());
  }
  byIds(ids: readonly string[]) {
    const rows: ImportRow[] = [];
    for (const id of new Set(ids)) {
      const row = this.rows.get(id);
      if (row) rows.push(row);
    }
    return rows;
  }
  remove(ids: readonly string[]) {
    let count = 0;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row && row.state !== 'pending' && row.state !== 'running' && this.rows.delete(id)) count++;
    }
    return count;
  }
}
