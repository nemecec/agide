import type { Caller } from '../../commands/types';
import { cleanLine } from '../../inbox/text';
import type { InboxService } from '../../inbox/types';
import type { CoordSettings } from '../settings';
import { COORD_ORIGINS, FLOOR_RESOLVE_MARGIN_MIB, floorDedupeKey, waitDedupeKey, type CoordClock, type HolderRef, type HolderView, type Lease, type Measurer, type ResourceDefinition, type ResourceId, type ResourceMeasure, type ResourceSource, type ResourceView } from '../types';

const MINUTE_MS = 60_000;

type DiskDefinition = ResourceDefinition & { readonly measure: Extract<ResourceMeasure, { readonly source: 'disk' }> };
const UI: Caller = { kind: 'ui' };

/** The payload of a wait alert: the resource and the holders the card can release. */
export interface WaitAlertPayload {
  readonly resourceId: ResourceId;
  readonly holders: readonly { readonly leaseId: string; readonly holder: string }[];
}

/** The payload of a floor alert. */
export interface FloorAlertPayload {
  readonly resourceId: ResourceId;
  readonly floorMiB: number;
  readonly figureMiB: number;
}

export interface CoordAlertDeps {
  readonly inbox: Pick<InboxService, 'post' | 'resolveByDedupeKey' | 'list' | 'resolve'>;
  readonly clock: CoordClock;
  readonly settings: () => CoordSettings;
  readonly resources: ResourceSource;
  readonly measurer: Measurer;
  readonly leases: {
    /** The queued requests in queue order. */
    waiting(): readonly Lease[];
    resources(caller: Caller): readonly ResourceView[];
  };
}

/**
 * The inbox alerts of the leases (0050 section 5.10): a request that has waited `waitAlertMinutes` for a resource, and a measured
 * disk below its floor. Each is posted once when it starts and resolved when it ends: the wait alert when no request waits for the
 * resource that this profile holds back (a paused or removed resource), the floor alert when the figure is back above the floor plus `FLOOR_RESOLVE_MARGIN_MIB`. The messages are app text with
 * the cleaned resource title. Wait alerts that an earlier run left open are resolved at the start, since no request outlives the app.
 */
export class CoordAlerts {
  private readonly waitAlerted = new Set<ResourceId>();
  /** Per disk resource: below its floor, above it, or not yet read in this run. */
  private readonly belowFloor = new Map<ResourceId, boolean>();
  /** The folder each disk resource was last checked on; a move to another folder is a new disk. */
  private readonly folders = new Map<ResourceId, string>();

  constructor(private readonly deps: CoordAlertDeps) {
    const disks = new Set(this.disks().map((definition) => definition.id));
    for (const item of deps.inbox.list({ states: ['new', 'seen', 'snoozed'], sources: ['app'] })) {
      if (item.origin === COORD_ORIGINS.wait) deps.inbox.resolve(item.id, 'superseded');
      else if (item.origin === COORD_ORIGINS.floor && !disks.has((item.payload as Partial<FloorAlertPayload> | undefined)?.resourceId ?? '')) deps.inbox.resolve(item.id, 'superseded');
    }
  }

  check(): void {
    this.checkWaits();
    this.checkFloors();
  }

  private checkWaits(): void {
    const now = this.deps.clock.now().getTime();
    const oldest = new Map<ResourceId, Lease>();
    const count = new Map<ResourceId, number>();
    for (const lease of this.deps.leases.waiting()) {
      if (this.heldBack(lease)) continue;
      for (const part of lease.parts) {
        count.set(part.resourceId, (count.get(part.resourceId) ?? 0) + 1);
        const current = oldest.get(part.resourceId);
        if (current === undefined || Date.parse(lease.requestedAt) < Date.parse(current.requestedAt)) oldest.set(part.resourceId, lease);
      }
    }
    const threshold = this.deps.settings().waitAlertMinutes;
    for (const [resourceId, waiter] of oldest) {
      const minutes = Math.floor((now - Date.parse(waiter.requestedAt)) / MINUTE_MS);
      if (minutes < threshold || this.waitAlerted.has(resourceId)) continue;
      const definition = this.definition(resourceId);
      if (definition === undefined) continue;
      this.waitAlerted.add(resourceId);
      const holders = this.holdersOf(resourceId);
      const payload: WaitAlertPayload = { resourceId, holders: holders.flatMap((holder) => (holder.leaseId === undefined ? [] : [{ leaseId: holder.leaseId, holder: holderName(holder) }])) };
      this.deps.inbox.post({
        folderId: definition.folderId,
        kind: 'alert',
        urgency: 'normal',
        source: 'app',
        origin: COORD_ORIGINS.wait,
        dedupeKey: waitDedupeKey(resourceId),
        message: this.unread(definition)
          ? `${cleanLine(definition.title)} has no reading; ${waitingRequests(count.get(resourceId) ?? 1)}`
          : `${cleanLine(definition.title)}: ${waiterName(waiter.holder)} has waited ${minutes} minutes`,
        ...(holders.length === 0 ? {} : { details: `Held by: ${holders.map(holderName).join('; ')}` }),
        textAuthor: 'app',
        payload,
      });
    }
    for (const resourceId of [...this.waitAlerted]) {
      if (oldest.has(resourceId)) continue;
      this.waitAlerted.delete(resourceId);
      this.deps.inbox.resolveByDedupeKey(waitDedupeKey(resourceId), 'superseded');
    }
  }

