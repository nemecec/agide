import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { MachineBooking, MachineElsewhere, MachineEntry, MachineIdentity, MachineLocks, MachineTotals, MachineWaiting, MachineWrite } from '../machineLocks';
import type { ResourceId } from '../types';

// This file imports node modules and types only, so a child process of the tests can load it with `--experimental-strip-types`.

/** The ledger's `application_id` ("AGLD"): a database of any other kind at the ledger's path is refused. */
export const LEDGER_APPLICATION_ID = 0x41474c44;
export const LEDGER_FILE = 'ledger.sqlite';
/**
 * How long the port waits, in all, for a ledger that another process holds. The wait starts at the first busy try and ends at
 * the next write that succeeds; while it is spent every try answers at once, so a frozen process costs one budget, not one per
 * call.
 */
export const STALL_BUDGET_MS = 1_500;
/** The busy timeout of one try: SQLite sleeps between its attempts, so a wait never spins. */
export const TRY_WAIT_MS = 100;
/** How often an instance checks that its own liveness file is still the one it holds. */
export const OWN_LIVENESS_CHECK_MS = 1_000;
const LOCK_PREFIX = 'lock-';
const LIVE_PREFIX = 'live-';
const SUFFIX = '.sqlite';
const RESOURCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const INSTANCE_ID = /^[A-Za-z0-9-]{1,64}$/;
/** A liveness file this old with a free lock belongs to a dead instance; a younger one may belong to an instance that is starting. */
const STRAY_LIVE_MS = 60_000;
const WRITTEN: MachineWrite = { ok: true };
const BUSY: MachineWrite = { ok: false, reason: 'busy' };
const NOTHING_ELSEWHERE: MachineElsewhere = { held: false, waiting: false, amount: 0, outstanding: 0 };
/** What a read answers when the ledger cannot be read: everything is taken and someone waits. */
const CAUTIOUS_ELSEWHERE: MachineElsewhere = { held: true, waiting: true, amount: Number.POSITIVE_INFINITY, outstanding: Number.POSITIVE_INFINITY };

/**
 * The kind of a report of the lock directory. `routine`: the instance mended it on its own (a new liveness file) or leaves it to
 * the purge of another profile. `fault`: machine-wide locks are not what they should be until a later write commits (a lock let
 * go, rows or a marker left for a later call, a liveness check that failed).
 */
export type MachineLocksReportKind = 'routine' | 'fault';

export interface SqliteMachineLocksOptions {
  /** The lock directory, `<app root>/coord/`. Created with mode 0700. */
  readonly directory: string;
  readonly identity: MachineIdentity;
  /** Hears the failures that the port answers on its own: a probe that could not read, a write left for a later call. Busy errors are not reported. */
  readonly onError?: (message: string, kind: MachineLocksReportKind) => void;
  /**
   * Called once when every `fault` has ended. A fault of a write ends at the first later ledger write that commits. A fault of the
   * liveness check of an instance ends when a later check of that instance succeeds, or when the instance has no rows left in the
   * ledger.
   */
  readonly onRecover?: () => void;
}

interface StoredRow {
  readonly resource_id: string;
  readonly kind: MachineEntry['kind'];
  readonly amount: number;
  readonly outstanding: number;
  readonly profile_id: string;
  readonly instance_id: string;
  readonly pid: number;
  readonly expires_at: string | null;
  readonly waiting_since: string | null;
}

/** A waiting marker: its row id once it is written, or still to be written at a later call. */
interface Marker {
  readonly resourceId: ResourceId;
  readonly since: string;
  rowId: number | undefined;
}

const isBusy = (error: unknown): boolean => {
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === 'number' && (code & 0xff) === 5;
};

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Narrows a file that SQLite created to mode 0600, and refuses a symbolic link put in its place. The file is never opened with
 * `fs`: closing any descriptor of a file ends every POSIX lock that the process holds on it, those of SQLite's own connections
 * included.
 */
function narrowMode(path: string): void {
  if (lstatSync(path).isSymbolicLink()) throw new Error(`The lock directory holds a symbolic link at ${path}.`);
  chmodSync(path, 0o600);
}

