import { randomUUID } from 'node:crypto';
import type { Caller } from '../commands/types';
import type { Unsubscribe } from '../events/EventBus';
import type { NoticeDelivery } from '../inbox/delivery/types';
import { cleanLine } from '../inbox/text';
import type { SessionId } from '../session/types';
import { NO_MACHINE_LOCKS, type MachineBooking, type MachineLocks, type MachineWaiting } from './machineLocks';
import { availableAmount, grantExpiry, holdLimits, outstandingOf, renewal, type LocalBooks } from './rules';
import type { CoordSettings } from './settings';
import {
  APP_AGENTS_REFUSAL,
  CoordError,
  LEASE_LOG_DAYS,
  LEASES_HELD_PER_SESSION,
  QUEUED_NOTE,
  endLines,
  noReadingNote,
  heldRefusalMessage,
  holdEndLines,
  offerLines,
  yieldLines,
  yieldRecordId,
  type AcquireInput,
  type AcquireResult,
  type AppHolderLabel,
  type AppLeases,
  type CoordClock,
  type CoordEvent,
  type CoordSessions,
  type HolderRef,
  type HolderView,
  type Lease,
  type LeaseEndReason,
  type LeasePart,
  type LeaseService,
  type Measurer,
  type ResourceDefinition,
  type ResourceId,
  type ResourceSource,
  type ResourceView,
} from './types';

export interface InMemoryLeaseServiceDeps {
  readonly clock: CoordClock;
  readonly settings: () => CoordSettings;
  readonly resources: ResourceSource;
  readonly sessions: CoordSessions;
  readonly delivery: NoticeDelivery;
  readonly measurer: Measurer;
  /** The lock directory of the machine; `NO_MACHINE_LOCKS` when absent. */
  readonly machine?: MachineLocks;
  /** Where an ended lease is read back after it left memory; an `InMemoryEndedLeases` when absent. */
  readonly archive?: EndedLeaseArchive;
}

/** The ended leases that left the memory of the service: read back by id for their holder, and listed for the history. */
export interface EndedLeaseArchive {
  /** Called when the service drops an ended lease from memory; an archive that already holds every ended lease does nothing. */
  keep(lease: Lease): void;
  find(leaseId: string): Lease | undefined;
  /** Newest first, within `LEASE_LOG_DAYS`. */
  list(query: { readonly since?: string; readonly limit: number }): readonly Lease[];
}

/** The fields of an ended lease that the lease log keeps; a lease read back from an archive carries these only. */
export function archivedLease(lease: Lease): Lease {
  return {
    leaseId: lease.leaseId,
    holder: lease.holder,
    parts: lease.parts.map((part) => ({ resourceId: part.resourceId, amount: part.amount })),
    reason: lease.reason,
    state: lease.state,
    ...(lease.endReason === undefined ? {} : { endReason: lease.endReason }),
    requestedAt: lease.requestedAt,
    ...(lease.grantedAt === undefined ? {} : { grantedAt: lease.grantedAt }),
    ...(lease.endedAt === undefined ? {} : { endedAt: lease.endedAt }),
    ...(lease.reportedUse === undefined ? {} : { reportedUse: lease.reportedUse }),
    ...(lease.userMessage === undefined ? {} : { userMessage: lease.userMessage }),
  };
}

/** The archive of a service with no lease log: the dropped leases by id, with the fields of the log, kept for `LEASE_LOG_DAYS`. */
export class InMemoryEndedLeases implements EndedLeaseArchive {
  private readonly leases = new Map<string, Lease>();

  constructor(private readonly clock: CoordClock) {}

  keep(lease: Lease): void {
    this.prune();
    this.leases.set(lease.leaseId, archivedLease(lease));
  }

  find(leaseId: string): Lease | undefined {
    this.prune();
    return this.leases.get(leaseId);
  }

  list(query: { readonly since?: string; readonly limit: number }): readonly Lease[] {
    this.prune();
    return [...this.leases.values()]
      .filter((lease) => query.since === undefined || (lease.endedAt ?? '') >= query.since)
      .sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''))
      .slice(0, query.limit);
  }

  private prune(): void {
    const cutoff = this.clock.now().getTime() - LEASE_LOG_DAYS * 24 * 60 * MINUTE_MS;
    for (const [id, lease] of this.leases) if (Date.parse(lease.endedAt ?? '') < cutoff) this.leases.delete(id);
  }
}

interface Entry {
  lease: Lease;
  readonly minutes: number | undefined;
  bookings: MachineBooking[];
  /** When the holder last acted on the lease (a renewal), for the idle rule. */
  activeAt: number;
  /** The end reason of an open question: `idle` or `max_hold`. */
  yieldReason?: 'idle' | 'max_hold';
  /** Which question is open: `waiter` names a waiting request (amendment 2); `hold_end` only says the hold ends. */
  yieldKind?: 'waiter' | 'hold_end';
  /**
   * The time that orders a queued request against the requests of other profiles: its request time, earlier when the user moved
   * it ahead of older requests, and never earlier than the request in front of it in this profile's queue.
   */
  queueTime: string;
  /** The waiting markers of a queued request on the machine, one per part; none while a local reason holds the request back. */
  waitMarks: MachineWaiting[];
  /** A write of the lease's rows answered `busy`: the sweep and the next renewal write them again. */
  ledgerStale?: boolean;
  /** Ended because its session is outside the folder of one of its resources, for the answer of the call that waits. */
  leftScope?: boolean;
  /** Set while the call that asked waits: a grant goes to it at once, with no offer. */
  waiter?: () => void;
}

const SWEEP_MS = 1000;
const MINUTE_MS = 60_000;
const LIVE = new Set(['queued', 'offered', 'held']);

/**
 * The lease rules of 0050 section 5.3 and amendments 2 and 3 in memory: FIFO queues per resource with one order across them,
 * sets granted together, no waiting while holding, offers with a claim window that starts at delivery, holds and renewals, the
 * question before the idle rule and the hold maximum end a lease, the counted books, and the machine locks and waiting markers
 * of other profiles. A request of another profile counts as a waiter for the hold maximum, the renewal past it and the idle rule,
 * and no request is granted ahead of a request of another profile with an earlier queue time for one of its resources; that
 * profile's service grants its own request at its next sweep. A request that a local reason holds back blocks nobody. A sweep runs every second while a lease has not ended. `SessionLeaseService` passes the same suite.
 */
