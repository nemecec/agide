import { describe, expect, it } from 'vitest';
import type { Notice } from '../inbox/delivery/types';
import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { FakeClock, FakeCoordWorld, FakeMeasurer, FakeResources, recordingDelivery } from './fakes';
import { InMemoryEndedLeases, InMemoryLeaseService } from './InMemoryLeaseService';
import { InMemoryMachineDirectory } from './InMemoryMachineLocks';
import { NO_MACHINE_LOCKS, type MachineLocks } from './machineLocks';
import { describeLeasesAcrossProfiles, describeLeaseServiceContract, type LeaseHarness, type LeaseHarnessOptions } from './leaseServiceContract';
import { DEFAULT_COORD_SETTINGS } from './settings';
import { LEASE_LOG_DAYS } from './types';


function inMemory(options: LeaseHarnessOptions = {}): LeaseHarness {
  const clock = options.clock ?? new FakeClock();
  const world = new FakeCoordWorld(clock);
  const measurer = new FakeMeasurer(clock);
  const resources = new FakeResources();
  const notices: Notice[] = [];
  const delivery = recordingDelivery(new InMemoryNoticeDelivery(world), notices);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const service = new InMemoryLeaseService({ clock, settings: () => settings, resources, sessions: world, delivery, measurer, ...(options.machine === undefined ? {} : { machine: options.machine }) });
  return { service, app: service.app, clock, world, measurer, resources, delivery, notices, settings };
}

describeLeaseServiceContract('InMemoryLeaseService', inMemory);

describeLeasesAcrossProfiles('InMemoryLeaseService', () => {
  const directory = new InMemoryMachineDirectory();
  const clock = new FakeClock();
  const instances = new Map<LeaseHarness, { instanceId: string; machine: MachineLocks }>();
  const profile = (profileId: string, instanceId: string): LeaseHarness => {
    const machine = directory.instance({ profileId, instanceId, pid: 100 });
    const harness = inMemory({ clock, machine });
    instances.set(harness, { instanceId, machine });
    return harness;
  };
  return {
    first: profile('work', 'instance-work-1'),
    second: profile('home', 'instance-home-1'),
    kill: (harness) => directory.kill(instances.get(harness)?.instanceId ?? ''),
    machineOf: (harness) => instances.get(harness)?.machine ?? NO_MACHINE_LOCKS,
  };
});