/**
 * The lock directory of the machine over `node:sqlite` (0050 section 5.13, section 14 amendment 3).
 *
 * - `lock-<resource id>.sqlite`: one file per exclusive resource. A lock is an exclusive transaction held open on it; another
 *   process is refused at once (busy timeout 0), and the operating system ends the transaction when the holder dies (M10). These
 *   files are never removed: a holder of a removed file and a holder of its new file would both hold the lock.
 * - `live-<instance id>.sqlite`: the liveness lock of an instance, an empty file held in an exclusive transaction for the
 *   instance's life. Another instance finds the instance dead only when the file is missing or a read of it succeeds; a busy read
 *   and every other failure count as alive.
 * - `ledger.sqlite` (WAL): a committed row per lock, per counted booking and per waiting marker, with the instance id. Rows of an
 *   instance go when it stops in order, or when another instance finds it dead.
 *
 * No call waits longer than `STALL_BUDGET_MS` in all for a ledger that another process holds. A marker, a clear or a release that
 * could not be written then is kept and written at a later call; a booking or a lock answers `undefined` and the request waits in
 * its queue.
 */
export class SqliteMachineLocks implements MachineLocks {
  private readonly directory: string;
  private readonly identity: MachineIdentity;
  private readonly onError: (message: string, kind: MachineLocksReportKind) => void;
  private readonly onRecover: () => void;
  /** A `fault` of a write was reported and no ledger write has committed since. */
  private faulted = false;
  /** The instances whose liveness check failed, until a check of them succeeds or their rows are gone. */
  private readonly livenessFaults = new Set<string>();
  private live: DatabaseSync;
  private liveInode: number;
  private liveCheckedAt = 0;
  private readonly ledger: DatabaseSync;
  private ledgerTimeout = -1;
  /** When the current wait for a busy ledger started; `undefined` while writes go through. */
  private stallStarted: number | undefined;
  private readonly locks = new Set<DatabaseSync>();
  private readonly lockFiles = new Set<string>();
  private readonly statements = new Map<string, StatementSync>();
  /** Read-only connections to the liveness files of other instances, kept open between probes. */
  private readonly probes = new Map<string, { readonly db: DatabaseSync; readonly read: StatementSync }>();
  private readonly pendingMarkers = new Set<Marker>();
  private readonly pendingDeletes = new Set<number>();
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  static open(options: SqliteMachineLocksOptions): SqliteMachineLocks {
    return new SqliteMachineLocks(options);
  }

  private constructor(options: SqliteMachineLocksOptions) {
    if (!INSTANCE_ID.test(options.identity.instanceId)) throw new Error('The instance id of the lock directory may hold letters, digits and dashes only.');
    this.directory = options.directory;
    this.identity = options.identity;
    this.onError = options.onError ?? ((message) => console.warn(message));
    this.onRecover = options.onRecover ?? (() => undefined);
    ensurePrivateDirectory(this.directory);
    const own = this.liveFile(this.identity.instanceId);
    const existed = exists(own);
    try {
      this.live = takeLiveness(own);
    } catch (error) {
      // A file that was there belongs to another instance with this id; one that this call made goes.
      if (!existed) unlinkQuietly(own);
      throw error;
    }
    let ledger: DatabaseSync | undefined;
    try {
      this.liveInode = lstatSync(own).ino;
      this.liveCheckedAt = performance.now();
      ledger = openLedger(join(this.directory, LEDGER_FILE));
      this.ledger = ledger;
      this.removeStrayLiveFiles();
    } catch (error) {
      // A failed open leaves no handle and no liveness file, so a retry loop leaks nothing.
      for (const probe of this.probes.values()) probe.db.close();
      this.probes.clear();
      ledger?.close();
      this.live.close();
      unlinkQuietly(own);
      throw error;
    }
  }

  tryLock(resourceId: ResourceId, expiresAt?: string): MachineBooking | undefined {
    if (!this.begin()) return undefined;
    const path = join(this.directory, `${LOCK_PREFIX}${checkedResourceId(resourceId)}${SUFFIX}`);
    const lock = new DatabaseSync(path);
    try {
      if (!this.lockFiles.has(path)) {
        narrowMode(path);
        this.lockFiles.add(path);
      }
      lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
    } catch (error) {
      lock.close();
      if (isBusy(error)) return undefined;
      throw error;
    }
    let rowId: number | undefined;
    try {
      this.write(() => {
        rowId = this.insert(resourceId, 'lock', 1, expiresAt ?? null, null);
      });
    } catch (error) {
      this.report(`The lock of ${resourceId} was let go: its row could not be written (${messageOf(error)}).`, 'fault');
    }
    if (rowId === undefined) {
      lock.close();
      return undefined;
    }
    this.locks.add(lock);
    return this.booking(rowId, 1, () => {
      this.locks.delete(lock);
      lock.close();
    });
  }

