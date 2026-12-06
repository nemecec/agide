import { describe, expect, it } from 'vitest';
import type { Caller } from '../commands/types';
import type { Notice } from '../inbox/delivery/types';
import type { FakeCoordWorld, FakeMeasurer, FakeResources } from './fakes';
import type { MachineEntry, MachineIdentity, MachineLocks } from './machineLocks';
import type { CoordSettings } from './settings';
import { CoordError, yieldLines, type AcquireResult, type AppLeases, type CoordClock, type CoordEvent, type Lease, type LeasePart, type LeaseService, type ResourceDefinition } from './types';

/** One profile of the machine as the stress suite drives it. */
export interface StressProfile {
  readonly service: LeaseService;
  readonly app: AppLeases;
  readonly world: FakeCoordWorld;
  readonly measurer: FakeMeasurer;
  readonly resources: FakeResources;
  readonly machine: MachineLocks;
  /**
   * The queued requests in local order with their queue times, when the service can show them. With it the suite also checks
   * the order invariant, the queue time of a move and that every waiting marker belongs to a queued request.
   */
  readonly queue?: () => readonly { readonly leaseId: string; readonly queueTime: string }[];
}

/** The machine of one sequence: profiles over one lock directory and one clock. */
export interface StressMachine {
  /** A profile over the clock and the settings; `onNotice` hears each notice as the service enqueues it. */
  profile(identity: MachineIdentity, clock: CoordClock, settings: CoordSettings, onNotice: (notice: Notice) => void): StressProfile;
  /** The process of an instance dies: the operating system gives up its locks. */
  kill(instanceId: string): void;
}

export interface LeaseStressOptions {
  /** The profile settings every profile reads. */
  readonly settings: CoordSettings;
  /** Seeds of the default run; `AGIDE_STRESS_SEEDS` (comma separated) replaces them. */
  readonly seeds?: readonly number[];
  /** Sequences per seed and weight set; `AGIDE_STRESS_SEQUENCES` replaces it. */
  readonly sequences?: number;
}

const MINUTE = 60_000;
const RESOURCES = ['desktop', 'printer', 'runs', 'scratch'] as const;
const CAPACITY = 4;
const FLOOR = 100;
const SETS: readonly (readonly string[])[] = [['printer', 'desktop'], ['desktop', 'runs'], ['scratch', 'printer'], ['runs', 'scratch'], ['runs', 'printer', 'desktop'], ['desktop', 'scratch']];
const CLAIM_SECONDS = 20;
const OFFER_MINUTES = 2;

/** Short holds and graces, so that a sequence of a few minutes passes through every rule. */
const DEFINITIONS: Record<string, Omit<ResourceDefinition, 'rank'>> = {
  desktop: { id: 'desktop', title: 'Desktop', kind: 'exclusive', measure: { source: 'none' }, defaultHoldMinutes: 2, maxHoldMinutes: 4, idleReleaseMinutes: 1, yieldGraceMinutes: 1, folderId: null, builtin: false, paused: false },
  printer: { id: 'printer', title: 'Printer', kind: 'exclusive', measure: { source: 'none' }, defaultHoldMinutes: 1, maxHoldMinutes: 3, idleReleaseMinutes: 1, yieldGraceMinutes: 2, folderId: null, builtin: false, paused: false },
  runs: { id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: CAPACITY, measure: { source: 'none' }, defaultHoldMinutes: 2, maxHoldMinutes: 4, idleReleaseMinutes: null, yieldGraceMinutes: null, folderId: null, builtin: false, paused: false },
  scratch: { id: 'scratch', title: 'Scratch', kind: 'counted', unit: 'MiB', measure: { source: 'disk', folder: '/home/u', floorMiB: FLOOR }, defaultHoldMinutes: 3, maxHoldMinutes: 5, idleReleaseMinutes: 2, yieldGraceMinutes: 1, folderId: null, builtin: false, paused: false },
};

/** The operations and how often each comes up. */
function weights(focused: boolean): readonly (readonly [string, number])[] {
  const base: [string, number][] = [
    ['acquire', 16], ['acquireSet', 7], ['holdForMe', 2], ['appAcquire', 2], ['appRelease', 2], ['appAbort', 1],
    ['release', 12], ['renew', 8], ['revoke', 3], ['sessionEnd', 1.5], ['sessionNew', 2], ['silentExit', 0.7],
    ['idle', 6], ['busy', 4], ['background', 2], ['claim', 10], ['moveToFront', 5], ['abortCall', 2],
    ['pause', 2], ['resume', 3], ['remove', 1], ['removeDefinitionOnly', 0.7], ['announceRemoval', 0.7], ['restore', 2],
    ['figureSet', 3], ['figureGoneHere', 1], ['figureBack', 2],
    ['advanceSmall', 8], ['advanceMedium', 3], ['stepBack', 3], ['sweep', 4], ['kill', 1], ['quit', 0.5], ['spawn', 1.5], ['quiet', 3], ['forget', 2], ['readEnded', 2],
  ];
  if (!focused) return base;
  // More moves, clock steps back and single requests; fewer long waits, deaths and removals.
  const focus: Record<string, number> = { moveToFront: 12, stepBack: 8, acquire: 24, advanceMedium: 1, kill: 1 / 3, remove: 1 / 3 };
  return base.map(([name, weight]) => [name, focus[name] ?? weight] as const);
}

// The random source and the clock

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const settle = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Timers run on a monotonic time, as Node's timers do, and a step back moves only the wall time that `now()` reads. The harness
 * `FakeClock` keeps each timer at an absolute fake time, so after a step back of a minute the sweep timer would wait a minute of
 * advances before it runs again, and the suite would report stuck queues that the app never has.
 */
class StressClock {
  private monotonic = 0;
  private offset = Date.parse('2026-12-06T09:00:00.000Z');
  private timers: { id: number; at: number; run: () => void }[] = [];
  private next = 1;

