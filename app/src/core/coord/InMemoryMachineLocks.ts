import { randomUUID } from 'node:crypto';
import type { MachineBooking, MachineElsewhere, MachineEntry, MachineIdentity, MachineLocks, MachineTotals, MachineWaiting, MachineWrite } from './machineLocks';
import type { ResourceId } from './types';

const WRITTEN: MachineWrite = { ok: true };

interface Row {
  readonly rowId: string;
  entry: MachineEntry;
}

/**
 * The lock directory of one machine in memory, shared by the instances that stand for profile processes. `kill` stands for the
 * death of a process: its exclusive locks go at once, as the operating system ends its open transactions, and its ledger rows
 * and waiting markers stay until another instance purges them. A write never answers `busy`.
 */
export class InMemoryMachineDirectory {
  readonly rows = new Map<string, Row>();
  private readonly live = new Set<string>();

  instance(identity: MachineIdentity): MachineLocks {
    this.live.add(identity.instanceId);
    return new InMemoryMachineLocks(this, identity);
  }

  kill(instanceId: string): void {
    this.live.delete(instanceId);
    for (const [id, row] of this.rows) if (row.entry.instanceId === instanceId && row.entry.kind === 'lock') this.rows.delete(id);
  }

  isLive(instanceId: string): boolean {
    return this.live.has(instanceId);
  }

  purgeDead(): number {
    let removed = 0;
    for (const [id, row] of this.rows) {
      if (this.live.has(row.entry.instanceId)) continue;
      this.rows.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** The instance stopped in order: its rows go with it. */
  leave(instanceId: string): void {
    this.live.delete(instanceId);
    for (const [id, row] of this.rows) if (row.entry.instanceId === instanceId) this.rows.delete(id);
  }
}

class InMemoryMachineLocks implements MachineLocks {
  private stopped = false;

  constructor(
    private readonly directory: InMemoryMachineDirectory,
    private readonly identity: MachineIdentity,
  ) {}

  tryLock(resourceId: ResourceId, expiresAt?: string): MachineBooking | undefined {
    if (!this.usable()) return undefined;
    const taken = [...this.directory.rows.values()].some((row) => row.entry.kind === 'lock' && row.entry.resourceId === resourceId);
    if (taken) return undefined;
    return this.add(resourceId, 'lock', 1, expiresAt);
  }

  tryBook(resourceId: ResourceId, amount: number, fits: (others: MachineTotals) => boolean, expiresAt?: string): MachineBooking | undefined {
    if (!this.usable()) return undefined;
    this.directory.purgeDead();
    if (!fits(this.totals(resourceId))) return undefined;
    return this.add(resourceId, 'ledger', amount, expiresAt);
  }

  markWaiting(resourceId: ResourceId, since: string): MachineWaiting {
    if (!this.usable()) return { clear: () => undefined };
    const rowId = randomUUID();
    this.directory.rows.set(rowId, { rowId, entry: { ...this.entry(resourceId, 'waiting', 0, undefined), waitingSince: since } });
    return { clear: () => void this.directory.rows.delete(rowId) };
  }

  waitsAhead(resourceId: ResourceId, since: string): boolean {
    this.directory.purgeDead();
    const own = this.identity.instanceId;
    return [...this.directory.rows.values()].some(({ entry }) => {
      if (entry.kind !== 'waiting' || entry.resourceId !== resourceId || entry.instanceId === own || entry.waitingSince === null) return false;
      return entry.waitingSince < since || (entry.waitingSince === since && entry.instanceId < own);
    });
  }

  elsewhere(resourceId: ResourceId): MachineElsewhere {
    this.directory.purgeDead();
    const others = [...this.directory.rows.values()].filter((row) => row.entry.resourceId === resourceId && row.entry.instanceId !== this.identity.instanceId);
    return { held: others.some((row) => row.entry.kind === 'lock'), waiting: others.some((row) => row.entry.kind === 'waiting'), ...this.totals(resourceId) };
  }

  entries(): readonly MachineEntry[] {
    return [...this.directory.rows.values()].map((row) => row.entry);
  }

  purgeDead(): number {
    return this.directory.purgeDead();
  }

  dispose(): void {
    this.stopped = true;
    this.directory.leave(this.identity.instanceId);
  }

  private usable(): boolean {
    return !this.stopped && this.directory.isLive(this.identity.instanceId);
  }

  /** The sums of the other instances' ledger rows of the resource. */
  private totals(resourceId: ResourceId): MachineTotals {
    let amount = 0;
    let outstanding = 0;
    for (const row of this.directory.rows.values()) {
      if (row.entry.kind !== 'ledger' || row.entry.resourceId !== resourceId || row.entry.instanceId === this.identity.instanceId) continue;
      amount += row.entry.amount;
      outstanding += row.entry.outstanding;
    }
    return { amount, outstanding };
  }

  private entry(resourceId: ResourceId, kind: MachineEntry['kind'], amount: number, expiresAt: string | undefined): MachineEntry {
    return { resourceId, kind, amount, outstanding: amount, profileId: this.identity.profileId, instanceId: this.identity.instanceId, pid: this.identity.pid, expiresAt: expiresAt ?? null, waitingSince: null };
  }

  private add(resourceId: ResourceId, kind: 'lock' | 'ledger', amount: number, expiresAt: string | undefined): MachineBooking {
    const rowId = randomUUID();
    const row: Row = { rowId, entry: this.entry(resourceId, kind, amount, expiresAt) };
    this.directory.rows.set(rowId, row);
    return {
      setOutstanding: (outstanding) => {
        row.entry = { ...row.entry, outstanding: Math.max(0, Math.min(row.entry.amount, outstanding)) };
        return WRITTEN;
      },
      setExpiry: (at) => {
        row.entry = { ...row.entry, expiresAt: at ?? null };
        return WRITTEN;
      },
      release: () => void this.directory.rows.delete(rowId),
    };
  }
}