export class InMemoryLeaseService implements LeaseService {
  /** The app's own work in the same queue. */
  readonly app: AppLeases;
  private readonly entries = new Map<string, Entry>();
  /** The ended leases sorted by their end time, equal ends in the order they ended, so a forget walks only what it removes. */
  private readonly ended: { readonly leaseId: string; readonly endedAt: number }[] = [];
  private readonly archive: EndedLeaseArchive;
  /** The queued leases in one order across every queue. */
  private queue: string[] = [];
  private readonly paused = new Map<ResourceId, boolean>();
  private readonly listeners = new Set<(event: CoordEvent) => void>();
  private readonly machine: MachineLocks;
  private stopSweep: (() => void) | undefined;
  private disposed = false;

  constructor(private readonly deps: InMemoryLeaseServiceDeps) {
    this.machine = deps.machine ?? NO_MACHINE_LOCKS;
    this.archive = deps.archive ?? new InMemoryEndedLeases(deps.clock);
    this.app = { acquire: (label, runId, parts, signal) => this.acquireForApp(label, runId, parts, signal) };
  }

  resources(caller: Caller): readonly ResourceView[] {
    return this.deps.resources
      .list()
      .filter((definition) => this.inResourceScope(caller, definition))
      .map((definition) => this.view(caller, definition));
  }

  async acquire(caller: Caller, input: AcquireInput, signal?: AbortSignal): Promise<AcquireResult> {
    const holder: HolderRef = caller.kind === 'ui' ? { kind: 'user' } : { kind: 'session', sessionId: caller.sessionId };
    const checked = this.checkParts(input.parts, caller);
    if (checked !== undefined) return checked;
    const mine = this.liveOf(holder);
    if (mine.filter((entry) => entry.lease.state !== 'queued').length >= LEASES_HELD_PER_SESSION) {
      return { status: 'refused', reason: 'limit', message: `You hold ${LEASES_HELD_PER_SESSION} leases, the most a session may hold. Release one first.` };
    }
    if (mine.some((entry) => entry.lease.state === 'queued')) {
      return { status: 'refused', reason: 'limit', message: 'You already wait for a lease. Release that request or wait for it.' };
    }
    const entry = this.create(holder, input.parts, cleanLine(input.reason), input.minutes);
    if (this.grantOrForget(entry)) return { status: 'granted', lease: this.snapshot(entry) };
    if (mine.length > 0) {
      this.entries.delete(entry.lease.leaseId);
      const held = [...new Set(mine.flatMap((other) => other.lease.parts.map((part) => part.resourceId)))];
      return { status: 'refused', reason: 'held', message: heldRefusalMessage(held, input.parts.map((part) => part.resourceId)) };
    }
    this.enqueue(entry);
    const settings = this.deps.settings();
    const waitSeconds = Math.min(input.waitSeconds ?? settings.waitSeconds, settings.waitSeconds);
    if (waitSeconds > 0 && signal?.aborted !== true) await this.waitInCall(entry, waitSeconds * 1000, signal);
    const lease = this.snapshot(entry);
    if (lease.state === 'ended') return { status: 'refused', reason: 'ended', message: endedWhileWaiting(lease, entry.leftScope === true), lease };
    if (lease.state === 'held') return { status: 'granted', lease };
    const unread = this.unread(entry);
    return { status: 'queued', lease, note: unread === undefined ? QUEUED_NOTE : noReadingNote(unread) };
  }

  status(caller: Caller, leaseId: string): Lease {
    const archived = this.ownArchived(caller, leaseId, true);
    if (archived !== undefined) return archived;
    const entry = this.own(caller, leaseId, true);
    if (!this.endIfOrphaned(entry) && !this.endIfOutOfScope(entry)) this.guarded(() => void this.endIfOverdue(entry, this.deps.clock.now().getTime()));
    if (caller.kind === 'mcp' && entry.lease.state === 'offered') this.claim(entry);
    return this.snapshot(entry);
  }

  renew(caller: Caller, leaseId: string, input: { readonly minutes?: number; readonly reportedUse?: number }): Lease {
    if (this.ownArchived(caller, leaseId) !== undefined) throw new CoordError('refused', `lease ${leaseId} is ended; only a held lease can be renewed`);
    const entry = this.own(caller, leaseId);
    const gone = entry.lease.parts.find((part) => this.definition(part.resourceId) === undefined);
    if (this.endIfOrphaned(entry) && gone !== undefined) throw new CoordError('not_found', `no resource ${gone.resourceId}; lease ${leaseId} ended with it`);
    this.endIfOverdue(entry, this.deps.clock.now().getTime());
    if (entry.lease.state !== 'held') throw new CoordError('refused', `lease ${leaseId} is ${entry.lease.state}; only a held lease can be renewed`);
    const now = this.deps.clock.now();
    let next: Lease = entry.lease;
    if (input.reportedUse !== undefined) next = { ...next, reportedUse: input.reportedUse };
    // Only the answer to a question that named a waiter is capped (amendment 2); after a hold-end question the ordinary rule holds.
    const asked = entry.yieldKind === 'waiter';
    if (next.expiresAt !== undefined) {
      const verdict = renewal({
        now,
        grantedAt: new Date(next.grantedAt ?? now.toISOString()),
        minutes: input.minutes,
        limits: holdLimits(this.definitionsOf(next.parts)),
        waiting: this.someoneWaits(entry),
        asked,
      });
      if (!verdict.ok) {
        // The reported use stands even when the hold is refused, so the rows must show it.
        entry.lease = next;
        this.writeRows(entry);
        this.changed(entry);
        throw new CoordError('refused', verdict.message);
      }
      const { yieldAskedAt: _asked, ...rest } = next;
      next = { ...rest, expiresAt: verdict.expiresAt.toISOString() };
      delete entry.yieldReason;
      delete entry.yieldKind;
      this.deps.delivery.cancel(yieldRecordId(leaseId));
    }
    entry.activeAt = now.getTime();
    entry.lease = next;
    // Every renewal writes the rows, so one also repeats a write that answered busy.
    this.writeRows(entry);
    this.changed(entry);
    return this.snapshot(entry);
  }