  now(): Date {
    return new Date(this.monotonic + this.offset);
  }

  /** A clock for one profile; its timers stop when the profile dies. */
  forProfile(alive: () => boolean): CoordClock {
    return {
      now: () => this.now(),
      setTimer: (ms, run) => {
        const timer = { id: this.next++, at: this.monotonic + Math.max(0, ms), run: () => alive() && run() };
        this.timers.push(timer);
        return () => {
          this.timers = this.timers.filter((other) => other !== timer);
        };
      },
    };
  }

  stepBack(ms: number): void {
    this.offset -= ms;
  }

  /** Runs the due timers in order; `afterEach` checks the state after every one. */
  async advance(ms: number, afterEach: () => Promise<void>): Promise<void> {
    const end = this.monotonic + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.monotonic = Math.max(this.monotonic, due.at);
      due.run();
      await afterEach();
    }
    this.monotonic = end;
    await settle();
  }
}

// The model of one sequence

class Violation extends Error {
  constructor(
    readonly invariant: string,
    detail: string,
  ) {
    super(`${invariant}: ${detail}`);
  }
}

interface Tracked {
  readonly leaseId: string;
  readonly parts: readonly LeasePart[];
  readonly caller: Caller | undefined;
  state: string;
}

interface Profile {
  readonly id: string;
  readonly instanceId: string;
  readonly p: StressProfile;
  alive: boolean;
  blind: boolean;
  readonly paused: Set<string>;
  readonly unannounced: Set<string>;
  readonly sessions: string[];
  readonly gone: Set<string>;
  nextSession: number;
  readonly leases: Map<string, Tracked>;
  readonly apps: { handle?: { release(): void }; controller: AbortController; done: boolean }[];
  readonly calls: AbortController[];
  queueTimes: Map<string, string>;
}

type Op = { readonly kind: string; readonly r: readonly number[] };

const pick = <T,>(list: readonly T[], r: number): T | undefined => (list.length === 0 ? undefined : list[Math.floor(r * list.length) % list.length]);
const shares = (a: readonly LeasePart[], b: readonly LeasePart[]): boolean => a.some((x) => b.some((y) => y.resourceId === x.resourceId));
const mcp = (sessionId: string): Caller => ({ kind: 'mcp', sessionId, folderId: 'root' });

class Sequence {
  private readonly clock = new StressClock();
  private readonly profiles: Profile[] = [];
  private readonly killed = new Set<string>();
  private readonly ended = new Set<string>();
  private instances = 0;
  private truthFigure = 700;
  private failure: Violation | undefined;
  /**
   * The request whose `acquire` call runs its synchronous part: the service creates the lease and may grant it before the call
   * returns, so its first event registers it in the model, with the time of the request for the grant check.
   */
  private pending: { readonly parts: readonly LeasePart[]; readonly caller: Caller | undefined; readonly time: string } | undefined;

  constructor(
    private readonly machine: StressMachine,
    private readonly settings: CoordSettings,
    profiles: number,
  ) {
    for (let slot = 0; slot < profiles; slot += 1) this.spawn(slot);
  }

  fail(invariant: string, detail: string): never {
    throw new Violation(invariant, detail);
  }

  private alive(): Profile[] {
    return this.profiles.filter((profile) => profile.alive);
  }

  private spawn(slot: number): Profile {
    const id = ['work', 'home', 'lab'][slot] ?? 'work';
    this.instances += 1;
    // The ids sort differently from the slots, so ties go either way.
    const instanceId = `i${(this.instances * 7919) % 97}-${id}-${this.instances}`;
    const holder: { profile?: Profile } = {};
    const clock = this.clock.forProfile(() => holder.profile?.alive === true);
    const p = this.machine.profile({ profileId: id, instanceId, pid: 100 + slot }, clock, this.settings, (notice) => holder.profile !== undefined && this.onNotice(holder.profile, notice));
    RESOURCES.forEach((resourceId, rank) => p.resources.put({ ...DEFINITIONS[resourceId], rank } as ResourceDefinition));
    p.measurer.set('scratch', this.truthFigure);
    const profile: Profile = { id, instanceId, p, alive: true, blind: false, paused: new Set(), unannounced: new Set(), sessions: [], gone: new Set(), nextSession: 1, leases: new Map(), apps: [], calls: [], queueTimes: new Map() };
    holder.profile = profile;
    for (let index = 0; index < 3; index += 1) this.newSession(profile, index === 0 ? 'busy' : 'idle');
    p.service.subscribe((event) => this.onEvent(profile, event));
    this.profiles[slot] = profile;
    return profile;
  }

  private newSession(profile: Profile, status: 'busy' | 'idle'): string {
    const sessionId = `${profile.id}-s${profile.nextSession++}`;
    profile.p.world.add(sessionId, { status });
    profile.sessions.push(sessionId);
    return sessionId;
  }

  // Facts the model reads from the fakes and the public views

  private definition(profile: Profile, resourceId: string): ResourceDefinition | undefined {
    return profile.p.resources.list().find((definition) => definition.id === resourceId);
  }

  /** A local reason holds the request back: a part paused or gone in its profile, or measured with no figure there. */
  private heldBack(profile: Profile, parts: readonly LeasePart[]): boolean {
    return parts.some((part) => {
      const definition = this.definition(profile, part.resourceId);
      if (definition === undefined || profile.paused.has(part.resourceId)) return true;
      return definition.measure.source !== 'none' && profile.p.measurer.figure(definition) === undefined;
    });
  }

  private queued(profile: Profile): Tracked[] {
    return [...profile.leases.values()].filter((lease) => lease.state === 'queued');
  }

  private rows(): readonly MachineEntry[] {
    return this.alive()[0]?.p.machine.entries() ?? [];
  }

