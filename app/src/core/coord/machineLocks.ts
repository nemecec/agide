import type { ResourceId } from './types';

/**
 * Leases across the Agide profiles of one machine (0050 section 5.13 and section 14, amendment 3). Each profile process has one
 * instance of the port; a resource id names the same machine resource in every profile. `w-lockdir` implements it in
 * `core/coord/lockdir/` over a directory `<app root>/coord/` (0700) with `node:sqlite`: an exclusive transaction held open on a
 * lock file of its own per exclusive resource, one ledger database for the directory written with `BEGIN IMMEDIATE` (a row per
 * lock, per counted booking and per waiting marker), and a liveness file per profile process instance, held in an exclusive
 * transaction. The operating system gives up a transaction when its process dies (M10), so an exclusive lock of a dead process
 * frees at once, and the ledger rows of a dead instance go when another instance finds its liveness file missing or free and
 * purges them.
 *
 * The entries hold no titles, reasons, paths or session ids (0022 section 3): the resource id, the amounts, the profile id,
 * the instance id, the pid, the expiry and, for a waiting marker, the queue time of its request. Agents never reach the
 * directory through the port. An agent session in the srt sandbox cannot read its files (the sandbox denies reads of it); a
 * session without that sandbox runs as the user and can.
 *
 * - A waiting marker (`markWaiting`) is a committed row of kind `waiting` that says only that a request of this instance waits
 *   for the resource, with the request's queue time: the request time, never earlier than the queue time of the request in
 *   front of it, and the earliest queue time of the requests it moves ahead of after a move to the front. Other profiles read it through `elsewhere().waiting`, so the hold maximum, the renewal past
 *   it and the idle rule serve a waiter of another profile as they serve a local one, and through `waitsAhead`, so no profile
 *   grants a request ahead of an earlier waiter of another profile (ties go to the smaller instance id). It goes with `clear`, and
 *   with the instance's other rows when the instance is dead.
 * - The metadata of a lock (pid, profile, expiry) that is written inside the open exclusive transaction of its lock file is
 *   invisible to other processes until that transaction ends. `entries()` and the pane therefore read a separate committed row
 *   per lock, written beside the lock and purged with its instance.
 * - No call blocks for long on a store that another process holds. The SQLite implementation waits at most one budget (about
 *   1.5 s) in all while the store stays busy, then answers every call at once until a write goes through. `markWaiting`,
 *   `MachineWaiting.clear` and `MachineBooking.release` answer at once in any case: a release frees its file lock at once, and a
 *   marker or a delete that could not be written is kept and written at a later call or at `dispose`. Until then a row left
 *   behind only makes other profiles more cautious, and a marker not yet written lets other profiles go first. `tryLock` and `tryBook` answer `undefined`, and the request
 *   waits in its queue; a read answers cautiously (held, waiting, no room).
 * - Only `setOutstanding` and `setExpiry` may answer `busy`, when another process holds the ledger at that moment
 *   (`SQLITE_BUSY`). The lease service then marks the lease's rows as stale and writes both figures again at every sweep and
 *   every renewal until a write is done. A row frees nothing at its expiry (rows go only with a release or a dead instance), so a
 *   stale expiry is wrong only in the pane. A stale outstanding figure that is higher than the true one reserves more than
 *   needed; a lower one (the holder reported that it uses less) shows the other profile that much more room until the write is
 *   done. The in-memory directory never answers `busy`.
 * - Two profiles that ask for the same set take its locks in one order: the lease service books the parts sorted by resource id,
 *   so neither waits on a lock the other took second.
 */
