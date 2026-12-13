import type { Label, RefChanges, RefScanEvidence, Relation, SessionRefOffset, SessionRefsStore } from '../import/types';
import { migrate, type Database } from '../store/Store';
import { parseRef } from './extractRefs';
import { hasRowChanges, scanChangesLabels, suppressLabel, externalLabels } from './labels';
import { sessionRefsMigrations } from './sessionRefsMigrations';

export class SqliteSessionRefsStore implements SessionRefsStore {
  constructor(private readonly db: Database, private readonly notify?: (id: string) => void) { migrate(db, 'sessionrefs', sessionRefsMigrations); }

  private write<T>(work: () => T): T {
    this.db.exec('SAVEPOINT sessionrefs_write');
    try {
      return work();
    } catch (error) {
      this.db.exec('ROLLBACK TO sessionrefs_write');
      throw error;
    } finally { this.db.exec('RELEASE sessionrefs_write'); }
  }

  private apply(sessionId: string, changes: RefChanges): void {
    const drop = this.db.prepare('DELETE FROM session_refs WHERE session_id=? AND ref_kind=? AND ref_key=? AND relation=?');
    for (const row of changes.removed) drop.run(sessionId, row.refKind, row.refKey, row.relation);
    const save = this.db.prepare(`INSERT INTO session_refs(session_id,ref_kind,ref_key,relation,added_by,in_user_message,suppressed,first_seen_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(session_id,ref_kind,ref_key,relation) DO UPDATE SET
      added_by=excluded.added_by, in_user_message=excluded.in_user_message, suppressed=excluded.suppressed, first_seen_at=excluded.first_seen_at`);
    for (const row of changes.updated) save.run(sessionId, row.refKind, row.refKey, row.relation, row.addedBy, +row.inUserMessage, +row.suppressed, row.firstSeenAt);
  }

  commitScan(sessionId: string, changes: RefChanges, checkpoint: SessionRefOffset): void {
    const changed = this.write(() => {
      const changed = this.notify && hasRowChanges(changes) && scanChangesLabels(this.labelsOf(sessionId), changes);
      this.apply(sessionId, changes);
      this.setOffset(sessionId, checkpoint);
      return changed;
    });
    if (changed) this.notify?.(sessionId);
  }

  private merge(sessionId: string, labels: readonly Label[], handEdit: boolean, source?: 'task-start') {
    const write = this.write(() => {
      const write = externalLabels(this.labelsOf(sessionId), labels, handEdit, this.evidenceOf(sessionId), source);
      this.apply(sessionId, write.changes);
      if (write.evidence) this.setEvidence(sessionId, write.evidence);
      return write;
    });
    if (hasRowChanges(write.changes)) this.notify?.(sessionId);
    return write.result;
  }

  upsert(sessionId: string, labels: readonly Label[], source?: 'task-start') {
    return this.merge(sessionId, labels, false, source);
  }
  set(sessionId: string, label: Label) { return this.merge(sessionId, [label], true); }

  remove(sessionId: string, ref: string, relation: Relation) {
    const { changes, result } = this.write(() => {
      const write = suppressLabel(this.labelsOf(sessionId), ref, relation, this.evidenceOf(sessionId)?.taskLabels);
      this.apply(sessionId, write.changes);
      return write;
    });
    if (hasRowChanges(changes)) this.notify?.(sessionId);
    return result;
  }

  labelsOf(sessionId: string): Label[] {
    const rows = this.db.prepare(`SELECT ref_kind AS refKind, ref_key AS refKey, relation, added_by AS addedBy,
      in_user_message AS inUserMessage, suppressed, first_seen_at AS firstSeenAt FROM session_refs WHERE session_id=? ORDER BY rowid`).all(sessionId);
    return rows.map(row => ({ refKind: row.refKind as Label['refKind'], refKey: String(row.refKey), relation: row.relation as Relation,
      addedBy: row.addedBy as Label['addedBy'], firstSeenAt: String(row.firstSeenAt), inUserMessage: !!row.inUserMessage, suppressed: !!row.suppressed }));
  }

  find(query: { ref?: string; relation?: Relation }): string[] {
    const terms = ['suppressed=0'];
    const args: string[] = [];
    if (query.ref !== undefined) {
      const ref = parseRef(query.ref);
      if (!ref) return [];
      terms.push('ref_kind=? AND ref_key=?');
      args.push(ref.kind, ref.key);
    }
    if (query.relation) { terms.push('relation=?'); args.push(query.relation); }
    return this.db.prepare('SELECT DISTINCT session_id FROM session_refs WHERE ' + terms.join(' AND ') + ' ORDER BY session_id')
      .all(...args).map(row => String(row.session_id));
  }

  deleteSession(sessionId: string): void {
    const removed = this.write(() => {
      const rows = this.db.prepare('DELETE FROM session_refs WHERE session_id=?').run(sessionId);
      this.db.prepare('DELETE FROM session_ref_evidence WHERE session_id=?').run(sessionId);
      this.db.prepare('DELETE FROM session_ref_scan WHERE session_id=?').run(sessionId);
      return rows.changes;
    });
    if (removed) this.notify?.(sessionId);
  }

  hasScanned(sessionId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM session_ref_scan WHERE session_id=?').get(sessionId);
  }

  offsetOf(sessionId: string): SessionRefOffset | undefined {
    const row = this.db.prepare(`SELECT path, offset, mtime_ms, fingerprint, identity, evidence FROM session_ref_scan
      LEFT JOIN session_ref_evidence USING(session_id) WHERE session_id=?`).get(sessionId);
    if (!row) return;
    const value: SessionRefOffset = { path: String(row.path), offset: Number(row.offset), mtimeMs: Number(row.mtime_ms) };
    if (typeof row.fingerprint === 'string') value.fingerprint = row.fingerprint;
    if (typeof row.identity === 'string') value.identity = row.identity;
    if (typeof row.evidence === 'string') value.evidence = JSON.parse(row.evidence) as RefScanEvidence;
    return value;
  }

  evidenceOf(sessionId: string): RefScanEvidence | undefined {
    const json = this.db.prepare('SELECT evidence FROM session_ref_evidence WHERE session_id=?').get(sessionId)?.evidence;
    return typeof json === 'string' ? JSON.parse(json) as RefScanEvidence : undefined;
  }

  private setEvidence(sessionId: string, evidence?: RefScanEvidence): void {
    if (!evidence) {
      this.db.prepare('DELETE FROM session_ref_evidence WHERE session_id=?').run(sessionId);
      return;
    }
    this.db.prepare(`INSERT INTO session_ref_evidence(session_id,evidence) VALUES (?,?)
      ON CONFLICT(session_id) DO UPDATE SET evidence=excluded.evidence`).run(sessionId, JSON.stringify(evidence));
  }

  setOffset(sessionId: string, value: SessionRefOffset): void {
    this.write(() => {
      this.db.prepare(`INSERT INTO session_ref_scan(session_id,path,offset,mtime_ms,fingerprint,identity) VALUES (?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
        path=excluded.path, offset=excluded.offset, mtime_ms=excluded.mtime_ms, fingerprint=excluded.fingerprint, identity=excluded.identity`)
        .run(sessionId, value.path, value.offset, value.mtimeMs, value.fingerprint ?? null, value.identity ?? null);
      this.setEvidence(sessionId, value.evidence);
    });
  }
}