  tryBook(resourceId: ResourceId, amount: number, fits: (others: MachineTotals) => boolean, expiresAt?: string): MachineBooking | undefined {
    if (!this.begin()) return undefined;
    checkedResourceId(resourceId);
    const dead = this.deadInstances();
    let rowId: number | undefined;
    const written = this.write(() => {
      rowId = undefined;
      this.ledger.exec('BEGIN IMMEDIATE');
      try {
        this.deleteRowsOf(dead);
        if (fits(this.totals(resourceId))) rowId = this.insert(resourceId, 'ledger', amount, expiresAt ?? null, null);
        this.ledger.exec('COMMIT');
      } catch (error) {
        if (this.ledger.isTransaction) this.ledger.exec('ROLLBACK');
        rowId = undefined;
        throw error;
      }
    });
    if (written) this.forget(dead);
    return rowId === undefined ? undefined : this.booking(rowId, amount, () => undefined);
  }

  markWaiting(resourceId: ResourceId, since: string): MachineWaiting {
    if (!this.begin()) return { clear: () => undefined };
    const marker: Marker = { resourceId: checkedResourceId(resourceId), since, rowId: undefined };
    this.insertMarker(marker);
    let cleared = false;
    return {
      clear: () => {
        if (cleared) return;
        cleared = true;
        if (this.pendingMarkers.delete(marker) || marker.rowId === undefined) return;
        this.deleteRow(marker.rowId);
      },
    };
  }

  waitsAhead(resourceId: ResourceId, since: string): boolean {
    if (!this.begin()) return false;
    const skip = this.purge();
    const own = this.identity.instanceId;
    try {
      const row = this.sql(
        `SELECT 1 FROM machine_entries WHERE kind = 'waiting' AND resource_id = ? AND instance_id <> ? AND instance_id NOT IN (SELECT value FROM json_each(?))
         AND (waiting_since < ? OR (waiting_since = ? AND instance_id < ?)) LIMIT 1`,
      ).get(resourceId, own, skip, since, since, own);
      return row !== undefined;
    } catch (error) {
      if (!isBusy(error)) throw error;
      return true;
    }
  }

  elsewhere(resourceId: ResourceId): MachineElsewhere {
    if (!this.begin()) return NOTHING_ELSEWHERE;
    const skip = this.purge();
    try {
      const row = this.sql(
        `SELECT coalesce(sum(CASE WHEN kind = 'ledger' THEN amount END), 0) AS amount,
                coalesce(sum(CASE WHEN kind = 'ledger' THEN outstanding END), 0) AS outstanding,
                coalesce(max(kind = 'lock'), 0) AS held, coalesce(max(kind = 'waiting'), 0) AS waiting
         FROM machine_entries WHERE resource_id = ? AND instance_id <> ? AND instance_id NOT IN (SELECT value FROM json_each(?))`,
      ).get(resourceId, this.identity.instanceId, skip) as { amount: number; outstanding: number; held: number; waiting: number };
      return { held: row.held === 1, waiting: row.waiting === 1, amount: row.amount, outstanding: row.outstanding };
    } catch (error) {
      if (!isBusy(error)) throw error;
      return CAUTIOUS_ELSEWHERE;
    }
  }

  entries(): readonly MachineEntry[] {
    if (this.stopped) return [];
    const rows = this.sql('SELECT resource_id, kind, amount, outstanding, profile_id, instance_id, pid, expires_at, waiting_since FROM machine_entries ORDER BY row_id').all() as unknown as StoredRow[];
    return rows.map((row) => ({
      resourceId: row.resource_id,
      kind: row.kind,
      amount: row.amount,
      outstanding: row.outstanding,
      profileId: row.profile_id,
      instanceId: row.instance_id,
      pid: row.pid,
      expiresAt: row.expires_at,
      waitingSince: row.waiting_since,
    }));
  }

  purgeDead(): number {
    if (!this.begin()) return 0;
    const dead = this.deadInstances();
    if (dead.length === 0) return 0;
    let removed = 0;
    if (!this.write(() => (removed = this.deleteRowsOf(dead)))) return 0;
    this.forget(dead);
    return removed;
  }

