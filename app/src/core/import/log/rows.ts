import { randomUUID } from 'node:crypto';
import { PAGE, type ImportLog, type ImportRow, type NewImportRow } from '../types';

export type Outcome = Parameters<ImportLog['finish']>[1];

export function pendingBatch(rows: readonly NewImportRow[], requestedAt: string): ImportRow[] {
  const request = randomUUID();
  return rows.map(row => ({ ...row, requestedAt, importId: request + ':' + randomUUID(), state: 'pending' }));
}

export function page(rows: ImportRow[]) {
  if (rows.length <= PAGE) return { rows };
  const last = rows[PAGE - 1]!;
  return { rows: rows.slice(0, PAGE), next: last.requestedAt + '|' + last.importId };
}

export function history(rows: readonly ImportRow[], ids: readonly string[]): ReturnType<ImportLog['importedIds']> {
  const wanted = new Set(ids.map(id => id.toLowerCase()));
  const hits = new Map<string, { at: string; targetProfileId: string; state: ImportRow['state'] }[]>();
  for (const row of rows) {
    for (const id of new Set([row.sourceSessionId.toLowerCase(), row.resultSessionId?.toLowerCase()])) {
      if (id === undefined || !wanted.has(id)) continue;
      const entries = hits.get(id) ?? [];
      entries.push({ at: row.finishedAt ?? row.requestedAt, targetProfileId: row.targetProfile, state: row.state });
      hits.set(id, entries);
    }
  }
  const requested: typeof hits = new Map();
  for (const id of ids) {
    const entries = hits.get(id.toLowerCase());
    if (entries) requested.set(id, entries);
  }
  return requested;
}