  private checkFloors(): void {
    const disks = this.disks();
    for (const definition of disks) {
      const folder = this.folders.get(definition.id);
      if (folder !== undefined && folder !== definition.measure.folder) this.forgetFloor(definition.id);
      this.folders.set(definition.id, definition.measure.folder);
      const figure = this.deps.measurer.figure(definition);
      if (figure === undefined) continue;
      const floor = definition.measure.floorMiB;
      const was = this.belowFloor.get(definition.id);
      if (figure.value < floor) {
        if (was === true) continue;
        this.belowFloor.set(definition.id, true);
        const holders = this.holdersOf(definition.id);
        const payload: FloorAlertPayload = { resourceId: definition.id, floorMiB: floor, figureMiB: figure.value };
        this.deps.inbox.post({
          folderId: definition.folderId,
          kind: 'alert',
          urgency: 'high',
          source: 'app',
          origin: COORD_ORIGINS.floor,
          dedupeKey: floorDedupeKey(definition.id),
          message: `${cleanLine(definition.title)} is below its floor of ${floor} MiB`,
          details: [`Free: ${figure.value} MiB at ${figure.at}.`, ...holders.map((holder) => `${holderName(holder)}: reserved ${holder.amount} MiB, reported use ${holder.reportedUse ?? 'none'}`)].join('\n'),
          textAuthor: 'app',
          payload,
        });
      } else if (figure.value >= floor + FLOOR_RESOLVE_MARGIN_MIB && was !== false) {
        // Also on the first reading of a run: a floor alert of an earlier run resolves once the disk has room again.
        this.belowFloor.set(definition.id, false);
        this.deps.inbox.resolveByDedupeKey(floorDedupeKey(definition.id), 'superseded');
      }
    }
    // A resource that was removed, or whose measure is no longer a disk, has no floor.
    const ids = new Set(disks.map((definition) => definition.id));
    for (const resourceId of [...this.folders.keys()]) {
      if (ids.has(resourceId)) continue;
      this.folders.delete(resourceId);
      this.forgetFloor(resourceId);
    }
  }

  /** Resolves the floor alert of a disk that is gone or moved; the next figure is judged as the first of the run. */
  private forgetFloor(resourceId: ResourceId): void {
    const below = this.belowFloor.get(resourceId);
    this.belowFloor.delete(resourceId);
    if (below === true) this.deps.inbox.resolveByDedupeKey(floorDedupeKey(resourceId), 'superseded');
  }

  private disks(): DiskDefinition[] {
    return this.deps.resources.list().filter((definition): definition is DiskDefinition => definition.measure.source === 'disk');
  }

  /** A request for a paused or removed resource waits for this profile, not for a holder. */
  private heldBack(lease: Lease): boolean {
    return lease.parts.some((part) => this.definition(part.resourceId)?.paused ?? true);
  }

  private unread(definition: ResourceDefinition): boolean {
    return definition.measure.source !== 'none' && this.deps.measurer.figure(definition) === undefined;
  }

  private definition(resourceId: ResourceId): ResourceDefinition | undefined {
    return this.deps.resources.list().find((definition) => definition.id === resourceId);
  }

  private holdersOf(resourceId: ResourceId): readonly HolderView[] {
    return this.deps.leases.resources(UI).find((view) => view.definition.id === resourceId)?.holders ?? [];
  }
}

function waitingRequests(count: number): string {
  return count === 1 ? 'a request waits' : `${count} requests wait`;
}

/** What waited, as the wait alert says it. */
function waiterName(holder: HolderRef): string {
  if (holder.kind === 'session') return 'a session';
  if (holder.kind === 'app') return 'the app';
  return 'your request';
}

/** The holder as the alert names it: the session's title, the app's run or the user. */
function holderName(holder: HolderView): string {
  if (holder.holderKind === 'user') return 'you';
  if (holder.holderKind === 'app') return `the app (${holder.label ?? 'run'})`;
  return `session ${cleanLine(holder.title ?? '') || holder.sessionId || 'unknown'}`;
}