describe('InMemoryLeaseService history', () => {
  it('keeps an ended lease for seven days, in memory and after it is forgotten', async () => {
    const h = inMemory();
    h.world.add('s1', { status: 'busy' });
    h.resources.exclusive('desktop');
    const caller = { kind: 'mcp', sessionId: 's1', folderId: 'root' } as const;
    const granted = await h.service.acquire(caller, { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    const leaseId = (granted as { lease: { leaseId: string } }).lease.leaseId;
    h.service.release(caller, leaseId);
    expect(LEASE_LOG_DAYS, 'seven days').toBe(7);
    await h.clock.advance(7 * 24 * 60 * 60_000 - 60_000);
    expect(h.service.history({ limit: 10 }).map((lease) => lease.leaseId), 'a minute before the seven days').toEqual([leaseId]);
    expect(h.service.status(caller, leaseId).state, 'the holder still reads it').toBe('ended');
    await h.clock.advance(2 * 60_000);
    expect(h.service.history({ limit: 10 }), 'gone after seven days').toEqual([]);
    expect(() => h.service.status(caller, leaseId), 'and for the holder').toThrow(expect.objectContaining({ code: 'not_found' }));
  });
});

describe('InMemoryLeaseService forgetting', () => {
  it('forgets leases that ended at the same time in the order they ended', async () => {
    const clock = new FakeClock();
    const world = new FakeCoordWorld(clock);
    const resources = new FakeResources();
    const kept: string[] = [];
    const archive = new InMemoryEndedLeases(clock);
    const keep = archive.keep.bind(archive);
    archive.keep = (lease) => (kept.push(lease.leaseId), keep(lease));
    const service = new InMemoryLeaseService({ clock, settings: () => DEFAULT_COORD_SETTINGS, resources, sessions: world, delivery: new InMemoryNoticeDelivery(world), measurer: new FakeMeasurer(clock), archive });
    resources.exclusive('desktop');
    resources.exclusive('phone');
    for (const id of ['s1', 's2']) world.add(id, { status: 'busy' });
    const ids: string[] = [];
    for (const [session, resourceId] of [['s1', 'desktop'], ['s2', 'phone']] as const) {
      const caller = { kind: 'mcp', sessionId: session, folderId: 'root' } as const;
      const granted = await service.acquire(caller, { parts: [{ resourceId, amount: 1 }], reason: 'e2e', waitSeconds: 0 });
      ids.push((granted as { lease: { leaseId: string } }).lease.leaseId);
    }
    for (const [index, session] of ['s1', 's2'].entries()) service.release({ kind: 'mcp', sessionId: session, folderId: 'root' }, ids[index] ?? '');
    expect(service.forgetEnded(new Date(clock.now().getTime() + 1), 1), 'one').toBe(1);
    expect(kept, 'the first to end goes first').toEqual([ids[0]]);
    service.dispose();
  });
});

describe('InMemoryLeaseService notice and timer cleanup', () => {
  it('keeps a failed offer available until a successful notice starts its claim window', async () => {
    const h = inMemory();
    const caller = (sessionId: string) => ({ kind: 'mcp' as const, sessionId, folderId: 'root' });
    h.world.add('holder', { status: 'busy' });
    h.world.add('waiter', { status: 'idle' });
    h.resources.exclusive('desktop');
    const input = { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'test', waitSeconds: 0 };
    const held = await h.service.acquire(caller('holder'), input);
    const queued = await h.service.acquire(caller('waiter'), input);
    if (held.status !== 'granted' || queued.status !== 'queued') throw new Error('expected holder and waiter');
    h.world.failWith = new Error('delivery unavailable');
    h.service.release(caller('holder'), held.lease.leaseId);
    await h.clock.advance(h.settings.claimSeconds * 1000 + 1000);
    expect(h.service.status({ kind: 'ui' }, queued.lease.leaseId)).toMatchObject({ state: 'offered' });
    expect(h.service.status({ kind: 'ui' }, queued.lease.leaseId).claimBy).toBeUndefined();
    h.world.failWith = undefined;
    h.notices.find(notice => notice.recordId === queued.lease.leaseId)?.onDelivered('notice');
    await h.clock.advance(h.settings.claimSeconds * 1000);
    expect(h.service.status({ kind: 'ui' }, queued.lease.leaseId)).toMatchObject({ state: 'ended', endReason: 'claim_lapsed' });
    h.service.dispose();
  });

  it('cancels the sweep at disposal without waiting for its next tick', async () => {
    const h = inMemory();
    h.world.add('holder', { status: 'busy' });
    h.resources.exclusive('desktop');
    await h.service.acquire({ kind: 'mcp', sessionId: 'holder', folderId: 'root' }, {
      parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'test', waitSeconds: 0,
    });
    expect(h.clock.pending).toBeGreaterThan(0);
    h.service.dispose();
    expect(h.clock.pending).toBe(0);
    await h.clock.advance(60_000);
    expect(h.notices).toEqual([]);
  });
});

it('refuses cancelling a request after it becomes held', async () => {
  const h = inMemory();
  h.world.add('s1', { status: 'busy' });
  h.resources.exclusive('desktop');
  const caller = { kind: 'mcp', sessionId: 's1', folderId: 'root' } as const;
  const answer = await h.service.acquire(caller, { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'Work', waitSeconds: 0 });
  const leaseId = (answer as { lease: { leaseId: string } }).lease.leaseId;
  expect(() => (h.service.revoke as (...args: unknown[]) => unknown)(leaseId, undefined, { state: 'queued', resourceIds: ['desktop'] }), 'the service checks the displayed state').toThrow('changed since');
  expect(() => h.service.revoke(leaseId, undefined, { state: 'held', resourceIds: ['phone'] }), 'the service checks the displayed resources').toThrow('changed since');
});

it('reads a held lease with an open question during a machine ledger fault', async () => {
  let fault = false;
  const machine: MachineLocks = { ...NO_MACHINE_LOCKS, elsewhere: () => {
    if (fault) throw new Error('unable to open database file');
    return { held: false, waiting: true, amount: 0, outstanding: 0 };
  } };
  const h = inMemory({ machine });
  h.world.add('s1', { status: 'busy' });
  h.resources.exclusive('desktop');
  const caller = { kind: 'mcp', sessionId: 's1', folderId: 'root' } as const;
  const result = await h.service.acquire(caller, { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'work', waitSeconds: 0, minutes: 1 });
  if (result.status === 'refused') throw new Error('expected a lease');
  await h.clock.advance(61_000);
  expect(h.service.status(caller, result.lease.leaseId).yieldAskedAt, 'the hold has an open question').toBeDefined();
  fault = true;
  expect(h.service.status(caller, result.lease.leaseId).state, 'the cached hold remains readable during a ledger fault').toBe('held');
  fault = false;
  h.service.dispose();
});
