import type { MachineBooking, MachineElsewhere, MachineEntry, MachineLocks, MachineTotals, MachineWaiting } from '../machineLocks';
import type { ResourceId } from '../types';

/**
 * The machine locks that the lease service holds while the lock directory may open later (0051 section 9.1). Each call goes to
 * the instance it holds; `switchTo` swaps in the lock directory when it opens. While it is closed the instance is the profile alone
 * (`NO_MACHINE_LOCKS`), whose bookings stay local until released. Waiting markers transfer their original queue times to the
 * ledger on the switch, and their clear handles follow them. New acquires after the switch go to the ledger;
 * `localLeases` says whether any local booking is held.
 */
export class SwitchableMachineLocks implements MachineLocks {
  private current: MachineLocks;
  private open: boolean;
  /** Bookings made while the directory was closed and not released yet. */
  private closedBookings = 0;
  /** Waiting markers made while the directory was closed and not cleared yet; the switch writes them to the ledger. */
  private readonly closedMarkers = new Set<{ readonly resourceId: ResourceId; readonly since: string; inner: MachineWaiting }>();
  private disposed = false;

  /**
   * `open` says whether `initial` is the lock directory; `onLocalLeases` hears each change of `localLeases`.
   */
  constructor(
    initial: MachineLocks,
    open: boolean,
    private readonly onLocalLeases: () => void = () => undefined,
  ) {
    this.current = initial;
    this.open = open;
  }

  /** Bookings made while the directory was closed are held after it opened. */
  get localLeases(): boolean {
    return this.open && this.closedBookings > 0;
  }

  /** Swaps in the opened lock directory. After `dispose` the new instance is disposed at once and nothing changes. */
  switchTo(locks: MachineLocks): void {
    if (this.disposed) {
      locks.dispose();
      return;
    }
    const before = this.localLeases;
    const closed = this.current;
    this.current = locks;
    this.open = true;
    closed.dispose();
    for (const marker of this.closedMarkers) marker.inner = locks.markWaiting(marker.resourceId, marker.since);
    this.closedMarkers.clear();
    if (this.localLeases !== before) this.onLocalLeases();
  }

  tryLock(resourceId: ResourceId, expiresAt?: string): MachineBooking | undefined {
    return this.counted(this.current.tryLock(resourceId, expiresAt));
  }

  tryBook(resourceId: ResourceId, amount: number, fits: (others: MachineTotals) => boolean, expiresAt?: string): MachineBooking | undefined {
    return this.counted(this.current.tryBook(resourceId, amount, fits, expiresAt));
  }

  markWaiting(resourceId: ResourceId, since: string): MachineWaiting {
    if (this.open) return this.current.markWaiting(resourceId, since);
    const marker = { resourceId, since, inner: this.current.markWaiting(resourceId, since) };
    this.closedMarkers.add(marker);
    return {
      clear: () => {
        this.closedMarkers.delete(marker);
        marker.inner.clear();
      },
    };
  }

  waitsAhead(resourceId: ResourceId, since: string): boolean {
    return this.current.waitsAhead(resourceId, since);
  }

  elsewhere(resourceId: ResourceId): MachineElsewhere {
    return this.current.elsewhere(resourceId);
  }

  entries(): readonly MachineEntry[] {
    return this.current.entries();
  }

  purgeDead(): number {
    return this.current.purgeDead();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.current.dispose();
  }

  /** A booking made while the directory is closed counts until its release. */
  private counted(booking: MachineBooking | undefined): MachineBooking | undefined {
    if (booking === undefined || this.open) return booking;
    this.closedBookings++;
    let released = false;
    return {
      setOutstanding: (outstanding) => booking.setOutstanding(outstanding),
      setExpiry: (at) => booking.setExpiry(at),
      release: () => {
        booking.release();
        if (released) return;
        released = true;
        const before = this.localLeases;
        this.closedBookings--;
        if (this.localLeases !== before) this.onLocalLeases();
      },
    };
  }
}
