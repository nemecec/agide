import type { Caller } from '../../commands/types';
import type { Unsubscribe } from '../../events/EventBus';
import type { SessionId } from '../../session/types';
import { InMemoryLeaseService, type InMemoryLeaseServiceDeps } from '../InMemoryLeaseService';
import { cleanLine } from '../../inbox/text';
import type { AcquireInput, AcquireResult, AppHolderLabel, AppLeases, CoordEvent, HolderRef, Lease, LeaseService, LeaseSummary, ResourceId, ResourceView } from '../types';
import type { SqliteLeaseLog } from './SqliteLeaseLog';

const UI: Caller = { kind: 'ui' };

/** How long an ended lease stays in memory, so its holder can still ask about it; the log keeps it after that. */
export const FORGET_ENDED_AFTER_MS = 5 * 60_000;
/** The most ended leases one sweep drops. */
export const FORGET_ENDED_PER_SWEEP = 500;

/** A queued request as the pane lists it under its resource. */
export interface QueueEntryView {
  readonly leaseId: string;
  /** 1 is the head of this resource's queue. */
  readonly position: number;
  readonly holderKind: HolderRef['kind'];
  readonly sessionId?: SessionId;
  /** The session's title, cleaned. */
  readonly title?: string;
  readonly label?: AppHolderLabel;
  /** Agent text, shown as data. */
  readonly reason: string;
  readonly amount: number;
  readonly requestedAt: string;
}

export interface SessionLeaseServiceDeps extends InMemoryLeaseServiceDeps {
  /** Where ended leases are written, for the History tab and for the holder that asks after the lease left memory. */
  readonly log: SqliteLeaseLog;
}

/**
 * The lease service of the profile (0050 section 5.3). Leases live in memory by design, so the rules are those of
 * `InMemoryLeaseService`, which holds the queues, sets, offers, holds, questions and books over its ports; this service gives it
 * the ports of the profile (the sessions, the stored definitions, the measured figures, the planner and the lock directory) and
 * writes every lease that ends to the lease log, so the history outlives the app. The log is the in-memory service's archive: a
 * lease that left memory is read back from it by its holder, and `history` lists it.
 */
export class SessionLeaseService implements LeaseService {
  readonly app: AppLeases;
  private readonly inner: InMemoryLeaseService;
  private readonly offLog: Unsubscribe;
  private disposed = false;
  private lost = 0;

  constructor(private readonly deps: SessionLeaseServiceDeps) {
    this.inner = new InMemoryLeaseService({
      ...deps,
      archive: { keep: (lease) => this.keepInLog(lease), find: (leaseId) => deps.log.find(leaseId), list: (query) => deps.log.list(query) },
    });
    this.app = this.inner.app;
    this.offLog = this.inner.subscribe((event) => {
      if (event.type !== 'coord.lease_changed' || event.state !== 'ended') return;
      this.writeLog(this.inner.status(UI, event.leaseId));
    });
  }

  resources(caller: Caller): readonly ResourceView[] {
    return this.inner.resources(caller);
  }

  acquire(caller: Caller, input: AcquireInput, signal?: AbortSignal): Promise<AcquireResult> {
    return this.inner.acquire(caller, input, signal);
  }

  status(caller: Caller, leaseId: string): Lease {
    return this.inner.status(caller, leaseId);
  }

  renew(caller: Caller, leaseId: string, input: { readonly minutes?: number; readonly reportedUse?: number }): Lease {
    return this.inner.renew(caller, leaseId, input);
  }

  release(caller: Caller, leaseId: string): Lease {
    return this.inner.release(caller, leaseId);
  }

  revoke(leaseId: string, message?: string, expected?: { state: Lease['state']; resourceIds: readonly string[] }): Lease {
    return this.inner.revoke(leaseId, message, expected);
  }

  moveToFront(leaseId: string): void {
    this.inner.moveToFront(leaseId);
  }

  setPaused(resourceId: ResourceId, paused: boolean): void {
    this.inner.setPaused(resourceId, paused);
  }

  sessionEnded(sessionId: SessionId): void {
    this.inner.sessionEnded(sessionId);
  }

  resourceRemoved(resourceId: ResourceId): void {
    this.inner.resourceRemoved(resourceId);
  }

  forgetEnded(before: Date, limit?: number): number {
    return this.inner.forgetEnded(before, limit);
  }