  private liveMarkers(): MachineEntry[] {
    return this.rows().filter((row) => row.kind === 'waiting' && !this.killed.has(row.instanceId));
  }

  /**
   * The held and offered parts of the live profiles, from the model. The stress reads no service view here: a view asks the lock
   * directory, which purges dead instances, and that read would hide a service that forgets to purge.
   */
  private reserving(resourceId: string): { profile: Profile; amount: number }[] {
    return this.alive().flatMap((profile) =>
      [...profile.leases.values()]
        .filter((lease) => lease.state === 'held' || lease.state === 'offered')
        .flatMap((lease) => lease.parts.filter((part) => part.resourceId === resourceId).map((part) => ({ profile, amount: part.amount }))),
    );
  }

  /** The outstanding amount of the ledger rows of live instances; `rows.bookings` checks that the rows match the leases. */
  private outstanding(resourceId: string): number {
    return this.rows()
      .filter((row) => row.kind === 'ledger' && row.resourceId === resourceId && !this.killed.has(row.instanceId))
      .reduce((sum, row) => sum + row.outstanding, 0);
  }

  private refreshQueueTimes(): void {
    for (const profile of this.alive()) {
      const queue = profile.p.queue?.();
      if (queue !== undefined) for (const entry of queue) profile.queueTimes.set(entry.leaseId, entry.queueTime);
    }
  }

  // Invariants

  /** At most one holder of an exclusive resource on the machine, and no more than the capacity of a counted one. */
  private checkSafety(): void {
    for (const profile of this.alive()) {
      for (const lease of profile.leases.values()) {
        const sessionId = lease.caller?.kind === 'mcp' ? lease.caller.sessionId : undefined;
        if (sessionId !== undefined && profile.gone.has(sessionId) && lease.state !== 'ended') this.fail('session.goneHolds', `${lease.leaseId} of the ended session ${sessionId} is ${lease.state}`);
      }
    }
    for (const resourceId of ['desktop', 'printer']) {
      const holders = this.reserving(resourceId);
      if (holders.length > 1) this.fail('safety.exclusive', `${resourceId} has ${holders.length} holders: ${holders.map((holder) => holder.profile.id).join(', ')}`);
    }
    const runs = this.reserving('runs').reduce((sum, holder) => sum + holder.amount, 0);
    if (runs > CAPACITY) this.fail('safety.counted', `runs reserved ${runs} of ${CAPACITY}`);
  }

  /** The lock and ledger rows of each profile are exactly its held and offered parts; each marker belongs to a queued request. */
  private checkRows(): void {
    for (const profile of this.alive()) {
      const expected: string[] = [];
      for (const lease of profile.leases.values()) {
        if (lease.state !== 'held' && lease.state !== 'offered') continue;
        for (const part of lease.parts) expected.push(`${DEFINITIONS[part.resourceId]?.kind === 'exclusive' ? 'lock' : 'ledger'}:${part.resourceId}:${part.amount}`);
      }
      const own = this.rows().filter((row) => row.instanceId === profile.instanceId);
      const actual = own.filter((row) => row.kind !== 'waiting').map((row) => `${row.kind}:${row.resourceId}:${row.amount}`);
      if (expected.sort().join() !== actual.sort().join()) this.fail('rows.bookings', `${profile.id}: expected [${expected.join(' ')}], rows [${actual.join(' ')}]`);
      const queue = profile.p.queue?.();
      if (queue === undefined) continue;
      const allowed = new Map<string, number>();
      for (const entry of queue) {
        for (const part of profile.leases.get(entry.leaseId)?.parts ?? []) allowed.set(`${part.resourceId}@${entry.queueTime}`, (allowed.get(`${part.resourceId}@${entry.queueTime}`) ?? 0) + 1);
      }
      for (const row of own.filter((candidate) => candidate.kind === 'waiting')) {
        const key = `${row.resourceId}@${row.waitingSince}`;
        const left = allowed.get(key) ?? 0;
        if (left === 0) this.fail('rows.strayMarker', `${profile.id}: marker ${key} with no queued request`);
        allowed.set(key, left - 1);
      }
    }
  }

  /** Among queued requests of a profile that share a resource, the one in front never has a later queue time. */
  private checkOrder(): void {
    for (const profile of this.alive()) {
      const queue = profile.p.queue?.() ?? [];
      queue.forEach((front, index) => {
        for (const behind of queue.slice(index + 1)) {
          const a = profile.leases.get(front.leaseId)?.parts ?? [];
          const b = profile.leases.get(behind.leaseId)?.parts ?? [];
          if (shares(a, b) && front.queueTime > behind.queueTime) this.fail('order.queueTime', `${profile.id}: ${front.leaseId} (${front.queueTime}) is in front of ${behind.leaseId} (${behind.queueTime})`);
        }
      });
    }
  }

  /** A grant: nothing local and nothing of another live profile that is ordered earlier waits for one of its resources. */
  private checkGrant(profile: Profile, leaseId: string, parts: readonly LeasePart[]): void {
    for (const part of parts) {
      const definition = this.definition(profile, part.resourceId);
      if (definition === undefined || profile.paused.has(part.resourceId)) this.fail('grant.heldBack', `${profile.id}: ${leaseId} granted ${part.resourceId}, which is paused or gone`);
    }
    const queue = profile.p.queue?.();
    const time = profile.queueTimes.get(leaseId) ?? this.pending?.time;
    if (queue !== undefined) {
      for (const lease of this.queued(profile)) {
        if (lease.leaseId === leaseId || this.heldBack(profile, lease.parts) || !shares(lease.parts, parts)) continue;
        const ahead = profile.queueTimes.get(lease.leaseId);
        if (ahead !== undefined && time !== undefined && ahead < time) this.fail('grant.localOrder', `${profile.id}: ${leaseId} (${time}) granted while ${lease.leaseId} (${ahead}) waits`);
      }
    }
    if (time === undefined) return;
    for (const row of this.liveMarkers()) {
      if (row.instanceId === profile.instanceId || !parts.some((part) => part.resourceId === row.resourceId)) continue;
      const since = row.waitingSince ?? '';
      if (since < time || (since === time && row.instanceId < profile.instanceId)) this.fail('grant.crossOrder', `${profile.id}: ${leaseId} (${time}) granted while ${row.instanceId} waits since ${since} for ${row.resourceId}`);
    }
    if (parts.some((part) => part.resourceId === 'scratch')) {
      const figure = profile.p.measurer.figure(this.definition(profile, 'scratch') as ResourceDefinition);
      const outstanding = this.outstanding('scratch');
      if (figure === undefined || outstanding > figure.value - FLOOR) this.fail('safety.disk', `${profile.id}: ${outstanding} MiB outstanding over a figure of ${figure?.value}`);
    }
  }