  dispose(): void {
    if (this.stopped) return;
    this.flush();
    this.setTimeout(0);
    try {
      this.sql('DELETE FROM machine_entries WHERE instance_id = ?').run(this.identity.instanceId);
    } catch (error) {
      // The rows stay until another instance finds this one dead.
      this.report(`The rows of this instance stay for the purge of another profile (${messageOf(error)}).`, 'routine');
    }
    this.closeAll();
    unlinkQuietly(this.liveFile(this.identity.instanceId));
  }

  /**
   * Closes every connection and leaves the rows and the liveness file as they are, as the death of the process does: the
   * operating system ends the open transactions, so the locks free at once and the rows wait for another instance's purge.
   */
  abandon(): void {
    if (this.stopped) return;
    this.closeAll();
  }

  private report(message: string, kind: MachineLocksReportKind): void {
    if (kind === 'fault') this.faulted = true;
    this.onError(message, kind);
  }

  /** A failed liveness check of an instance: reported when the instance has no open fault, silent while the fault stays open. */
  private livenessFault(instanceId: string, error: unknown): void {
    if (this.livenessFaults.has(instanceId)) return;
    this.livenessFaults.add(instanceId);
    this.onError(`The liveness of instance ${instanceId} could not be checked (${messageOf(error)}); it counts as alive.`, 'fault');
  }

  /** A liveness check of an instance succeeded: it ends the fault of that instance. */
  private livenessChecked(instanceId: string): void {
    if (this.livenessFaults.delete(instanceId)) this.recoverWhenClear();
  }

  /** Ends the liveness faults of instances that have no rows in the ledger: no later sweep checks them, and no row waits on them. */
  private dropLivenessFaultsWithoutRows(idsWithRows: readonly string[]): void {
    let dropped = false;
    for (const id of this.livenessFaults) {
      if (id === this.identity.instanceId || idsWithRows.includes(id)) continue;
      this.livenessFaults.delete(id);
      dropped = true;
    }
    if (dropped) this.recoverWhenClear();
  }

  /** A ledger write committed: the first one after a fault of a write ends it. */
  private committed(): void {
    if (!this.faulted) return;
    this.faulted = false;
    this.recoverWhenClear();
  }

  private recoverWhenClear(): void {
    if (this.faulted || this.livenessFaults.size > 0) return;
    this.recovered();
  }

  /** The listener cannot turn a write that committed into a failed one. */
  private recovered(): void {
    try {
      this.onRecover();
    } catch (error) {
      console.warn(`The recovery of the lock directory was not heard (${messageOf(error)}).`);
    }
  }

  /** Starts a call: false once the instance stopped. Checks the own liveness file and writes what earlier calls could not. */
  private begin(): boolean {
    if (this.stopped) return false;
    this.checkOwnLiveness();
    this.flush();
    return true;
  }

  /** Takes a new liveness file when the one this instance holds is gone or replaced; at most once per `OWN_LIVENESS_CHECK_MS`. */
  private checkOwnLiveness(): void {
    const now = performance.now();
    if (now - this.liveCheckedAt < OWN_LIVENESS_CHECK_MS) return;
    this.liveCheckedAt = now;
    const path = this.liveFile(this.identity.instanceId);
    let inode: number | undefined;
    try {
      inode = lstatSync(path).ino;
    } catch {
      inode = undefined;
    }
    if (inode === this.liveInode) {
      this.livenessChecked(this.identity.instanceId);
      return;
    }
    let next: DatabaseSync;
    try {
      unlinkQuietly(path);
      next = takeLiveness(path);
    } catch (error) {
      // The old connection stays, so the next check tries again and a dispose closes it.
      this.liveCheckedAt = Number.NEGATIVE_INFINITY;
      this.livenessFault(this.identity.instanceId, error);
      throw error;
    }
    this.report('The liveness file of this instance was gone or replaced; it takes a new one.', 'routine');
    this.live.close();
    this.live = next;
    this.liveInode = lstatSync(path).ino;
    this.livenessChecked(this.identity.instanceId);
  }