  release(caller: Caller, leaseId: string): Lease {
    const archived = this.ownArchived(caller, leaseId);
    if (archived !== undefined) return archived;
    const entry = this.own(caller, leaseId);
    if (entry.lease.state === 'ended') return this.snapshot(entry);
    this.end(entry, 'released');
    return this.snapshot(entry);
  }

  revoke(leaseId: string, message?: string, expected?: { state: Lease['state']; resourceIds: readonly string[] }): Lease {
    const entry = this.entries.get(leaseId);
    if (entry === undefined && this.archive.find(leaseId) !== undefined) throw new CoordError('refused', `lease ${leaseId} has ended`);
    if (entry === undefined) throw new CoordError('not_found', `no lease ${leaseId}`);
    if (entry.lease.state === 'ended') throw new CoordError('refused', `lease ${leaseId} has ended`);
    if (expected !== undefined && (entry.lease.state !== expected.state || JSON.stringify(entry.lease.parts.map((part) => part.resourceId).sort()) !== JSON.stringify([...expected.resourceIds].sort()))) throw new CoordError('refused', 'The lease changed since you opened the dialog. Read its current state before deciding.');
    this.end(entry, 'user', message === undefined || message.trim() === '' ? undefined : message);
    return this.snapshot(entry);
  }

  /** The queued requests in local order with their queue times; the stress suite checks the order invariant on it. */
  queued(): readonly { readonly leaseId: string; readonly queueTime: string }[] {
    return this.queue.flatMap((id) => {
      const entry = this.entries.get(id);
      return entry === undefined ? [] : [{ leaseId: id, queueTime: entry.queueTime }];
    });
  }

  moveToFront(leaseId: string): void {
    const entry = this.entries.get(leaseId);
    if (entry === undefined) throw new CoordError('not_found', `no lease ${leaseId}`);
    if (entry.lease.state !== 'queued') throw new CoordError('refused', `lease ${leaseId} does not wait`);
    // Ahead of the queued requests that share a resource with it, so its queue time is the earliest of theirs: the order across
    // profiles follows the move. A request for other resources never blocked it, so its time does not count.
    const ids = new Set(entry.lease.parts.map((part) => part.resourceId));
    for (const id of this.queue) {
      const other = this.entries.get(id);
      if (other === undefined || !other.lease.parts.some((part) => ids.has(part.resourceId))) continue;
      if (other.queueTime < entry.queueTime) entry.queueTime = other.queueTime;
    }
    this.queue = [leaseId, ...this.queue.filter((id) => id !== leaseId)];
    this.clearMarks(entry);
    this.refreshMarks(entry);
    this.pump();
    this.emitQueued();
  }

  setPaused(resourceId: ResourceId, paused: boolean): void {
    if (this.definition(resourceId) === undefined) throw new CoordError('not_found', `no resource ${resourceId}`);
    this.paused.set(resourceId, paused);
    for (const id of this.queue) {
      const entry = this.entries.get(id);
      if (entry !== undefined) this.refreshMarks(entry);
    }
    this.emit({ type: 'coord.resource_changed', resourceId });
    // A pause holds requests back, which frees the requests behind them; a resume lets the held-back ones go by their order.
    this.pump();
  }

  sessionEnded(sessionId: SessionId): void {
    for (const entry of this.liveOf({ kind: 'session', sessionId })) this.end(entry, 'session_ended');
  }

  resourceRemoved(resourceId: ResourceId): void {
    for (const entry of [...this.entries.values()]) {
      if (LIVE.has(entry.lease.state) && entry.lease.parts.some((part) => part.resourceId === resourceId)) this.end(entry, 'resource_removed');
    }
    this.paused.delete(resourceId);
  }

  /**
   * Drops from memory at most `limit` ended leases whose end is before `before`, oldest end first, and returns how many. A lease
   * that has not ended is never dropped. The archive keeps it, so `status`, `release` and `history` still answer about it.
   */
  forgetEnded(before: Date, limit = Number.POSITIVE_INFINITY): number {
    const cutoff = before.getTime();
    let forgotten = 0;
    while (forgotten < limit && this.ended.length > 0 && (this.ended[0]?.endedAt ?? cutoff) < cutoff) {
      const head = this.ended.shift();
      const entry = head === undefined ? undefined : this.entries.get(head.leaseId);
      if (entry === undefined) continue;
      this.archive.keep(entry.lease);
      this.entries.delete(entry.lease.leaseId);
      forgotten += 1;
    }
    return forgotten;
  }