  /** A question that names a waiter goes out only while a request that could be granted waits for one of the lease's resources. */
  private onNotice(profile: Profile, notice: Notice): void {
    const leaseId = notice.recordId.startsWith('yield:') ? notice.recordId.slice('yield:'.length) : undefined;
    const lease = leaseId === undefined ? undefined : profile.leases.get(leaseId);
    if (lease === undefined || this.failure !== undefined || notice.noticeLine !== yieldLines(lease.leaseId).noticeLine) return;
    if (!this.someoneWaits(profile, lease.parts)) this.failure = new Violation('yield.noWaiter', `${profile.id}: ${lease.leaseId} asked with the waiter line while nothing waits`);
  }

  private onEvent(profile: Profile, event: CoordEvent): void {
    if (event.type !== 'coord.lease_changed' || this.failure !== undefined) return;
    try {
      if (this.ended.has(event.leaseId)) this.fail('ended.changed', `${event.leaseId} moved to ${event.state} after it ended`);
      if (event.state === 'ended') this.ended.add(event.leaseId);
      let lease = profile.leases.get(event.leaseId);
      if (lease === undefined && this.pending !== undefined) {
        lease = { leaseId: event.leaseId, parts: this.pending.parts, caller: this.pending.caller, state: 'new' };
        profile.leases.set(event.leaseId, lease);
      }
      if (lease === undefined) return;
      const before = lease.state;
      lease.state = event.state;
      if ((event.state === 'offered' || event.state === 'held') && before !== 'offered' && before !== 'held') this.checkGrant(profile, event.leaseId, lease.parts);
    } catch (error) {
      this.failure = error as Violation;
    }
  }

  /**
   * A queued request that nothing holds back and that fits, with no request that shares a resource with it and is blocked or does
   * not fit. Once the sweeps have run, such a request must have been served: the request first in the order among them fits.
   */
  private servable(): string[] {
    const requests = this.alive().flatMap((profile) =>
      this.queued(profile)
        .filter((lease) => !this.heldBack(profile, lease.parts))
        .map((lease) => ({ profile, lease, fits: this.fitsNow(profile, lease.parts) })),
    );
    const blocked = new Set(requests.filter((request) => !request.fits));
    let changed = true;
    while (changed) {
      changed = false;
      for (const request of requests) {
        if (blocked.has(request)) continue;
        if (requests.some((other) => other !== request && blocked.has(other) && shares(other.lease.parts, request.lease.parts))) {
          blocked.add(request);
          changed = true;
        }
      }
    }
    return requests.filter((request) => !blocked.has(request)).map((request) => `${request.profile.id}:${request.lease.leaseId}`);
  }

  /**
   * A request that fits, is not held back, and shares no resource with a waiting request of its profile or a live marker of another
   * is granted at once; a dead profile's marker blocks nobody.
   */
  private freeAtOnce(profile: Profile, leaseId: string): boolean {
    const lease = profile.leases.get(leaseId);
    if (lease === undefined || this.heldBack(profile, lease.parts) || !this.fitsNow(profile, lease.parts)) return false;
    const local = this.queued(profile).some((other) => other !== lease && !this.heldBack(profile, other.parts) && shares(other.parts, lease.parts));
    const remote = this.liveMarkers().some((row) => row.instanceId !== profile.instanceId && lease.parts.some((part) => part.resourceId === row.resourceId));
    return !local && !remote;
  }

  private fitsNow(profile: Profile, parts: readonly LeasePart[]): boolean {
    return parts.every((part) => {
      if (part.resourceId === 'desktop' || part.resourceId === 'printer') return this.reserving(part.resourceId).length === 0;
      if (part.resourceId === 'runs') return this.reserving('runs').reduce((sum, holder) => sum + holder.amount, 0) + part.amount <= CAPACITY;
      const figure = profile.p.measurer.figure(this.definition(profile, 'scratch') as ResourceDefinition);
      const outstanding = this.outstanding('scratch');
      return figure !== undefined && figure.value - FLOOR - outstanding >= part.amount;
    });
  }

