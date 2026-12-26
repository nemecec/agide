import type { AuditEntry } from '../../../core/assistant/types';
export const PAGE = 50;
export const LIST_MAX = 200;
export type KindFilter = 'all' | 'starts' | 'tree' | 'own';
export type ResultFilter = 'all' | 'ok' | 'refused' | 'failed';
export function filterRows(rows: readonly AuditEntry[], kind: KindFilter, result: ResultFilter): AuditEntry[] {
  return rows.filter(row => (result === 'all' || row.outcome === result) && (kind === 'all' ||
    (kind === 'starts' ? row.command === 'assistant_launch' : kind === 'tree' ? row.command === 'assistant_organise' :
      row.command !== 'assistant_launch' && row.command !== 'assistant_organise')));
}
export function nextLimit(read: number, held: number): number {
  return Math.min(LIST_MAX, Math.max(0, held - read) + PAGE);
}
export function coversLoaded(read: readonly AuditEntry[], held: readonly AuditEntry[]): boolean {
  return held.length === 0 || read.some(row => row.auditId === held.at(-1)?.auditId);
}
export function reloadedRows(read: readonly AuditEntry[], held: readonly AuditEntry[]): { readonly rows: readonly AuditEntry[]; readonly cut: boolean } {
  const last = read.findIndex(row => row.auditId === held.at(-1)?.auditId);
  return last < 0 ? { rows: read, cut: false } : { rows: read.slice(0, last + 1), cut: last < read.length - 1 };
}