export interface MachineLocks {
  /** Takes the machine lock of an exclusive resource; `undefined` while another instance holds it. */
  tryLock(resourceId: ResourceId, expiresAt?: string): MachineBooking | undefined;
  /**
   * Books an amount of a counted resource in one transaction: `fits` sees the sums of the other instances' live rows and
   * decides; the row is written only when it answers true. `undefined` when it does not fit.
   */
  tryBook(resourceId: ResourceId, amount: number, fits: (others: MachineTotals) => boolean, expiresAt?: string): MachineBooking | undefined;
  /** Marks that a request of this instance waits for the resource with the queue time `since` (ISO time); the handle removes it. */
  markWaiting(resourceId: ResourceId, since: string): MachineWaiting;
  /**
   * A request of another live instance waits for the resource with a queue time before `since`, or the same time with an instance
   * id that sorts before this instance's: that request goes first.
   */
  waitsAhead(resourceId: ResourceId, since: string): boolean;
  /** What other instances hold of the resource, and whether a request of another instance waits for it. */
  elsewhere(resourceId: ResourceId): MachineElsewhere;
  /** The rows of the directory, for the pane and the tests. */
  entries(): readonly MachineEntry[];
  /** Removes the rows of instances whose liveness lock is free; answers how many rows went. */
  purgeDead(): number;
  /** This instance stops: its locks and rows go. */
  dispose(): void;
}

export interface MachineTotals {
  /** The sum of the booked amounts. */
  readonly amount: number;
  /** The sum of the outstanding amounts: the amount less the reported use. */
  readonly outstanding: number;
}

export interface MachineElsewhere extends MachineTotals {
  /** Another instance holds the exclusive lock. */
  readonly held: boolean;
  /** A request of another instance waits for the resource. */
  readonly waiting: boolean;
}

/** The answer of a write to a row: `busy` when another process holds the ledger and the write did not happen. */
export type MachineWrite = { readonly ok: true } | { readonly ok: false; readonly reason: 'busy' };

/** One lock or ledger row. */
export interface MachineBooking {
  /** The holder reported its use; the row's outstanding amount becomes `max(0, amount - use)`. */
  setOutstanding(outstanding: number): MachineWrite;
  setExpiry(expiresAt: string | undefined): MachineWrite;
  release(): void;
}

/** A waiting marker. */
export interface MachineWaiting {
  clear(): void;
}

/** A row as it is stored: these fields and no other. A waiting marker has the amounts 0 and no expiry; only it has `waitingSince`. */
export interface MachineEntry {
  readonly resourceId: ResourceId;
  readonly kind: 'lock' | 'ledger' | 'waiting';
  readonly amount: number;
  readonly outstanding: number;
  readonly profileId: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly expiresAt: string | null;
  /** The queue time of the request of a waiting marker; `null` for a lock or a ledger row. */
  readonly waitingSince: string | null;
}

/** The fields an entry may carry; the contract suite checks that a stored row has these keys only. */
export const MACHINE_ENTRY_KEYS: readonly (keyof MachineEntry)[] = ['resourceId', 'kind', 'amount', 'outstanding', 'profileId', 'instanceId', 'pid', 'expiresAt', 'waitingSince'];

/**
 * Who an instance is: the profile, a random instance id that the lock directory makes for its process, and the pid. The registry
 * keeps its own instance id private, so the lock directory does not reuse it.
 */
export interface MachineIdentity {
  readonly profileId: string;
  readonly instanceId: string;
  readonly pid: number;
}

const WRITTEN: MachineWrite = { ok: true };
const NO_BOOKING: MachineBooking = { setOutstanding: () => WRITTEN, setExpiry: () => WRITTEN, release: () => undefined };

/** One profile alone on the machine: every lock is free and no other instance has booked anything or waits. */
export const NO_MACHINE_LOCKS: MachineLocks = {
  tryLock: () => NO_BOOKING,
  tryBook: (_resourceId, _amount, fits) => (fits({ amount: 0, outstanding: 0 }) ? NO_BOOKING : undefined),
  markWaiting: () => ({ clear: () => undefined }),
  waitsAhead: () => false,
  elsewhere: () => ({ held: false, waiting: false, amount: 0, outstanding: 0 }),
  entries: () => [],
  purgeDead: () => 0,
  dispose: () => undefined,
};