  history(query: { readonly since?: string; readonly limit: number }): readonly Lease[] {
    this.pruneHistory();
    const recent = [...this.entries.values()]
      .filter((entry) => entry.lease.state === 'ended' && (query.since === undefined || (entry.lease.endedAt ?? '') >= query.since))
      .map((entry) => entry.lease);
    // A lease still in memory reads from memory: the archive may hold an older row of it (a lease written at quit reads as live).
    const archived = this.archive.list(query).filter((lease) => !this.entries.has(lease.leaseId));
    return [...recent, ...archived].sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? '')).slice(0, query.limit);
  }

  subscribe(listener: (event: CoordEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** App quit: nothing more is offered or granted, so ending the app holders sends no notice to the sessions that wait. */
  dispose(): void {
    this.disposed = true;
    for (const entry of [...this.entries.values()]) if (entry.lease.holder.kind === 'app' && LIVE.has(entry.lease.state)) this.end(entry, 'app_stopped');
    this.stopSweep?.();
    this.stopSweep = undefined;
    this.machine.dispose();
  }

  // The app's leases

  private acquireForApp(label: AppHolderLabel, runId: string, parts: readonly LeasePart[], signal: AbortSignal): Promise<{ release(): void }> {
    if (signal.aborted) return Promise.reject(new CoordError('refused', 'the run stopped before its lease was granted'));
    for (const part of parts) {
      const definition = this.definition(part.resourceId);
      if (definition === undefined) return Promise.reject(new CoordError('not_found', `no resource ${part.resourceId}`));
      if (definition.measure.source === 'app-started') return Promise.reject(new CoordError('refused', APP_AGENTS_REFUSAL));
    }
    const holder: HolderRef = { kind: 'app', label, runId };
    const mine = this.liveOf(holder);
    // One queued request per run, as per session: a run that waits takes nothing more until that request is served.
    if (mine.some((other) => other.lease.state === 'queued')) {
      return Promise.reject(new CoordError('refused', 'The run already waits for a lease. It takes no other lease until that one is granted.'));
    }
    const entry = this.create(holder, parts, label, undefined);
    // No waiting while holding applies to the app's runs too: a run that holds may add only what is granted at once.
    if (mine.length > 0 && !this.grantOrForget(entry)) {
      this.entries.delete(entry.lease.leaseId);
      const held = [...new Set(mine.flatMap((other) => other.lease.parts.map((part) => part.resourceId)))];
      return Promise.reject(new CoordError('refused', heldRefusalMessage(held, parts.map((part) => part.resourceId))));
    }
    const onAbort = (): void => {
      if (LIVE.has(entry.lease.state)) this.end(entry, 'app_stopped');
    };
    const detach = (): void => signal.removeEventListener('abort', onAbort);
    const handle = {
      release: () => {
        detach();
        if (LIVE.has(entry.lease.state)) this.end(entry, 'released');
      },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (entry.lease.state === 'held' || this.grantOrForget(entry)) return Promise.resolve(handle);
    } catch (error) {
      detach();
      return Promise.reject(error);
    }
    this.enqueue(entry);
    return new Promise((resolve, reject) => {
      entry.waiter = () => {
        delete entry.waiter;
        if (entry.lease.state === 'held') resolve(handle);
        else {
          detach();
          reject(new CoordError('refused', 'the request ended before it was granted'));
        }
      };
    });
  }

  // Requests and grants

  private checkParts(parts: readonly LeasePart[], caller: Caller): AcquireResult | undefined {
    if (parts.length === 0) throw new CoordError('invalid_input', 'name at least one resource');
    if (new Set(parts.map((part) => part.resourceId)).size !== parts.length) throw new CoordError('invalid_input', 'name each resource once');
    for (const part of parts) {
      const definition = this.definition(part.resourceId);
      if (definition === undefined) throw new CoordError('not_found', `no resource ${part.resourceId}; call resource_list to see the resources you may use`);
      if (!this.inResourceScope(caller, definition)) throw new CoordError('out_of_scope', `resource ${part.resourceId} is not shared with sessions of your folder`);
      if (definition.measure.source === 'app-started') return { status: 'refused', reason: 'read_only', message: APP_AGENTS_REFUSAL };
      if (definition.kind === 'exclusive' && part.amount !== 1) throw new CoordError('invalid_input', `${part.resourceId} is exclusive: ask for the amount 1`);
      if (definition.kind === 'counted' && definition.maxAmount !== undefined && part.amount > definition.maxAmount) {
        return { status: 'refused', reason: 'too_large', message: `A lease of ${part.resourceId} may reserve at most ${definition.maxAmount}.` };
      }
      if (this.isPaused(definition)) return { status: 'refused', reason: 'paused', message: `The user paused ${part.resourceId}.` };
    }
    return undefined;
  }

  /** The parts are kept sorted by resource id, so every profile books a set's locks in the same order. */
  private create(holder: HolderRef, parts: readonly LeasePart[], reason: string, minutes: number | undefined): Entry {
    const now = this.deps.clock.now();
    const sorted = [...parts].sort((a, b) => (a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0));
    const lease: Lease = { leaseId: `lease_${randomUUID()}`, holder, parts: sorted.map((part) => ({ resourceId: part.resourceId, amount: part.amount })), reason, state: 'queued', requestedAt: now.toISOString() };
    const entry: Entry = { lease, minutes, bookings: [], activeAt: now.getTime(), queueTime: lease.requestedAt, waitMarks: [] };
    this.entries.set(lease.leaseId, entry);
    return entry;
  }

  private grantOrForget(entry: Entry): boolean {
    try {
      return this.tryGrantNow(entry);
    } catch (error) {
      this.entries.delete(entry.lease.leaseId);
      throw error;
    }
  }

  /**
   * Granted at once when no request of this or another profile waits for any of its resources, none is paused and every part
   * fits. A local request that is held back waits for nothing that could be granted, so it does not count.
   */
  private tryGrantNow(entry: Entry): boolean {
    const ids = new Set(entry.lease.parts.map((part) => part.resourceId));
    const waits = this.waitingEntries().some((other) => other.lease.parts.some((part) => ids.has(part.resourceId)));
    if (waits || this.waitsElsewhere(entry) || !this.fits(entry)) return false;
    return this.take(entry, 'held');
  }

  /**
   * The order invariant: among queued requests that share a resource, the one in front never has a later queue time than the one
   * behind it. Every wait then goes to a request that is earlier by (queue time, instance id) or in front locally, so no cycle
   * forms across profiles. A new request is raised to the latest queue time of the queued requests that share a resource with it,
   * also when the clock stepped back; `moveToFront` lowers the moved request to the earliest of those it passes.
   */
  private enqueue(entry: Entry): void {
    const ids = new Set(entry.lease.parts.map((part) => part.resourceId));
    for (const id of this.queue) {
      const other = this.entries.get(id);
      if (other === undefined || !other.lease.parts.some((part) => ids.has(part.resourceId))) continue;
      if (other.queueTime > entry.queueTime) entry.queueTime = other.queueTime;
    }
    this.queue.push(entry.lease.leaseId);
    this.guarded(() => this.refreshMarks(entry));
    this.ensureSweep();
    this.changed(entry);
  }

  private waitInCall(entry: Entry, ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
      const cancel = this.deps.clock.setTimer(ms, () => done());
      const onAbort = (): void => done();
      const done = (): void => {
        cancel();
        signal?.removeEventListener('abort', onAbort);
        delete entry.waiter;
        resolve();
      };
      entry.waiter = done;
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private fits(entry: Entry): boolean {
    for (const part of entry.lease.parts) {
      const definition = this.definition(part.resourceId);
      if (definition === undefined || this.isPaused(definition)) return false;
      if (definition.kind === 'exclusive') {
        if (this.reserving(part.resourceId).length > 0 || this.machine.elsewhere(part.resourceId).held) return false;
        continue;
      }
      const available = availableAmount(definition, this.deps.measurer.figure(definition), this.books(part.resourceId), this.machine.elsewhere(part.resourceId));
      if (available === undefined || available < part.amount) return false;
    }
    return true;
  }

  /** Reserves the parts on the machine and moves the lease to `held` or `offered`; nothing is reserved when one part fails. */
  private take(entry: Entry, state: 'held' | 'offered'): boolean {
    const now = this.deps.clock.now();
    const expiresAt = state === 'held' ? this.expiryOf(entry, now) : undefined;
    const bookings: MachineBooking[] = [];
    try {
      for (const part of entry.lease.parts) {
        const definition = this.definition(part.resourceId);
        if (definition === undefined) break;
        const booking =
          definition.kind === 'exclusive'
            ? this.machine.tryLock(part.resourceId, expiresAt)
            : this.machine.tryBook(
                part.resourceId,
                part.amount,
                (others) => (availableAmount(definition, this.deps.measurer.figure(definition), this.books(part.resourceId), others) ?? -1) >= part.amount,
                expiresAt,
              );
        if (booking === undefined) break;
        bookings.push(booking);
      }
    } catch (error) {
      for (const booking of bookings) booking.release();
      throw error;
    }
    if (bookings.length !== entry.lease.parts.length) {
      for (const booking of bookings) booking.release();
      return false;
    }
    entry.bookings = bookings;
    this.leaveQueue(entry);
    const { position: _position, ...rest } = entry.lease;
    entry.lease =
      state === 'held'
        ? { ...rest, state, grantedAt: now.toISOString(), ...(expiresAt === undefined ? {} : { expiresAt }) }
        : { ...rest, state, offeredAt: now.toISOString() };
    entry.activeAt = now.getTime();
    this.ensureSweep();
    this.changed(entry);
    return true;
  }

  /** Only a session's lease has an end: the user and the app hold until they release. */
  private expiryOf(entry: Entry, now: Date): string | undefined {
    if (entry.lease.holder.kind !== 'session') return undefined;
    return grantExpiry(now, entry.minutes, holdLimits(this.definitionsOf(entry.lease.parts))).toISOString();
  }

  /** Offers or grants the queued requests that reach the head of each of their queues and fit, in the one order. */
  private pump(): void {
    if (this.disposed) return;
    let moved = true;
    while (moved) {
      moved = false;
      const blocked = new Set<ResourceId>();
      for (const leaseId of [...this.queue]) {
        const entry = this.entries.get(leaseId);
        // A held-back request keeps its place but blocks nobody behind it; it is served by its order when the reason ends.
        if (entry === undefined) continue;
        if (this.endIfOutOfScope(entry)) {
          // The end changed the queue, so the pass starts again.
          moved = true;
          break;
        }
        if (this.heldBack(entry)) continue;
        const ids = entry.lease.parts.map((part) => part.resourceId);
        const direct = entry.lease.holder.kind !== 'session' || entry.waiter !== undefined;
        let taken = false;
        this.guarded(() => {
          taken = ids.every((id) => !blocked.has(id)) && !this.waitsElsewhere(entry) && this.fits(entry) && this.take(entry, direct ? 'held' : 'offered');
        });
        for (const id of ids) blocked.add(id);
        if (!taken) continue;
        if (direct) entry.waiter?.();
        else this.sendOffer(entry);
        moved = true;
        break;
      }
    }
  }

  /** A request of another profile is ordered earlier for one of the parts: it goes first, in its own profile's service. */
  private waitsElsewhere(entry: Entry): boolean {
    return entry.lease.parts.some((part) => this.machine.waitsAhead(part.resourceId, entry.queueTime));
  }

  /**
   * A local reason holds the request back: one of its resources is paused in this profile, is measured and has no figure yet, or
   * is gone. Such a request would not be granted even with nobody ahead of it, so other profiles must not wait for it.
   */
  private heldBack(entry: Entry): boolean {
    return entry.lease.parts.some((part) => {
      const definition = this.definition(part.resourceId);
      if (definition === undefined || this.isPaused(definition)) return true;
      return definition.measure.source !== 'none' && this.deps.measurer.figure(definition) === undefined;
    });
  }

  /** A queued request that nothing local holds back is marked on the machine, with its queue time; otherwise it has no marker. */
  private refreshMarks(entry: Entry): void {
    if (entry.lease.state !== 'queued' || this.heldBack(entry)) {
      this.clearMarks(entry);
      return;
    }
    if (entry.waitMarks.length === 0) {
      try {
        for (const part of entry.lease.parts) entry.waitMarks.push(this.machine.markWaiting(part.resourceId, entry.queueTime));
      } catch (error) {
        this.clearMarks(entry);
        throw error;
      }
    }
  }

  /**
   * A held or offered lease whose resource definition is gone counts as removed: it ends `resource_removed`, as `resourceRemoved`
   * would end it, so no rule computes over a missing definition and its machine rows go. True when it ended.
   */
  private endIfOrphaned(entry: Entry): boolean {
    if (entry.lease.state !== 'held' && entry.lease.state !== 'offered') return false;
    if (entry.lease.parts.every((part) => this.definition(part.resourceId) !== undefined)) return false;
    this.end(entry, 'resource_removed');
    return true;
  }

  /**
   * A request that waits for a grant or for its claim ends when its session is outside the folder of one of its resources: the
   * session or the resource moved, or its leaf went to the top level. The user made the move, so the end reads `user`. A held lease
   * stays until its own end. True when it ended.
   */
  private endIfOutOfScope(entry: Entry): boolean {
    const { state, holder, parts } = entry.lease;
    if ((state !== 'queued' && state !== 'offered') || holder.kind !== 'session') return false;
    const { sessionId } = holder;
    if (this.definitionsOf(parts).every((definition) => this.sharedWith(sessionId, definition))) return false;
    entry.leftScope = true;
    this.end(entry, 'user');
    return true;
  }

  private clearMarks(entry: Entry): void {
    for (const mark of entry.waitMarks) mark.clear();
    entry.waitMarks = [];
  }

  private leaveQueue(entry: Entry): void {
    this.queue = this.queue.filter((id) => id !== entry.lease.leaseId);
    this.clearMarks(entry);
  }

  private sendOffer(entry: Entry): void {
    const holder = entry.lease.holder;
    if (holder.kind !== 'session') return;
    const leaseId = entry.lease.leaseId;
    this.deps.delivery.enqueue({
      recordId: leaseId,
      source: 'coord',
      sessionId: holder.sessionId,
      ...offerLines(leaseId),
      onDelivered: (kind) => {
        if (kind === 'failed' || entry.lease.state !== 'offered' || entry.lease.claimBy !== undefined) return;
        entry.lease = { ...entry.lease, claimBy: new Date(this.deps.clock.now().getTime() + this.deps.settings().claimSeconds * 1000).toISOString() };
        this.changed(entry);
      },
    });
  }

  private claim(entry: Entry): void {
    const now = this.deps.clock.now();
    this.deps.delivery.cancel(entry.lease.leaseId);
    const { claimBy: _claimBy, ...rest } = entry.lease;
    const expiresAt = this.expiryOf(entry, now);
    entry.lease = { ...rest, state: 'held', grantedAt: now.toISOString(), ...(expiresAt === undefined ? {} : { expiresAt }) };
    entry.activeAt = now.getTime();
    this.writeRows(entry);
    this.changed(entry);
  }

  private end(entry: Entry, reason: LeaseEndReason, userMessage?: string): void {
    const before = entry.lease.state;
    // A call that still waits answers the end itself (`ended`); a request whose call returned is told by the end line.
    const told = before === 'held' || ((before === 'queued' || before === 'offered') && entry.waiter === undefined);
    for (const booking of entry.bookings) booking.release();
    entry.bookings = [];
    this.leaveQueue(entry);
    const leaseId = entry.lease.leaseId;
    this.deps.delivery.cancel(leaseId);
    this.deps.delivery.cancel(yieldRecordId(leaseId));
    const { position: _position, ...rest } = entry.lease;
    entry.lease = { ...rest, state: 'ended', endReason: reason, endedAt: this.deps.clock.now().toISOString(), ...(userMessage === undefined ? {} : { userMessage }) };
    this.remember(leaseId, Date.parse(entry.lease.endedAt ?? ''));
    delete entry.yieldReason;
    delete entry.yieldKind;
    entry.waiter?.();
    this.changed(entry);
    const holder = entry.lease.holder;
    if (told && holder.kind === 'session' && reason !== 'released' && reason !== 'session_ended') {
      this.deps.delivery.enqueue({ recordId: leaseId, source: 'coord', sessionId: holder.sessionId, ...endLines(leaseId), onDelivered: () => undefined });
    }
    this.pump();
    this.emitQueued();
  }

  // The sweep: claim windows, holds, the yield request and the idle rule

  private ensureSweep(): void {
    if (this.stopSweep !== undefined || this.disposed) return;
    this.stopSweep = this.deps.clock.setTimer(SWEEP_MS, () => {
      this.stopSweep = undefined;
      this.guarded(() => this.sweep());
      if ([...this.entries.values()].some((entry) => LIVE.has(entry.lease.state))) this.ensureSweep();
    });
  }

  private sweep(): void {
    const now = this.deps.clock.now().getTime();
    const settings = this.deps.settings();
    for (const entry of [...this.entries.values()]) this.guarded(() => this.sweepEntry(entry, now, settings));
    this.pump();
  }

  /** The deadlines of an offer and of an open question. True when the lease ended by one. */
  private endIfOverdue(entry: Entry, now: number): boolean {
    if (this.disposed) return false;
    const lease = entry.lease;
    if (lease.state === 'offered') {
      const outer = Date.parse(lease.offeredAt ?? '') + this.deps.settings().offerMinutes * MINUTE_MS;
      if ((lease.claimBy === undefined || now < Date.parse(lease.claimBy)) && now < outer) return false;
      this.end(entry, 'claim_lapsed');
      return true;
    }
    if (lease.state !== 'held' || lease.yieldAskedAt === undefined) return false;
    if (entry.yieldKind === 'waiter' && !this.someoneWaits(entry)) {
      if (entry.yieldReason === 'idle') {
        this.withdrawQuestion(entry);
        return false;
      }
      // The hold has ended whoever waits: the question stays open with its deadline and only loses the words about a waiter.
      entry.yieldKind = 'hold_end';
      const holder = lease.holder;
      if (holder.kind === 'session') this.deps.delivery.enqueue({ recordId: yieldRecordId(lease.leaseId), source: 'coord', sessionId: holder.sessionId, ...holdEndLines(lease.leaseId), onDelivered: () => undefined });
    }
    const grace = this.graceOf(lease);
    if (grace !== null && now < Date.parse(lease.yieldAskedAt) + grace * MINUTE_MS) return false;
    this.end(entry, entry.yieldReason ?? 'max_hold');
    return true;
  }

  private readonly warned = new Set<string>();

  private guarded(work: () => void): void {
    try {
      work();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.warned.has(message)) {
        this.warned.add(message);
        console.warn(`coord: ${message}`);
      }
    }
  }

  private sweepEntry(entry: Entry, now: number, settings: CoordSettings): void {
    const lease = entry.lease;
    if (this.endIfOutOfScope(entry)) return;
    if (lease.state === 'queued') {
      this.refreshMarks(entry);
      return;
    }
    if (this.endIfOrphaned(entry)) return;
    if (this.endIfOverdue(entry, now) || lease.state === 'offered') return;
    if (lease.state === 'held' && entry.ledgerStale === true) this.writeRows(entry);
    if (lease.state !== 'held' || lease.holder.kind !== 'session') return;
    if (lease.yieldAskedAt !== undefined) return;
    if (lease.expiresAt !== undefined && now >= Date.parse(lease.expiresAt)) {
      this.askToYield(entry, 'max_hold', this.someoneWaits(entry) ? 'waiter' : 'hold_end');
      return;
    }
    if (this.idleTooLong(entry, now)) this.askToYield(entry, 'idle', 'waiter');
  }

  /** The idle rule: a request waits for one of the lease's resources and the session has been idle, with no background task, for the resource's minutes. */
  private idleTooLong(entry: Entry, now: number): boolean {
    const holder = entry.lease.holder;
    if (holder.kind !== 'session') return false;
    const info = this.deps.sessions.info(holder.sessionId);
    if (info?.status !== 'idle' || info.backgroundTasks > 0 || info.idleSince === undefined) return false;
    const since = Math.max(Date.parse(info.idleSince), entry.activeAt);
    return entry.lease.parts.some((part) => {
      const minutes = this.definition(part.resourceId)?.idleReleaseMinutes ?? null;
      return minutes !== null && this.waitingFor(part.resourceId) && now - since >= minutes * MINUTE_MS;
    });
  }

  /**
   * The question before a lease ends (0050 section 14, amendment 2): the holder is asked to release or renew and has the grace
   * minutes to reply. A `waiter` question says that another session waits; a `hold_end` question, at the end of a hold that
   * nobody waits for, says only that the hold ends. Nobody is asked when no grace is set or the session is gone. A notice that
   * fails to arrive changes nothing: the lease ends when the grace runs out, as with no reply.
   */
  private askToYield(entry: Entry, reason: 'idle' | 'max_hold', kind: 'waiter' | 'hold_end'): void {
    const holder = entry.lease.holder;
    if (holder.kind !== 'session') return;
    const info = this.deps.sessions.info(holder.sessionId);
    // A session that is gone holds nothing: its lease ends as at the session's end, with no line for a lease it no longer has.
    if (info === undefined || info.status === 'exited') {
      this.end(entry, 'session_ended');
      return;
    }
    if (this.graceOf(entry.lease) === null) {
      this.end(entry, reason);
      return;
    }
    const leaseId = entry.lease.leaseId;
    entry.yieldReason = reason;
    entry.yieldKind = kind;
    entry.lease = { ...entry.lease, yieldAskedAt: this.deps.clock.now().toISOString() };
    this.changed(entry);
    this.deps.delivery.enqueue({
      recordId: yieldRecordId(leaseId),
      source: 'coord',
      sessionId: holder.sessionId,
      ...(kind === 'waiter' ? yieldLines(leaseId) : holdEndLines(leaseId)),
      onDelivered: () => undefined,
    });
  }

  /** The waiter that a question named went away: the holder keeps its lease and the question is withdrawn. */
  private withdrawQuestion(entry: Entry): void {
    const { yieldAskedAt: _asked, ...rest } = entry.lease;
    entry.lease = rest;
    delete entry.yieldReason;
    delete entry.yieldKind;
    this.deps.delivery.cancel(yieldRecordId(rest.leaseId));
    this.changed(entry);
  }

  /** The grace of a lease's parts: the smallest; `null` when one part has none. */
  private graceOf(lease: Lease): number | null {
    const graces = this.definitionsOf(lease.parts).map((definition) => definition.yieldGraceMinutes);
    return graces.includes(null) ? null : Math.min(...(graces as number[]));
  }

  // Books, scope and views

  private books(resourceId: ResourceId): LocalBooks {
    let amount = 0;
    let outstanding = 0;
    for (const entry of this.reserving(resourceId)) {
      for (const part of entry.lease.parts) {
        if (part.resourceId !== resourceId) continue;
        amount += part.amount;
        outstanding += outstandingOf(part.amount, entry.lease.reportedUse);
      }
    }
    return { amount, outstanding };
  }

  /** The held and offered leases of the resource. */
  private reserving(resourceId: ResourceId): Entry[] {
    return [...this.entries.values()].filter((entry) => (entry.lease.state === 'held' || entry.lease.state === 'offered') && entry.lease.parts.some((part) => part.resourceId === resourceId));
  }

  /**
   * Writes the outstanding amount and the expiry of each of the lease's rows. A `busy` answer marks the rows stale, and the sweep
   * and the next renewal write them again until every write is done.
   */
  private writeRows(entry: Entry): void {
    let busy = false;
    entry.lease.parts.forEach((part, index) => {
      const booking = entry.bookings[index];
      if (booking === undefined) return;
      if (!booking.setOutstanding(outstandingOf(part.amount, entry.lease.reportedUse)).ok) busy = true;
      if (!booking.setExpiry(entry.lease.expiresAt).ok) busy = true;
    });
    entry.ledgerStale = busy;
  }

  /** A request of this profile or of another profile on the machine waits for the resource; a held-back request does not count. */
  private waitingFor(resourceId: ResourceId): boolean {
    return this.waitingEntries().some((entry) => entry.lease.parts.some((part) => part.resourceId === resourceId)) || this.machine.elsewhere(resourceId).waiting;
  }

  /** The queued requests of this profile that nothing local holds back, in queue order. */
  private waitingEntries(): Entry[] {
    return this.queue.flatMap((id) => {
      const entry = this.entries.get(id);
      return entry === undefined || this.heldBack(entry) ? [] : [entry];
    });
  }

  private someoneWaits(entry: Entry): boolean {
    return entry.lease.parts.some((part) => this.waitingFor(part.resourceId));
  }

  private definition(resourceId: ResourceId): ResourceDefinition | undefined {
    return this.deps.resources.list().find((definition) => definition.id === resourceId);
  }

  private definitionsOf(parts: readonly LeasePart[]): ResourceDefinition[] {
    return parts.flatMap((part) => this.definition(part.resourceId) ?? []);
  }

  private isPaused(definition: ResourceDefinition): boolean {
    return this.paused.get(definition.id) ?? definition.paused;
  }

  private inResourceScope(caller: Caller, definition: ResourceDefinition): boolean {
    return caller.kind === 'ui' || this.sharedWith(caller.sessionId, definition);
  }

  private sharedWith(sessionId: SessionId, definition: ResourceDefinition): boolean {
    return definition.folderId === null || this.deps.sessions.isWithin(sessionId, definition.folderId);
  }

  private liveOf(holder: HolderRef): Entry[] {
    return [...this.entries.values()].filter((entry) => LIVE.has(entry.lease.state) && sameHolder(entry.lease.holder, holder));
  }

  /** Sorted by end time; a clock set back can end a lease before one that ended earlier in the run. */
  private remember(leaseId: string, endedAt: number): void {
    let index = this.ended.length;
    while (index > 0 && (this.ended[index - 1]?.endedAt ?? 0) > endedAt) index -= 1;
    this.ended.splice(index, 0, { leaseId, endedAt });
  }

  /** The caller's own lease that left memory, from the archive; `undefined` when memory still has it or it is not the caller's. */
  private ownArchived(caller: Caller, leaseId: string, uiReadsAny = false): Lease | undefined {
    if (this.entries.has(leaseId)) return undefined;
    const lease = this.archive.find(leaseId);
    const mine: HolderRef = caller.kind === 'ui' ? { kind: 'user' } : { kind: 'session', sessionId: caller.sessionId };
    if (lease === undefined || !((uiReadsAny && caller.kind === 'ui') || sameHolder(lease.holder, mine))) return undefined;
    return lease;
  }

  /** A measured resource of the request that has no reading yet: the request waits for the reading, not for a holder. */
  private unread(entry: Entry): ResourceId | undefined {
    return entry.lease.parts.find((part) => {
      const definition = this.definition(part.resourceId);
      return definition !== undefined && definition.measure.source !== 'none' && this.deps.measurer.figure(definition) === undefined;
    })?.resourceId;
  }

  /** The caller's own lease; another holder's answers `not_found`, so a lease id says nothing about its holder. */
  private own(caller: Caller, leaseId: string, uiReadsAny = false): Entry {
    const entry = this.entries.get(leaseId);
    const mine: HolderRef = caller.kind === 'ui' ? { kind: 'user' } : { kind: 'session', sessionId: caller.sessionId };
    if (entry === undefined || !((uiReadsAny && caller.kind === 'ui') || sameHolder(entry.lease.holder, mine))) {
      throw new CoordError('not_found', `no lease ${leaseId} of yours`);
    }
    return entry;
  }

  private view(caller: Caller, definition: ResourceDefinition): ResourceView {
    const figure = this.deps.measurer.figure(definition);
    const elsewhere = this.machine.elsewhere(definition.id);
    const books = this.books(definition.id);
    const available = definition.kind === 'counted' ? availableAmount(definition, figure, books, elsewhere) : undefined;
    const holders = this.reserving(definition.id).map((entry) => this.holderView(caller, entry, definition.id));
    const own = caller.kind === 'ui' ? this.liveOf({ kind: 'user' }) : this.liveOf({ kind: 'session', sessionId: caller.sessionId });
    return {
      definition: { ...definition, paused: this.isPaused(definition) },
      ...(figure === undefined ? {} : { figure }),
      reserved: definition.measure.source === 'none' ? books.amount : books.outstanding,
      ...(available === undefined ? {} : { available: Math.max(0, available) }),
      elsewhere: { held: elsewhere.held, reserved: definition.measure.source === 'none' ? elsewhere.amount : elsewhere.outstanding },
      holders,
      queueLength: this.queue.filter((id) => this.entries.get(id)?.lease.parts.some((part) => part.resourceId === definition.id) === true).length,
      own: own.filter((entry) => entry.lease.parts.some((part) => part.resourceId === definition.id)).map((entry) => this.snapshot(entry)),
    };
  }

  private holderView(caller: Caller, entry: Entry, resourceId: ResourceId): HolderView {
    const lease = entry.lease;
    const amount = lease.parts.find((part) => part.resourceId === resourceId)?.amount ?? 0;
    const base = {
      state: lease.state as 'offered' | 'held',
      holderKind: lease.holder.kind,
      amount,
      since: lease.grantedAt ?? lease.offeredAt ?? lease.requestedAt,
      ...(lease.expiresAt === undefined ? {} : { expiresAt: lease.expiresAt }),
    };
    const holder = lease.holder;
    const inScope = caller.kind === 'ui' || holder.kind !== 'session' || holder.sessionId === caller.sessionId || this.deps.sessions.isWithin(holder.sessionId, caller.folderId);
    if (!inScope) return { ...base, inScope: false };
    const title = holder.kind === 'session' ? cleanLine(this.deps.sessions.info(holder.sessionId)?.title ?? '') : undefined;
    return {
      ...base,
      inScope: true,
      leaseId: lease.leaseId,
      reason: lease.reason,
      ...(holder.kind === 'session' ? { sessionId: holder.sessionId, title: title ?? '' } : {}),
      ...(holder.kind === 'app' ? { label: holder.label } : {}),
      ...(lease.reportedUse === undefined ? {} : { reportedUse: lease.reportedUse }),
    };
  }

  private snapshot(entry: Entry): Lease {
    if (entry.lease.state !== 'queued') return entry.lease;
    return { ...entry.lease, position: this.positionOf(entry) };
  }

  /** 1 is the head; a request in several queues reads its place in the longest one ahead of it. */
  private positionOf(entry: Entry): number {
    const index = this.queue.indexOf(entry.lease.leaseId);
    const ids = new Set(entry.lease.parts.map((part) => part.resourceId));
    let ahead = 0;
    for (const resourceId of ids) {
      const count = this.queue.slice(0, index).filter((id) => this.entries.get(id)?.lease.parts.some((part) => part.resourceId === resourceId) === true).length;
      ahead = Math.max(ahead, count);
    }
    return ahead + 1;
  }

  private pruneHistory(): void {
    this.forgetEnded(new Date(this.deps.clock.now().getTime() - LEASE_LOG_DAYS * 24 * 60 * MINUTE_MS));
  }

  private emitQueued(): void {
    for (const id of this.queue) {
      const entry = this.entries.get(id);
      if (entry !== undefined) this.changed(entry);
    }
  }

  private changed(entry: Entry): void {
    const lease = entry.lease;
    this.emit({ type: 'coord.lease_changed', leaseId: lease.leaseId, resourceIds: lease.parts.map((part) => part.resourceId), state: lease.state, ...(lease.endReason === undefined ? {} : { endReason: lease.endReason }) });
  }

  private emit(event: CoordEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function sameHolder(a: HolderRef, b: HolderRef): boolean {
  if (a.kind === 'session' && b.kind === 'session') return a.sessionId === b.sessionId;
  if (a.kind === 'app' && b.kind === 'app') return a.label === b.label && a.runId === b.runId;
  return a.kind === 'user' && b.kind === 'user';
}

/** The refusal of a request that ended while its call waited: the user revoked it, removed a resource or moved the session or a resource. */
function endedWhileWaiting(lease: Lease, leftScope: boolean): string {
  const why = leftScope ? 'a resource it asks for is not shared with sessions of your folder' : lease.endReason === 'resource_removed' ? 'the user removed a resource it asks for' : lease.endReason === 'user' ? 'the user ended it' : `it ended (${lease.endReason ?? 'ended'})`;
  return `Your request ${lease.leaseId} ended before it was granted: ${why}. It no longer waits.`;
}
