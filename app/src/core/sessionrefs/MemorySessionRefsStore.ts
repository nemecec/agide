import type { Label, RefChanges, RefScanEvidence, Relation, SessionRefOffset, SessionRefsStore } from '../import/types';
import { parseRef } from './extractRefs';
import { hasRowChanges, scanChangesLabels, suppressLabel, externalLabels, labelId } from './labels';

export class MemorySessionRefsStore implements SessionRefsStore {
  constructor(private readonly notify?: (id: string) => void) {}

  private readonly rows = new Map<string, Map<string, Label>>();
  private readonly evidence = new Map<string, RefScanEvidence>();
  private readonly offsets = new Map<string, SessionRefOffset>();

  private apply(sessionId: string, changes: RefChanges): void {
    if (!hasRowChanges(changes)) return;
    const rows = this.rows.get(sessionId) ?? new Map<string, Label>();
    for (const row of changes.removed) rows.delete(labelId(row));
    for (const row of changes.updated) rows.set(labelId(row), { ...row });
    this.rows.set(sessionId, rows);
  }

  commitScan(sessionId: string, changes: RefChanges, checkpoint: SessionRefOffset): void {
    const changed = this.notify && hasRowChanges(changes) && scanChangesLabels(this.labelsOf(sessionId), changes);
    this.setOffset(sessionId, checkpoint);
    this.apply(sessionId, changes);
    if (changed) this.notify?.(sessionId);
  }

  private merge(sessionId: string, labels: readonly Label[], handEdit: boolean, source?: 'task-start') {
    const write = externalLabels(this.labelsOf(sessionId), labels, handEdit, this.evidence.get(sessionId), source);
    if (write.evidence) this.evidence.set(sessionId, write.evidence);
    this.apply(sessionId, write.changes);
    if (hasRowChanges(write.changes)) this.notify?.(sessionId);
    return write.result;
  }

  upsert(sessionId: string, labels: readonly Label[], source?: 'task-start') {
    return this.merge(sessionId, labels, false, source);
  }
  set(sessionId: string, label: Label) { return this.merge(sessionId, [label], true); }

  remove(sessionId: string, ref: string, relation: Relation) {
    const { changes, result } = suppressLabel(this.labelsOf(sessionId), ref, relation, this.evidence.get(sessionId)?.taskLabels);
    this.apply(sessionId, changes);
    if (hasRowChanges(changes)) this.notify?.(sessionId);
    return result;
  }

  labelsOf(sessionId: string): Label[] {
    return Array.from(this.rows.get(sessionId)?.values() ?? [], row => ({ ...row }));
  }

  find(query: { ref?: string; relation?: Relation }): string[] {
    const key = query.ref === undefined ? undefined : parseRef(query.ref)?.key;
    return Array.from(this.rows.keys()).filter(id => this.labelsOf(id).some(row =>
      !row.suppressed && (query.ref === undefined || row.refKey === key) && (!query.relation || row.relation === query.relation))).sort();
  }

  deleteSession(sessionId: string): void {
    const hadRows = this.rows.get(sessionId)?.size;
    this.rows.delete(sessionId);
    this.offsets.delete(sessionId);
    this.evidence.delete(sessionId);
    if (hadRows) this.notify?.(sessionId);
  }
  hasScanned(sessionId: string): boolean { return this.offsets.has(sessionId); }
  evidenceOf(sessionId: string) { return structuredClone(this.evidence.get(sessionId)); }
  offsetOf(sessionId: string): SessionRefOffset | undefined {
    const offset = this.offsets.get(sessionId);
    const evidence = this.evidenceOf(sessionId);
    return offset && { ...offset, ...(evidence && { evidence }) };
  }
  setOffset(sessionId: string, value: SessionRefOffset): void {
    const { evidence, ...offset } = value;
    this.offsets.set(sessionId, offset);
    if (evidence) this.evidence.set(sessionId, structuredClone(evidence));
    else this.evidence.delete(sessionId);
  }
}
