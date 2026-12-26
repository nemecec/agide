import { z } from 'zod';
import type { Database } from '../../store/Store';
import type { EndedLeaseArchive } from '../InMemoryLeaseService';
import { storedJson } from '../storedJson';
import { LEASE_LOG_DAYS, type AppHolderLabel, type HolderRef, type Lease, type LeaseEndReason, type LeasePart } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;
const partsSchema: z.ZodType<LeasePart[]> = z.array(z.object({ resourceId: z.string(), amount: z.number() }));

interface Row {
  lease_id: string;
  parts: string;
  holder_kind: 'session' | 'app' | 'user';
  holder_session_id: string | null;
  holder_label: string | null;
  holder_run_id: string | null;
  reason: string;
  requested_at: string;
  granted_at: string | null;
  ended_at: string;
  end_reason: LeaseEndReason;
  reported_use: number | null;
  user_message: string | null;
}

/**
 * The history of ended leases in `coord_lease_log` (0050 section 5.7) for the History tab of the pane, kept for `LEASE_LOG_DAYS`,
 * with the run of an app holder and the user's message of a revoke. A lease whose parts cannot be read is listed without parts.
 * Migration 1 of module `coord` must have run.
 */
export class SqliteLeaseLog implements EndedLeaseArchive {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date,
  ) {}

  /** Writes an ended lease; a lease that has not ended is not written. Rows older than the retention go first. */
  write(lease: Lease): void {
    this.insert(lease, 'REPLACE');
  }

  /**
   * Writes an ended lease that leaves the memory of the lease service unless its row is there: every lease is written when it
   * ends, and this repeats a write that failed then.
   */
  keep(lease: Lease): void {
    this.insert(lease, 'IGNORE');
  }

  /** An ended lease inside the retention; rows past it go at the next write or sweep. */
  find(leaseId: string): Lease | undefined {
    const row = this.db.prepare('SELECT * FROM coord_lease_log WHERE lease_id = ? AND ended_at >= ?').get(leaseId, this.cutoff()) as unknown as Row | undefined;
    return row === undefined ? undefined : leaseOf(row);
  }

  /** Ended leases inside the retention, newest first. */
  list(query: { readonly since?: string | undefined; readonly limit: number }): Lease[] {
    const since = query.since !== undefined && query.since > this.cutoff() ? query.since : this.cutoff();
    const rows = this.db
      .prepare('SELECT * FROM coord_lease_log WHERE ended_at >= ? ORDER BY ended_at DESC, lease_id LIMIT ?')
      .all(since, query.limit) as unknown as Row[];
    return rows.map(leaseOf);
  }

  /** Removes the rows that ended before the retention; returns how many. */
  prune(): number {
    return Number(this.db.prepare('DELETE FROM coord_lease_log WHERE ended_at < ?').run(this.cutoff()).changes);
  }

  private cutoff(): string {
    return new Date(this.now().getTime() - LEASE_LOG_DAYS * DAY_MS).toISOString();
  }

  private insert(lease: Lease, conflict: 'REPLACE' | 'IGNORE'): void {
    if (lease.state !== 'ended' || lease.endReason === undefined || lease.endedAt === undefined) return;
    this.prune();
    const holder = lease.holder;
    this.db
      .prepare(
        `INSERT OR ${conflict} INTO coord_lease_log (lease_id, parts, holder_kind, holder_session_id, holder_label, holder_run_id, reason, requested_at, granted_at,
         ended_at, end_reason, reported_use, user_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        lease.leaseId,
        JSON.stringify(lease.parts.map((part) => ({ resourceId: part.resourceId, amount: part.amount }))),
        holder.kind,
        holder.kind === 'session' ? holder.sessionId : null,
        holder.kind === 'app' ? holder.label : null,
        holder.kind === 'app' ? holder.runId : null,
        lease.reason,
        lease.requestedAt,
        lease.grantedAt ?? null,
        lease.endedAt,
        lease.endReason,
        lease.reportedUse ?? null,
        lease.userMessage ?? null,
      );
  }
}

function leaseOf(row: Row): Lease {
  const holder: HolderRef =
    row.holder_kind === 'session'
      ? { kind: 'session', sessionId: row.holder_session_id ?? '' }
      : row.holder_kind === 'app'
        ? { kind: 'app', label: row.holder_label as AppHolderLabel, runId: row.holder_run_id ?? '' }
        : { kind: 'user' };
  return {
    leaseId: row.lease_id,
    holder,
    parts: storedJson(partsSchema, row.parts) ?? [],
    reason: row.reason,
    state: 'ended',
    endReason: row.end_reason,
    requestedAt: row.requested_at,
    ...(row.granted_at === null ? {} : { grantedAt: row.granted_at }),
    endedAt: row.ended_at,
    ...(row.reported_use === null ? {} : { reportedUse: row.reported_use }),
    ...(row.user_message === null ? {} : { userMessage: row.user_message }),
  };
}