  private async checkAll(): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    this.refreshQueueTimes();
    this.checkSafety();
    this.checkRows();
    this.checkOrder();
  }

  private advance(ms: number): Promise<void> {
    return this.clock.advance(ms, () => this.checkAll());
  }

  /**
   * Runs the sweeps until two seconds pass with no change. Then nothing that could be served may still wait, and no lease may still
   * hold a resource whose definition is gone.
   */
  private async quiet(): Promise<void> {
    let last = '';
    for (let round = 0, stable = 0; round < 400 && stable < 2; round += 1) {
      await this.advance(1_100);
      const now = this.signature();
      stable = now === last ? stable + 1 : 0;
      last = now;
    }
    const free = this.servable();
    if (free.length > 0) this.fail('liveness.stuck', `served by nobody, though free and first: ${free.join(', ')}`);
    for (const profile of this.alive()) {
      for (const lease of profile.leases.values()) {
        const gone = lease.parts.find((part) => this.definition(profile, part.resourceId) === undefined);
        if ((lease.state === 'held' || lease.state === 'offered') && gone !== undefined) this.fail('removed.notEnded', `${profile.id}: ${lease.leaseId} is ${lease.state} though ${gone.resourceId} is gone`);
      }
    }
  }

  private signature(): string {
    return this.alive()
      .flatMap((profile) => [...profile.leases.values()].map((lease) => `${lease.leaseId}:${lease.state}`))
      .concat(this.rows().map((row) => `${row.kind}:${row.resourceId}:${row.instanceId}:${row.waitingSince ?? ''}`))
      .join('|');
  }

  /** The user and the app let go; within the holds and graces every request is served or ends. */
  async drain(): Promise<void> {
    for (const profile of this.alive()) {
      for (const resourceId of [...profile.unannounced]) if (this.definition(profile, resourceId) === undefined) this.announce(profile, resourceId);
      profile.unannounced.clear();
    }
    for (let round = 0; round < 80; round += 1) {
      for (const profile of this.alive()) {
        for (const app of profile.apps) if (app.handle !== undefined && !app.done) ((app.done = true), app.handle.release());
        for (const lease of profile.leases.values()) {
          if (lease.state !== 'held') continue;
          if (lease.caller?.kind === 'ui') profile.p.service.release({ kind: 'ui' }, lease.leaseId);
          else if (lease.caller === undefined) profile.p.service.revoke(lease.leaseId);
        }
      }
      await this.advance(MINUTE);
      const reserving = this.alive().some((profile) => [...profile.leases.values()].some((lease) => lease.state === 'held' || lease.state === 'offered'));
      if (!reserving && this.servable().length === 0) return;
    }
    this.fail('liveness.drain', 'after 80 minutes with the user and the app gone, leases are still live');
  }

  // Operations

  private announce(profile: Profile, resourceId: string): void {
    profile.paused.delete(resourceId);
    profile.p.service.resourceRemoved(resourceId);
  }

  private async acquire(profile: Profile, caller: Caller, parts: LeasePart[], waitSeconds: number, minutes: number | undefined): Promise<string> {
    const controller = new AbortController();
    this.pending = { parts, caller, time: this.clock.now().toISOString() };
    const call = profile.p.service.acquire(caller, { parts, reason: 'stress', waitSeconds, ...(minutes === undefined ? {} : { minutes }) }, controller.signal);
    this.pending = undefined;
    profile.calls.push(controller);
    const check = (result: AcquireResult): string => {
      if (result.status === 'granted' && result.lease.state !== 'held') this.fail('acquire.answer', `granted with state ${result.lease.state}`);
      if (result.status === 'queued' && result.lease.state !== 'queued') this.fail('acquire.answer', `queued with state ${result.lease.state}`);
      if (waitSeconds === 0 && result.status === 'queued' && this.freeAtOnce(profile, result.lease.leaseId)) this.fail('grant.atOnce', `${profile.id}: ${result.lease.leaseId} queued though it fits and nothing waits for its resources`);
      if (result.status === 'refused' && result.reason === 'ended' && result.lease?.state !== 'ended') this.fail('acquire.answer', `refused as ended with state ${result.lease?.state}`);
      return ` -> ${result.status}${result.status === 'refused' ? ` ${result.reason}` : ''}`;
    };
    if (waitSeconds === 0) return check(await call);
    // A call that waits answers later; the model follows its lease through the events meanwhile.
    void call.then(check, (error: unknown) => {
      if (!(error instanceof CoordError)) this.failure = new Violation('unexpected.throw', String(error));
    }).catch((error: unknown) => {
      this.failure = error as Violation;
    });
    await settle();
    return ` (waits ${waitSeconds} s)`;
  }

  private partsOf(ids: readonly string[], r: number): LeasePart[] {
    return ids.map((resourceId) => ({ resourceId, amount: resourceId === 'runs' ? 1 + Math.floor(r * CAPACITY) : resourceId === 'scratch' ? 50 * (1 + Math.floor(r * 12)) : 1 }));
  }

  /** Errors that the contract allows come back as `CoordError`; anything else fails the sequence. */
  private async guarded(run: () => unknown): Promise<string> {
    try {
      const out = await run();
      return typeof out === 'string' ? out : '';
    } catch (error) {
      if (error instanceof Violation) throw error;
      if (error instanceof CoordError) return ` -> ${error.code}`;
      return this.fail('unexpected.throw', String((error as Error).stack ?? error));
    }
  }

  async run(op: Op): Promise<string> {
    const [r0 = 0, r1 = 0, r2 = 0, r3 = 0, r4 = 0, r5 = 0] = op.r;
    const profile = pick(this.alive(), r0);
    const live = (predicate: (lease: Tracked) => boolean): Tracked[] => [...(profile?.leases.values() ?? [])].filter((lease) => lease.state !== 'ended' && predicate(lease));
    const session = profile === undefined ? undefined : pick(profile.sessions, r1);
    const skip = `${op.kind} skipped`;
    if (profile === undefined) return skip;
    const service = profile.p.service;
    switch (op.kind) {
      case 'acquire':
      case 'acquireSet': {
        if (session === undefined) return skip;
        const parts = this.partsOf(op.kind === 'acquire' ? [pick(RESOURCES, r2) ?? 'desktop'] : (pick(SETS, r2) ?? []), r3);
        const wait = r4 < 0.15 ? 1 + Math.floor(r4 * 200) : 0;
        const minutes = r5 < 0.5 ? undefined : 1 + Math.floor((r5 - 0.5) * 24);
        return `${profile.id} ${session} acquires ${describeParts(parts)}` + (await this.guarded(() => this.acquire(profile, mcp(session), parts, wait, minutes)));
      }
      case 'holdForMe': {
        const ids = r2 < 0.4 ? ['desktop'] : r2 < 0.7 ? ['printer'] : r2 < 0.85 ? ['printer', 'desktop'] : ['runs'];
        const parts = this.partsOf(ids, r3);
        return `${profile.id} user holds ${describeParts(parts)}` + (await this.guarded(() => this.acquire(profile, { kind: 'ui' }, parts, 0, undefined)));
      }
      case 'appAcquire': {
        const parts = this.partsOf(r2 < 0.5 ? [pick(RESOURCES, r3) ?? 'runs'] : (pick(SETS, r3) ?? []), r4);
        const app: Profile['apps'][number] = { controller: new AbortController(), done: false };
        this.pending = { parts, caller: undefined, time: this.clock.now().toISOString() };
        const call = profile.p.app.acquire(r5 < 0.5 ? 'review-check' : 'task-start', `run-${Math.floor(r1 * 1e6)}`, parts, app.controller.signal);
        this.pending = undefined;
        void call.then(
          (handle) => {
            app.handle = handle;
          },
          (error: unknown) => {
            app.done = true;
            if (!(error instanceof CoordError)) this.failure = new Violation('unexpected.throw', String(error));
          },
        );
        profile.apps.push(app);
        await settle();
        return `${profile.id} app asks for ${describeParts(parts)}`;
      }
      case 'appRelease': {
        const app = pick(profile.apps.filter((candidate) => candidate.handle !== undefined && !candidate.done), r1);
        if (app === undefined) return skip;
        app.done = true;
        app.handle?.release();
        return `${profile.id} app releases`;
      }
      case 'appAbort': {
        const app = pick(profile.apps.filter((candidate) => !candidate.done), r1);
        if (app === undefined) return skip;
        app.done = true;
        app.controller.abort();
        await settle();
        return `${profile.id} app run stops`;
      }
      case 'release': {
        const lease = pick(live((candidate) => candidate.caller !== undefined), r1);
        if (lease?.caller === undefined) return skip;
        const caller = lease.caller;
        return `${profile.id} releases ${lease.leaseId} (${lease.state})` + (await this.guarded(() => void service.release(caller, lease.leaseId)));
      }
      case 'renew': {
        const lease = pick(live((candidate) => candidate.state === 'held' && candidate.caller?.kind === 'mcp'), r1);
        if (lease?.caller === undefined) return skip;
        const minutes = r2 < 0.3 ? undefined : 1 + Math.floor(r2 * 12);
        const counted = lease.parts.find((part) => part.resourceId === 'runs' || part.resourceId === 'scratch');
        const reportedUse = counted !== undefined && r3 < 0.5 ? Math.floor(r4 * counted.amount * 1.2) : undefined;
        const caller = lease.caller;
        const waits = this.someoneWaits(profile, lease.parts);
        return `${profile.id} renews ${lease.leaseId}` + (await this.guarded(() => {
          try {
            service.renew(caller, lease.leaseId, { ...(minutes === undefined ? {} : { minutes }), ...(reportedUse === undefined ? {} : { reportedUse }) });
          } catch (error) {
            if (error instanceof CoordError && error.code === 'refused' && !waits && lease.state === 'held') this.fail('renew.refusedWithNoWaiter', `${lease.leaseId} refused while nothing waits`);
            throw error;
          }
        }));
      }
      case 'revoke': {
        const lease = pick(live(() => true), r1);
        if (lease === undefined) return skip;
        return `${profile.id} user revokes ${lease.leaseId}` + (await this.guarded(() => void service.revoke(lease.leaseId, r2 < 0.5 ? 'stop' : undefined)));
      }
      case 'sessionEnd': {
        if (session === undefined) return skip;
        profile.p.world.setStatus(session, 'exited');
        profile.sessions.splice(profile.sessions.indexOf(session), 1);
        profile.gone.add(session);
        service.sessionEnded(session);
        return `${profile.id} ${session} ends`;
      }
      case 'silentExit': {
        if (session === undefined) return skip;
        profile.sessions.splice(profile.sessions.indexOf(session), 1);
        if (r2 < 0.5) profile.p.world.setStatus(session, 'exited');
        else profile.p.world.forget(session);
        return `${profile.id} ${session} exits with no end event`;
      }
      case 'sessionNew':
        return profile.sessions.length >= 6 ? skip : `${profile.id} new session ${this.newSession(profile, r1 < 0.5 ? 'idle' : 'busy')}`;
      case 'idle':
      case 'busy':
      case 'background': {
        if (session === undefined) return skip;
        if (op.kind === 'idle') profile.p.world.setStatus(session, 'idle');
        if (op.kind === 'busy') profile.p.world.setStatus(session, r2 < 0.8 ? 'busy' : 'waiting');
        if (op.kind === 'background') profile.p.world.setBackgroundTasks(session, r2 < 0.5 ? 0 : 1 + Math.floor(r2 * 2));
        return `${profile.id} ${session} ${op.kind}`;
      }
      case 'claim': {
        const lease = pick(live((candidate) => candidate.state === 'offered' && candidate.caller?.kind === 'mcp'), r1);
        if (lease?.caller === undefined) return skip;
        const caller = lease.caller;
        return `${profile.id} claims ${lease.leaseId}` + (await this.guarded(() => void service.status(caller, lease.leaseId)));
      }
      case 'moveToFront': {
        const lease = pick(live((candidate) => candidate.state === 'queued'), r1);
        if (lease === undefined) return skip;
        const queue = profile.p.queue?.();
        const expected = queue?.filter((entry) => shares(profile.leases.get(entry.leaseId)?.parts ?? [], lease.parts)).reduce((min, entry) => (entry.queueTime < min ? entry.queueTime : min), profile.queueTimes.get(lease.leaseId) ?? '￿');
        if (expected !== undefined) profile.queueTimes.set(lease.leaseId, expected);
        const out = `${profile.id} moves ${lease.leaseId} to the front` + (await this.guarded(() => void service.moveToFront(lease.leaseId)));
        const after = profile.p.queue?.().find((entry) => entry.leaseId === lease.leaseId);
        if (after !== undefined && expected !== undefined && after.queueTime !== expected) this.fail('move.queueTime', `${lease.leaseId} moved with ${after.queueTime}, expected ${expected}`);
        return out;
      }
      case 'abortCall': {
        const call = pick(profile.calls.filter((controller) => !controller.signal.aborted), r1);
        if (call === undefined) return skip;
        call.abort();
        await settle();
        return `${profile.id} call aborted`;
      }
      case 'pause':
      case 'resume': {
        const resourceId = pick(RESOURCES, r1) ?? 'desktop';
        if (this.definition(profile, resourceId) === undefined) return skip;
        if (op.kind === 'pause') profile.paused.add(resourceId);
        else profile.paused.delete(resourceId);
        return `${profile.id} ${op.kind}s ${resourceId}` + (await this.guarded(() => void service.setPaused(resourceId, op.kind === 'pause')));
      }
      case 'remove':
      case 'removeDefinitionOnly': {
        const resourceId = pick(RESOURCES, r1) ?? 'desktop';
        if (this.definition(profile, resourceId) === undefined) return skip;
        profile.p.resources.remove(resourceId);
        // The service forgets a pause when it hears of the removal; a definition restored before that keeps the pause.
        if (op.kind === 'remove') this.announce(profile, resourceId);
        else profile.unannounced.add(resourceId);
        return `${profile.id} removes ${resourceId}${op.kind === 'remove' ? '' : ' (not announced yet)'}`;
      }
      case 'announceRemoval': {
        if (profile.unannounced.size === 0) return skip;
        for (const resourceId of profile.unannounced) if (this.definition(profile, resourceId) === undefined) this.announce(profile, resourceId);
        profile.unannounced.clear();
        return `${profile.id} announces its removals`;
      }
      case 'restore': {
        const resourceId = pick(RESOURCES.filter((id) => this.definition(profile, id) === undefined), r1);
        if (resourceId === undefined) return skip;
        profile.p.resources.put({ ...DEFINITIONS[resourceId], rank: RESOURCES.indexOf(resourceId) } as ResourceDefinition);
        profile.unannounced.delete(resourceId);
        return `${profile.id} restores ${resourceId}`;
      }
      case 'figureSet': {
        this.truthFigure = FLOOR + Math.floor(r1 * 1200);
        for (const other of this.alive()) if (!other.blind) other.p.measurer.set('scratch', this.truthFigure);
        return `disk figure ${this.truthFigure}`;
      }
      case 'figureGoneHere':
        profile.blind = true;
        profile.p.measurer.clear('scratch');
        return `${profile.id} has no disk figure`;
      case 'figureBack':
        for (const other of this.alive()) ((other.blind = false), other.p.measurer.set('scratch', this.truthFigure));
        return 'disk figure back';
      case 'advanceSmall':
      case 'advanceMedium':
      case 'sweep': {
        const ms = op.kind === 'sweep' ? 1_000 : op.kind === 'advanceSmall' ? 1_000 + Math.floor(r1 * 4_000) : 10_000 + Math.floor(r1 * 230_000);
        await this.advance(ms);
        return `advance ${ms} ms`;
      }
      case 'stepBack': {
        const ms = 1_000 + Math.floor(r1 * 119_000);
        this.clock.stepBack(ms);
        return `the clock steps back ${ms} ms`;
      }
      case 'kill':
      case 'quit': {
        if (this.alive().length < 2) return skip;
        if (op.kind === 'quit') service.dispose();
        profile.alive = false;
        if (op.kind === 'kill') {
          this.killed.add(profile.instanceId);
          this.machine.kill(profile.instanceId);
        }
        return `${profile.id} ${op.kind === 'kill' ? 'dies' : 'quits'}`;
      }
      case 'spawn': {
        const slot = [0, 1, 2].find((index) => this.profiles[index] === undefined || this.profiles[index]?.alive === false);
        return slot === undefined ? skip : `${this.spawn(slot).id} starts`;
      }
      case 'quiet':
        await this.quiet();
        return 'quiet check';
      case 'forget': {
        if (profile === undefined) return skip;
        const before = new Date(this.clock.now().getTime() - Math.floor(r1 * 10 * 60_000));
        return `${profile.id} forgets ${profile.p.service.forgetEnded(before)} leases that ended before ${before.toISOString()}`;
      }
      case 'readEnded': {
        const lease = pick([...profile.leases.values()].filter((candidate) => candidate.state === 'ended' && candidate.caller !== undefined), r1);
        if (lease?.caller === undefined) return skip;
        const caller = lease.caller;
        const forgotten = r2 < 0.5 ? service.forgetEnded(new Date(this.clock.now().getTime() + 1)) : 0;
        const reads = (read: () => Lease, who: string): void => {
          let state: string;
          try {
            state = read().state;
          } catch (error) {
            state = error instanceof CoordError ? error.code : String(error);
          }
          if (state !== 'ended') this.fail('read.ended', `${profile.id}: ${who} reads the ended ${lease.leaseId} as ${state}`);
        };
        reads(() => service.status(caller, lease.leaseId), 'the holder');
        reads(() => service.status({ kind: 'ui' }, lease.leaseId), 'the user');
        reads(() => service.release(caller, lease.leaseId), 'a release by the holder');
        return `${profile.id} reads the ended ${lease.leaseId}` + (forgotten > 0 ? ` after forgetting ${forgotten} leases` : '');
      }
    }
    return skip;
  }

  private someoneWaits(profile: Profile, parts: readonly LeasePart[]): boolean {
    const local = this.queued(profile).some((lease) => !this.heldBack(profile, lease.parts) && shares(lease.parts, parts));
    const remote = this.liveMarkers().some((row) => row.instanceId !== profile.instanceId && parts.some((part) => part.resourceId === row.resourceId));
    return local || remote;
  }

  async finish(drain: boolean): Promise<void> {
    await this.quiet();
    if (drain) await this.drain();
    if (this.failure !== undefined) throw this.failure;
  }

  async step(op: Op): Promise<string> {
    const text = await this.run(op);
    await this.checkAll();
    return text;
  }
}