  /** Writes the markers and deletes the rows that earlier calls left, with one try that does not wait. */
  private flush(): void {
    if (this.pendingMarkers.size === 0 && this.pendingDeletes.size === 0) return;
    this.setTimeout(0);
    try {
      this.ledger.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusy(error) && !this.faulted) this.report(`Rows left for a later call stay pending (${messageOf(error)}).`, 'fault');
      return;
    }
    try {
      const remove = this.sql('DELETE FROM machine_entries WHERE row_id = ? AND instance_id = ?');
      for (const rowId of this.pendingDeletes) remove.run(rowId, this.identity.instanceId);
      const written = [...this.pendingMarkers].map((marker) => ({ marker, rowId: this.insert(marker.resourceId, 'waiting', 0, null, marker.since) }));
      this.ledger.exec('COMMIT');
      this.pendingDeletes.clear();
      for (const { marker, rowId } of written) {
        marker.rowId = rowId;
        this.pendingMarkers.delete(marker);
      }
      this.stallStarted = undefined;
    } catch (error) {
      if (this.ledger.isTransaction) this.ledger.exec('ROLLBACK');
      if (!isBusy(error) && !this.faulted) this.report(`Rows left for a later call stay pending (${messageOf(error)}).`, 'fault');
      return;
    }
    this.committed();
  }

  private closeAll(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    for (const db of [...this.locks, ...[...this.probes.values()].map((probe) => probe.db), this.ledger, this.live]) {
      try {
        db.close();
      } catch (error) {
        this.report(`A connection could not close (${messageOf(error)}).`, 'fault');
      }
    }
    this.locks.clear();
    this.probes.clear();
    this.statements.clear();
  }

  /** A prepared statement of the ledger, kept for the instance's life. */
  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (statement === undefined) {
      statement = this.ledger.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  private booking(rowId: number, amount: number, afterRelease: () => void): MachineBooking {
    let released = false;
    return {
      setOutstanding: (outstanding) => this.tryUpdate(released, 'UPDATE machine_entries SET outstanding = ? WHERE row_id = ? AND instance_id = ?', Math.max(0, Math.min(amount, outstanding)), rowId),
      setExpiry: (at) => this.tryUpdate(released, 'UPDATE machine_entries SET expires_at = ? WHERE row_id = ? AND instance_id = ?', at ?? null, rowId),
      release: () => {
        if (released) return;
        released = true;
        try {
          if (!this.stopped) this.deleteRow(rowId);
        } finally {
          if (!this.stopped) afterRelease();
        }
      },
    };
  }

  /** A write that may answer `busy`: it does not wait for another process that holds the ledger. */
  private tryUpdate(released: boolean, sql: string, value: number | string | null, rowId: number): MachineWrite {
    if (released || this.stopped) return WRITTEN;
    this.setTimeout(0);
    try {
      this.sql(sql).run(value, rowId, this.identity.instanceId);
    } catch (error) {
      if (isBusy(error)) return BUSY;
      throw error;
    }
    this.committed();
    return WRITTEN;
  }

  private insertMarker(marker: Marker): void {
    try {
      if (this.write(() => (marker.rowId = this.insert(marker.resourceId, 'waiting', 0, null, marker.since)))) return;
    } catch (error) {
      this.report(`A waiting marker is left for a later call (${messageOf(error)}).`, 'fault');
    }
    this.pendingMarkers.add(marker);
    this.retryPending();
  }

  /** Pending rows are written also when this profile makes no further call: others wait for a row that should be gone. */
  private retryPending(): void {
    if (this.stopped || this.retryTimer !== undefined || (this.pendingMarkers.size === 0 && this.pendingDeletes.size === 0)) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.stopped) return;
      try {
        this.flush();
      } catch (error) {
        this.report(`Pending rows could not be flushed (${messageOf(error)}).`, 'fault');
      } finally {
        this.retryPending();
      }
    }, 1_000);
    this.retryTimer.unref();
  }

  private insert(resourceId: ResourceId, kind: MachineEntry['kind'], amount: number, expiresAt: string | null, waitingSince: string | null): number {
    const { profileId, instanceId, pid } = this.identity;
    const result = this.sql('INSERT INTO machine_entries (resource_id, kind, amount, outstanding, profile_id, instance_id, pid, expires_at, waiting_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      resourceId,
      kind,
      amount,
      amount,
      profileId,
      instanceId,
      pid,
      expiresAt,
      waitingSince,
    );
    return Number(result.lastInsertRowid);
  }

  /** Deletes a row now, or leaves it for a later call: a row left behind only reserves more than needed. */
  private deleteRow(rowId: number): void {
    try {
      if (this.write(() => void this.sql('DELETE FROM machine_entries WHERE row_id = ? AND instance_id = ?').run(rowId, this.identity.instanceId))) return;
    } catch (error) {
      this.report(`A row is left for a later call (${messageOf(error)}).`, 'fault');
    }
    this.pendingDeletes.add(rowId);
    this.retryPending();
  }

  private totals(resourceId: ResourceId): MachineTotals {
    return this.sql(`SELECT coalesce(sum(amount), 0) AS amount, coalesce(sum(outstanding), 0) AS outstanding FROM machine_entries WHERE kind = 'ledger' AND resource_id = ? AND instance_id <> ?`).get(
      resourceId,
      this.identity.instanceId,
    ) as unknown as MachineTotals;
  }

  private setTimeout(ms: number): void {
    if (this.ledgerTimeout === ms) return;
    this.ledger.exec(`PRAGMA busy_timeout = ${ms}`);
    this.ledgerTimeout = ms;
  }

  /**
   * Runs a write and answers whether it was done. While another process holds the ledger, each try waits `TRY_WAIT_MS`; once the
   * stall has lasted `STALL_BUDGET_MS` every try answers at once, until a write goes through and the budget is whole again. An
   * error other than a busy ledger passes to the caller.
   */
  private write(run: () => void): boolean {
    for (;;) {
      const spent = this.stallStarted !== undefined && performance.now() - this.stallStarted >= STALL_BUDGET_MS;
      this.setTimeout(spent ? 0 : TRY_WAIT_MS);
      try {
        run();
      } catch (error) {
        if (!isBusy(error)) throw error;
        this.stallStarted ??= performance.now();
        if (spent) return false;
        continue;
      }
      this.stallStarted = undefined;
      this.committed();
      return true;
    }
  }

  /** Purges the dead instances; answers the ids that a read must leave out, as a JSON list, when the purge could not be written. */
  private purge(): string {
    const dead = this.deadInstances();
    if (dead.length === 0) return '[]';
    if (this.write(() => void this.deleteRowsOf(dead))) {
      this.forget(dead);
      return '[]';
    }
    return JSON.stringify(dead);
  }

  /** The other instances that have rows in the ledger. */
  private instancesWithRows(): string[] {
    return (this.sql('SELECT DISTINCT instance_id FROM machine_entries WHERE instance_id <> ?').all(this.identity.instanceId) as { instance_id: string }[]).map((row) => row.instance_id);
  }

  /** The other instances with rows that are dead. */
  private deadInstances(): string[] {
    const ids = this.instancesWithRows();
    for (const [id, probe] of this.probes) {
      if (ids.includes(id)) continue;
      // The instance stopped in order and took its rows with it.
      probe.db.close();
      this.probes.delete(id);
    }
    this.dropLivenessFaultsWithoutRows(ids);
    return ids.filter((id) => !this.isAlive(id));
  }

  private deleteRowsOf(dead: readonly string[]): number {
    let removed = 0;
    const remove = this.sql('DELETE FROM machine_entries WHERE instance_id = ?');
    for (const id of dead) removed += Number(remove.run(id).changes);
    return removed;
  }

  /** Drops what this instance keeps of dead instances, their liveness files included. */
  private forget(dead: readonly string[]): void {
    for (const id of dead) {
      this.probes.get(id)?.db.close();
      this.probes.delete(id);
      if (!INSTANCE_ID.test(id)) continue;
      unlinkQuietly(this.liveFile(id));
      unlinkQuietly(`${this.liveFile(id)}-journal`);
    }
  }

  /**
   * Whether the instance holds its liveness lock. Dead means exactly: its liveness file is missing, or a read of it succeeds, which
   * only happens when nobody holds the exclusive transaction. A busy read is alive; so is every other failure (no descriptor left,
   * an I/O error), which goes to `onError`, since a profile that cannot look must not take another's rows. An id that is not one
   * has no liveness file and is dead.
   */
  private isAlive(instanceId: string): boolean {
    if (!INSTANCE_ID.test(instanceId)) return false;
    const path = this.liveFile(instanceId);
    let probe = this.probes.get(instanceId);
    if (probe === undefined) {
      try {
        lstatSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.livenessChecked(instanceId);
          return false;
        }
        this.livenessFault(instanceId, error);
        return true;
      }
      try {
        const db = new DatabaseSync(path, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 0');
        // `user_version` compiles without the schema, so it can be prepared while the owner holds the file; reading it needs the lock.
        probe = { db, read: db.prepare('PRAGMA user_version') };
      } catch (error) {
        this.livenessFault(instanceId, error);
        return true;
      }
      this.probes.set(instanceId, probe);
    }
    try {
      probe.read.get();
    } catch (error) {
      if (!isBusy(error)) {
        this.livenessFault(instanceId, error);
        return true;
      }
      this.livenessChecked(instanceId);
      return true;
    }
    this.livenessChecked(instanceId);
    return false;
  }

  /** Liveness files of instances that died with no rows: removed once they are old enough not to belong to a starting instance. */
  private removeStrayLiveFiles(): void {
    const now = Date.now();
    for (const name of readdirSync(this.directory)) {
      if (!name.startsWith(LIVE_PREFIX) || !name.endsWith(SUFFIX)) continue;
      const id = name.slice(LIVE_PREFIX.length, -SUFFIX.length);
      if (id === this.identity.instanceId || !INSTANCE_ID.test(id)) continue;
      let age: number;
      try {
        age = now - lstatSync(this.liveFile(id)).mtimeMs;
      } catch {
        continue;
      }
      if (age < STRAY_LIVE_MS || this.isAlive(id)) continue;
      this.forget([id]);
    }
    for (const probe of this.probes.values()) probe.db.close();
    this.probes.clear();
    this.dropLivenessFaultsWithoutRows(this.instancesWithRows());
  }

  private liveFile(instanceId: string): string {
    return join(this.directory, `${LIVE_PREFIX}${instanceId}${SUFFIX}`);
  }
}