  /**
   * For the module's sweep: drops the leases that ended more than `FORGET_ENDED_AFTER_MS` ago, writing each to the log unless its
   * row is there, and removes the log rows past the retention.
   */
  forgetOldEnded(): number {
    const forgotten = this.inner.forgetEnded(new Date(this.deps.clock.now().getTime() - FORGET_ENDED_AFTER_MS), FORGET_ENDED_PER_SWEEP);
    try {
      this.deps.log.prune();
    } catch (error) {
      console.warn(`coord: the lease log was not pruned: ${error instanceof Error ? error.message : String(error)}`);
    }
    return forgotten;
  }

  /** The ended leases that left memory without a row in the log, since neither write worked; their holders get `not_found`. */
  lostRecords(): number {
    return this.lost;
  }

  history(query: { readonly since?: string; readonly limit: number }): readonly Lease[] {
    return this.inner.history(query);
  }

  subscribe(listener: (event: CoordEvent) => void): Unsubscribe {
    return this.inner.subscribe(listener);
  }

  /** The queued requests in queue order, as the UI reads them: the pane's queues and the wait alert. */
  waiting(): readonly Lease[] {
    return this.inner.queued().map((entry) => this.inner.status(UI, entry.leaseId));
  }

  /** The queued requests with their queue times, for the stress suite's order check. */
  queued(): readonly { readonly leaseId: string; readonly queueTime: string }[] {
    return this.inner.queued();
  }

  /** The queue of one resource as the pane shows it: position 1 is the head; the session's title cleaned, the reason as data. */
  queueOf(resourceId: ResourceId): readonly QueueEntryView[] {
    return this.waiting()
      .filter((lease) => lease.parts.some((part) => part.resourceId === resourceId))
      .map((lease, index) => {
        const holder = lease.holder;
        return {
          leaseId: lease.leaseId,
          position: index + 1,
          holderKind: holder.kind,
          reason: lease.reason,
          amount: lease.parts.find((part) => part.resourceId === resourceId)?.amount ?? 0,
          requestedAt: lease.requestedAt,
          ...(holder.kind === 'session' ? { sessionId: holder.sessionId, title: cleanLine(this.deps.sessions.info(holder.sessionId)?.title ?? '') } : {}),
          ...(holder.kind === 'app' ? { label: holder.label } : {}),
        };
      });
  }

  /** Each session's held, offered and queued leases, for the chips of the tree. */
  summaries(): readonly LeaseSummary[] {
    const bySession = new Map<SessionId, { holds: number; waits: boolean; resourceIds: Set<ResourceId> }>();
    const add = (lease: Lease): void => {
      if (lease.holder.kind !== 'session') return;
      const summary = bySession.get(lease.holder.sessionId) ?? { holds: 0, waits: false, resourceIds: new Set<ResourceId>() };
      if (lease.state === 'queued') summary.waits = true;
      else summary.holds += 1;
      for (const part of lease.parts) summary.resourceIds.add(part.resourceId);
      bySession.set(lease.holder.sessionId, summary);
    };
    for (const lease of this.live()) add(lease);
    return [...bySession.entries()].map(([sessionId, summary]) => ({ sessionId, holds: summary.holds, waits: summary.waits, resourceIds: [...summary.resourceIds].sort() }));
  }

  /**
   * App quit. The inner service ends the app's leases; the leases of the sessions and the user that are still held, offered or
   * queued end with the app, so they are written to the log as ended `app_stopped` now. Nothing is granted after the dispose.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.inner.dispose();
    this.offLog();
    const endedAt = this.deps.clock.now().toISOString();
    for (const lease of this.live()) this.writeLog({ ...lease, state: 'ended', endReason: 'app_stopped', endedAt });
  }

  /** The held and offered leases, then the queued requests in queue order. */
  private live(): Lease[] {
    const ids = new Set<string>();
    for (const view of this.inner.resources(UI)) for (const holder of view.holders) if (holder.leaseId !== undefined) ids.add(holder.leaseId);
    for (const entry of this.inner.queued()) ids.add(entry.leaseId);
    return [...ids].map((id) => this.inner.status(UI, id)).filter((lease) => lease.state !== 'ended');
  }

  /**
   * A lease that leaves memory is written once more unless its row is there. When that fails too it is counted as lost and still
   * leaves memory: keeping it would retry it at every sweep and hold up the leases that ended after it.
   */
  private keepInLog(lease: Lease): void {
    try {
      this.deps.log.keep(lease);
    } catch (error) {
      this.lost += 1;
      console.warn(`coord: lease ${lease.leaseId} left memory with no row in the lease log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private writeLog(lease: Lease): void {
    try {
      this.deps.log.write(lease);
    } catch (error) {
      // The history is for the pane; a failed write must not stop the lease rules.
      console.warn(`coord: lease ${lease.leaseId} not written to the lease log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