function describeParts(parts: readonly LeasePart[]): string {
  return parts.map((part) => `${part.resourceId}:${part.amount}`).join('+');
}

function operations(rand: () => number, count: number, focused: boolean): Op[] {
  const table = weights(focused);
  const total = table.reduce((sum, [, weight]) => sum + weight, 0);
  return Array.from({ length: count }, () => {
    let x = rand() * total;
    let kind = table[0]?.[0] ?? 'sweep';
    for (const [name, weight] of table) {
      if (x < weight) {
        kind = name;
        break;
      }
      x -= weight;
    }
    return { kind, r: Array.from({ length: 6 }, () => rand()) };
  });
}

async function runSequence(machine: () => StressMachine, settings: CoordSettings, profiles: number, ops: readonly Op[], drain: boolean, trace?: string[]): Promise<Violation | undefined> {
  const sequence = new Sequence(machine(), settings, profiles);
  try {
    for (const op of ops) {
      const text = await sequence.step(op);
      trace?.push(text);
    }
    await sequence.finish(drain);
    return undefined;
  } catch (error) {
    return error instanceof Violation ? error : new Violation('unexpected.throw', String((error as Error).stack ?? error));
  }
}

/** Delta debugging: the shortest list of operations that still breaks the same invariant. */
async function shrink(machine: () => StressMachine, settings: CoordSettings, profiles: number, ops: readonly Op[], invariant: string, drain: boolean): Promise<readonly Op[]> {
  let current = ops;
  let parts = 2;
  for (let budget = 2_000; current.length >= 2 && budget > 0; ) {
    const size = Math.ceil(current.length / parts);
    let reduced = false;
    for (let index = 0; index < parts && budget > 0; index += 1, budget -= 1) {
      const candidate = [...current.slice(0, index * size), ...current.slice((index + 1) * size)];
      if (candidate.length > 0 && (await runSequence(machine, settings, profiles, candidate, drain))?.invariant === invariant) {
        current = candidate;
        parts = Math.max(parts - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (parts >= current.length) break;
      parts = Math.min(current.length, parts * 2);
    }
  }
  return current;
}

function numbers(text: string | undefined): number[] | undefined {
  const list = text?.split(',').map(Number).filter((value) => Number.isFinite(value) && value > 0);
  return list === undefined || list.length === 0 ? undefined : list;
}

/**
 * A seeded random stress over two or three profiles on one lock directory (0050 section 5.3, section 14 amendments 2 and 3).
 * Each sequence runs 20 to 60 random operations, checks the invariants after every operation and every timer, ends with a quiet
 * stretch and, for every fourth sequence, a drain. A failure is shrunk to a short list of operations and reported with it.
 * `AGIDE_STRESS_SEEDS` and `AGIDE_STRESS_SEQUENCES` raise the run; `AGIDE_STRESS_WEIGHTS` picks `default` or `focused` only.
 */
export function describeLeaseStress(name: string, machine: () => StressMachine, options: LeaseStressOptions): void {
  // Seed 27 with the default weights reaches a request that must be raised to an earlier queued request than the last one.
  const seeds = numbers(process.env.AGIDE_STRESS_SEEDS) ?? options.seeds ?? [31, 27];
  const sequences = numbers(process.env.AGIDE_STRESS_SEQUENCES)?.[0] ?? options.sequences ?? 150;
  const weightSets = process.env.AGIDE_STRESS_WEIGHTS === 'focused' ? [true] : process.env.AGIDE_STRESS_WEIGHTS === 'default' ? [false] : [false, true];
  describe(`${name} (lease stress)`, () => {
    for (const seed of seeds) {
      for (const focused of weightSets) {
        it(`keeps the invariants over ${sequences} sequences of seed ${seed} with the ${focused ? 'focused' : 'default'} weights`, async () => {
          const failures: string[] = [];
          for (let index = 0; index < sequences && failures.length === 0; index += 1) {
            const rand = seeded(seed * 1_000_003 + index);
            const profiles = rand() < 0.5 ? 2 : 3;
            const ops = operations(rand, 20 + Math.floor(rand() * 41), focused);
            const drain = index % 4 === 0;
            const violation = await runSequence(machine, options.settings, profiles, ops, drain);
            if (violation === undefined) continue;
            const small = await shrink(machine, options.settings, profiles, ops, violation.invariant, drain);
            const trace: string[] = [];
            const again = await runSequence(machine, options.settings, profiles, small, drain, trace);
            failures.push([`seed ${seed}, sequence ${index}, ${profiles} profiles, drain ${drain}: ${violation.message}`, `shrunk to ${small.length} operations: ${again?.message ?? 'passes alone'}`, ...trace.map((line, at) => `  ${at + 1}. ${line}`)].join('\n'));
          }
          expect(failures, 'invariant failures').toEqual([]);
        }, 3_600_000);
      }
    }
  });
}

/** The profile settings of the stress: short waits, claims and offers. */
export function stressSettings(defaults: CoordSettings): CoordSettings {
  return { ...defaults, waitSeconds: 20, claimSeconds: CLAIM_SECONDS, offerMinutes: OFFER_MINUTES };
}