function checkedResourceId(resourceId: ResourceId): ResourceId {
  if (!RESOURCE_ID.test(resourceId)) throw new Error(`Not a resource id: ${JSON.stringify(resourceId)}`);
  return resourceId;
}

function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) throw new Error(`The lock directory ${directory} is not a directory.`);
  if ((stat.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
}

/**
 * Takes the liveness lock on an empty file. Nothing is written; SQLite may still keep an empty `-journal` beside the file while
 * the transaction is open, which a close removes and the purge removes after a kill.
 */
function takeLiveness(path: string): DatabaseSync {
  const live = new DatabaseSync(path);
  try {
    narrowMode(path);
    live.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (error) {
    live.close();
    throw error;
  }
  return live;
}

function openLedger(path: string): DatabaseSync {
  const ledger = new DatabaseSync(path);
  try {
    ledger.exec(`PRAGMA busy_timeout = ${STALL_BUDGET_MS}`);
    const applicationId = (ledger.prepare('PRAGMA application_id').get() as { application_id: number }).application_id;
    const tables = (ledger.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((row) => row.name);
    const ours = applicationId === LEDGER_APPLICATION_ID || (applicationId === 0 && tables.every((name) => name === 'machine_entries'));
    if (!ours) throw new Error(`The file ${path} is not a ledger of the lock directory.`);
    narrowMode(path);
    ledger.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL');
    ledger.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS machine_entries (
        row_id INTEGER PRIMARY KEY,
        resource_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('lock', 'ledger', 'waiting')),
        amount REAL NOT NULL CHECK (amount >= 0),
        outstanding REAL NOT NULL CHECK (outstanding >= 0),
        profile_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        expires_at TEXT,
        waiting_since TEXT,
        CHECK ((kind = 'waiting') = (waiting_since IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS machine_entries_by_resource ON machine_entries (resource_id, kind);
      CREATE INDEX IF NOT EXISTS machine_entries_by_instance ON machine_entries (instance_id);
      PRAGMA application_id = ${LEDGER_APPLICATION_ID};
      COMMIT;`);
    for (const extra of ['-wal', '-shm']) {
      try {
        chmodSync(path + extra, 0o600);
      } catch {
        // SQLite gives these files the mode of the ledger; a missing one needs nothing.
      }
    }
  } catch (error) {
    ledger.close();
    throw error;
  }
  return ledger;
}

/** Whether a file is at the path; a path that cannot be looked at counts as taken. */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone: another instance purged it first.
  }
}
