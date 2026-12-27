import { describe, expect, it } from 'vitest';
import type { Caller } from '../../commands/types';
import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import { FakeClock, FakeCoordWorld, FakeMeasurer, FakeResources } from '../fakes';
import { InMemoryMachineDirectory } from '../InMemoryMachineLocks';
import { describeLeasesAcrossProfiles, describeLeaseServiceContract, type LeaseHarness } from '../leaseServiceContract';
import { NO_MACHINE_LOCKS, type MachineLocks } from '../machineLocks';
import { DEFAULT_COORD_SETTINGS } from '../settings';
import { LEASE_LOG_DAYS } from '../types';
import { FORGET_ENDED_AFTER_MS, FORGET_ENDED_PER_SWEEP, SessionLeaseService } from './SessionLeaseService';
import { SqliteLeaseLog } from './SqliteLeaseLog';
import { coordDatabase, sessionHarness, sessionLeaseService, worldSessions } from './testing';

describeLeaseServiceContract('SessionLeaseService', sessionHarness);

describeLeasesAcrossProfiles('SessionLeaseService', () => {
  const directory = new InMemoryMachineDirectory();
  const clock = new FakeClock();
  const instances = new Map<LeaseHarness, { instanceId: string; machine: MachineLocks }>();
  const profile = (profileId: string, instanceId: string): LeaseHarness => {
    const machine = directory.instance({ profileId, instanceId, pid: 100 });
    const harness = sessionHarness({ clock, machine });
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

const DAY = 24 * 60 * 60 * 1000;
const ui: Caller = { kind: 'ui' };
const mcp = (sessionId: string): Caller => ({ kind: 'mcp', sessionId, folderId: 'root' });

function setup() {
  const db = coordDatabase();
  const clock = new FakeClock();
  const world = new FakeCoordWorld(clock);
  const resources = new FakeResources();
  const measurer = new FakeMeasurer(clock);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const make = () => sessionLeaseService({ clock, settings: () => settings, world, resources, measurer, delivery: new InMemoryNoticeDelivery(world), db });
  for (const id of ['s1', 's2']) world.add(id, { status: 'busy' });
  resources.exclusive('desktop');
  return { db, clock, world, resources, make };
}

describe('SessionLeaseService history (coordinates: the lease log over the profile database)', () => {
  it('leaves a hold question untouched when the remote waiter disappears during quit', async () => {
    const h = setup();
    let closed = false;
    const machine: MachineLocks = { ...NO_MACHINE_LOCKS, elsewhere: () => ({ held: false, waiting: !closed, amount: 0, outstanding: 0 }), dispose: () => { closed = true; } };
    const delivery = new InMemoryNoticeDelivery(h.world);
    const service = sessionLeaseService({ db: h.db, clock: h.clock, world: h.world, resources: h.resources, measurer: new FakeMeasurer(h.clock), settings: () => DEFAULT_COORD_SETTINGS, delivery, machine });
    await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'work', waitSeconds: 0, minutes: 1 });
    await h.clock.advance(61_000);
    h.world.setStatus('s1', 'idle');
    delivery.flush('s1');
    const before = h.world.typed.length;
    service.dispose();
    expect(h.world.typed.slice(before), 'closing the machine during quit does not replace the question').toEqual([]);
    expect(new SqliteLeaseLog(h.db, () => h.clock.now()).list({ limit: 10 })[0]?.endReason, 'the live hold is logged as stopped').toBe('app_stopped');
    h.db.close();
  });

  it('logs overdue offers and questions as app_stopped without typing during quit', async () => {
    const h = setup();
    const service = h.make();
    h.resources.exclusive('other');
    h.world.add('s3', { status: 'busy' });
    const ask = (sessionId: string, resourceId: string, minutes?: number) => service.acquire(mcp(sessionId), { parts: [{ resourceId, amount: 1 }], reason: 'work', waitSeconds: 0, ...(minutes === undefined ? {} : { minutes }) });
    const held = await ask('s1', 'desktop');
    await ask('s2', 'desktop');
    service.release(mcp('s1'), (held as { lease: { leaseId: string } }).lease.leaseId);
    await ask('s3', 'other', 1);
    await h.clock.advance(61_000);
    h.clock.stepBack(-60 * 60_000);
    h.world.setStatus('s2', 'idle');
    h.world.setStatus('s3', 'idle');
    const before = h.world.typed.length;
    service.dispose();
    const rows = new SqliteLeaseLog(h.db, () => h.clock.now()).list({ limit: 20 });
    expect(rows.filter((row) => row.endReason === 'app_stopped'), 'both live leases enter history on quit').toHaveLength(2);
    expect(h.world.typed.slice(before), 'quit starts no session turn').toEqual([]);
    h.db.close();
  });

  it('writes each ended lease to the log, so the history of the pane outlives the app', async () => {
    const h = setup();
    const first = h.make();
    const granted = await first.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e run', waitSeconds: 0 });
    const leaseId = (granted as { lease: { leaseId: string } }).lease.leaseId;
    first.release(mcp('s1'), leaseId);
    first.dispose();

    const restarted = h.make();
    const history = restarted.history({ limit: 10 });
    expect(history.map((lease) => [lease.leaseId, lease.endReason, lease.reason]), 'the released lease, read back from the log').toEqual([[leaseId, 'released', 'e2e run']]);
    expect(history[0]?.holder, 'the holder session').toEqual({ kind: 'session', sessionId: 's1' });
    restarted.dispose();
  });

  it('writes the app holders that dispose ends, with the label of their run', async () => {
    const h = setup();
    const service = h.make();
    await service.app.acquire('review-check', 'run-1', [{ resourceId: 'desktop', amount: 1 }], new AbortController().signal);
    service.dispose();
    expect(new SqliteLeaseLog(h.db, () => h.clock.now()).list({ limit: 10 }).map((lease) => [lease.endReason, lease.holder]), 'the app holder ended at quit').toEqual([['app_stopped', { kind: 'app', label: 'review-check', runId: 'run-1' }]]);
  });

  it('writes the leases still held or queued at quit to the log, as ended with the app', async () => {
    const h = setup();
    h.resources.exclusive('phone');
    const service = h.make();
    const session = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'tests', waitSeconds: 0 });
    const user = await service.acquire(ui, { parts: [{ resourceId: 'phone', amount: 1 }], reason: 'mine', waitSeconds: 0 });
    const queued = await service.acquire(mcp('s2'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'later', waitSeconds: 0 });
    service.dispose();
    const ids = [session, user, queued].map((result) => (result as { lease: { leaseId: string } }).lease.leaseId);
    const history = h.make().history({ limit: 10 });
    expect(
      ids.map((id) => history.find((lease) => lease.leaseId === id)).map((lease) => [lease?.state, lease?.endReason, lease?.endedAt]),
      'the held session lease, the user hold and the queued request',
    ).toEqual(ids.map(() => ['ended', 'app_stopped', h.clock.now().toISOString()]));
  });

  it('writes the quit rows once when it is disposed twice', async () => {
    const h = setup();
    const service = h.make();
    const held = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'quit', waitSeconds: 0 });
    service.dispose();
    const stoppedAt = h.clock.now().toISOString();
    await h.clock.advance(60_000);
    service.dispose();
    const rows = h.make().history({ limit: 10 }).filter((lease) => lease.leaseId === (held as { lease: { leaseId: string } }).lease.leaseId);
    expect(rows.map((lease) => lease.endedAt), 'one row, at the first quit').toEqual([stoppedAt]);
  });

  it('drops leases that ended a while ago from memory, a bounded number per sweep, and keeps them in the history', async () => {
    const h = setup();
    const service = h.make();
    const ids: string[] = [];
    for (let index = 0; index < FORGET_ENDED_PER_SWEEP + 100; index += 1) {
      const granted = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: `run ${index}`, waitSeconds: 0 });
      ids.push(service.release(mcp('s1'), (granted as { lease: { leaseId: string } }).lease.leaseId).leaseId);
    }
    expect(FORGET_ENDED_AFTER_MS, 'five minutes').toBe(5 * 60_000);
    await h.clock.advance(5 * 60_000 - 1000);
    expect(service.forgetOldEnded(), 'not yet').toBe(0);
    expect(service.status(mcp('s1'), ids[0] ?? '').state, 'the holder can still ask').toBe('ended');
    await h.clock.advance(1001);
    expect([service.forgetOldEnded(), service.forgetOldEnded()], 'the bound, then the rest').toEqual([FORGET_ENDED_PER_SWEEP, 100]);
    expect(service.status(mcp('s1'), ids[0] ?? ''), 'the holder reads it from the log').toMatchObject({ state: 'ended', endReason: 'released' });
    expect(() => service.status(mcp('s2'), ids[0] ?? ''), 'another session does not').toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(new Set(service.history({ limit: 1000 }).map((lease) => lease.leaseId)), 'every one in the history, once').toEqual(new Set(ids));
    expect(service.history({ limit: 1000 }), 'no duplicate').toHaveLength(ids.length);
    service.dispose();
  });

  it('writes a lapsed offer to the log', async () => {
    const h = setup();
    const service = h.make();
    const held = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'first', waitSeconds: 0 });
    const queued = await service.acquire(mcp('s2'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'second', waitSeconds: 0 });
    service.release(mcp('s1'), (held as { lease: { leaseId: string } }).lease.leaseId);
    await h.clock.advance((DEFAULT_COORD_SETTINGS.offerMinutes + 1) * 60_000);
    service.dispose();
    const lapsed = h.make().history({ limit: 10 }).find((lease) => lease.leaseId === (queued as { lease: { leaseId: string } }).lease.leaseId);
    expect(lapsed?.endReason, 'the offer that nobody claimed').toBe('claim_lapsed');
  });

  it("keeps the user's message of a revoke after a restart", async () => {
    const h = setup();
    const service = h.make();
    const granted = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'demo', waitSeconds: 0 });
    service.revoke((granted as { lease: { leaseId: string } }).lease.leaseId, 'I need the desktop');
    expect(service.history({ limit: 10 }).map((lease) => lease.userMessage), 'the user message of this run').toEqual(['I need the desktop']);
    service.dispose();
    expect(h.make().history({ limit: 10 }).map((lease) => lease.userMessage), 'read back from the log').toEqual(['I need the desktop']);
  });

  it(`drops the log rows older than ${LEASE_LOG_DAYS} days`, async () => {
    const h = setup();
    const first = h.make();
    const granted = await first.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'old run', waitSeconds: 0 });
    first.release(mcp('s1'), (granted as { lease: { leaseId: string } }).lease.leaseId);
    first.dispose();
    await h.clock.advance(LEASE_LOG_DAYS * DAY - 60_000);
    expect(h.make().history({ limit: 10 }).length, 'a lease that ended within the retention stays').toBe(1);
    await h.clock.advance(2 * 60_000);
    expect(h.make().history({ limit: 10 }), 'past the retention it is gone').toEqual([]);
  });

  it('lists the queue of a resource for the pane and each session in the summaries of the chips', async () => {
    const h = setup();
    const service = h.make();
    await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'first', waitSeconds: 0 });
    const queued = await service.acquire(mcp('s2'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'second', waitSeconds: 0 });
    expect(service.queueOf('desktop'), 'the waiting request with its session title').toEqual([
      { leaseId: (queued as { lease: { leaseId: string } }).lease.leaseId, position: 1, holderKind: 'session', sessionId: 's2', title: 'Session s2', reason: 'second', amount: 1, requestedAt: h.clock.now().toISOString() },
    ]);
    expect(service.summaries(), 'one holds, one waits').toEqual([
      { sessionId: 's1', holds: 1, waits: false, resourceIds: ['desktop'] },
      { sessionId: 's2', holds: 0, waits: true, resourceIds: ['desktop'] },
    ]);
    expect(service.waiting().map((lease) => lease.reason), 'the queued requests').toEqual(['second']);
    expect(service.resources(ui)[0]?.queueLength, 'the view agrees').toBe(1);
    service.dispose();
  });

  it('lists the app and the user in a queue, and counts a lease over two resources once in the chips', async () => {
    const h = setup();
    h.resources.exclusive('phone');
    const service = h.make();
    await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }, { resourceId: 'phone', amount: 1 }], reason: 'both', waitSeconds: 0 });
    void service.app.acquire('review-check', 'run-1', [{ resourceId: 'desktop', amount: 1 }], new AbortController().signal).catch(() => undefined);
    await service.acquire(ui, { parts: [{ resourceId: 'phone', amount: 1 }], reason: 'mine', waitSeconds: 0 });
    expect(service.queueOf('desktop').map((entry) => [entry.holderKind, entry.label, entry.sessionId]), 'the app run, by its label').toEqual([['app', 'review-check', undefined]]);
    expect(service.queueOf('phone').map((entry) => [entry.position, entry.holderKind, entry.reason]), 'only the request for the phone').toEqual([[1, 'user', 'mine']]);
    expect(service.summaries(), 'one lease over two resources').toEqual([{ sessionId: 's1', holds: 1, waits: false, resourceIds: ['desktop', 'phone'] }]);
    service.dispose();
  });

  it('writes a lease whose log write failed when it leaves memory, so its holder still reads it', async () => {
    const h = setup();
    const log = new SqliteLeaseLog(h.db, () => h.clock.now());
    let failures = 1;
    const write = log.write.bind(log);
    log.write = (lease) => {
      if (failures-- > 0) throw new Error('disk full');
      write(lease);
    };
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const service = new SessionLeaseService({ clock: h.clock, settings: () => DEFAULT_COORD_SETTINGS, resources: h.resources, sessions: worldSessions(h.world), delivery: new InMemoryNoticeDelivery(h.world), measurer: new FakeMeasurer(h.clock), log });
      const granted = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
      const leaseId = service.release(mcp('s1'), (granted as { lease: { leaseId: string } }).lease.leaseId).leaseId;
      expect(log.find(leaseId), 'the write at the end failed').toBeUndefined();
      await h.clock.advance(FORGET_ENDED_AFTER_MS + 1000);
      expect(service.forgetOldEnded(), 'it left memory').toBe(1);
      expect(service.status(mcp('s1'), leaseId), 'written then, read back').toMatchObject({ state: 'ended', endReason: 'released' });
      expect(service.lostRecords(), 'nothing lost').toBe(0);
      service.dispose();
    } finally {
      console.warn = warn;
    }
  });

  it('removes the log rows past the retention at its sweep', async () => {
    const h = setup();
    const service = h.make();
    const granted = await service.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    service.release(mcp('s1'), (granted as { lease: { leaseId: string } }).lease.leaseId);
    await h.clock.advance((LEASE_LOG_DAYS + 1) * DAY);
    service.forgetOldEnded();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM coord_lease_log').get(), 'the row went').toEqual({ n: 0 });
    service.dispose();
  });

  it('counts a lease lost when neither write works, and still forgets it and the ones after it', async () => {
    const h = setup();
    const log = new SqliteLeaseLog(h.db, () => h.clock.now());
    log.write = () => {
      throw new Error('disk full');
    };
    log.keep = () => {
      throw new Error('disk full');
    };
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => void warnings.push(line);
    try {
      const service = new SessionLeaseService({ clock: h.clock, settings: () => DEFAULT_COORD_SETTINGS, resources: h.resources, sessions: worldSessions(h.world), delivery: new InMemoryNoticeDelivery(h.world), measurer: new FakeMeasurer(h.clock), log });
      const ids: string[] = [];
      for (const session of ['s1', 's2']) {
        const granted = await service.acquire(mcp(session), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
        ids.push(service.release(mcp(session), (granted as { lease: { leaseId: string } }).lease.leaseId).leaseId);
      }
      await h.clock.advance(FORGET_ENDED_AFTER_MS + 1000);
      expect([service.forgetOldEnded(), service.forgetOldEnded()], 'both leave memory in one sweep').toEqual([2, 0]);
      expect(service.lostRecords(), 'both lost').toBe(2);
      expect(() => service.status(mcp('s1'), ids[0] ?? ''), 'the holder gets not_found').toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(warnings.filter((line) => line.includes('left memory with no row')), 'each loss is logged').toHaveLength(2);
      service.dispose();
    } finally {
      console.warn = warn;
    }
  });

  it('keeps the lease rules going when the log cannot be written, and leaves the app and the user out of the chips', async () => {
    const h = setup();
    const failures: unknown[] = [new Error('disk I/O error'), 'database is locked'];
    const failing = { write: () => { throw failures.shift(); }, list: () => [], find: () => undefined, keep: () => undefined, prune: () => 0 } as unknown as SqliteLeaseLog;
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => void warnings.push(line);
    try {
      const service = new SessionLeaseService({ clock: h.clock, settings: () => DEFAULT_COORD_SETTINGS, resources: h.resources, sessions: worldSessions(h.world), delivery: new InMemoryNoticeDelivery(h.world), measurer: new FakeMeasurer(h.clock), log: failing });
      h.resources.exclusive('phone');
      await service.app.acquire('review-check', 'run-1', [{ resourceId: 'phone', amount: 1 }], new AbortController().signal);
      const user = await service.acquire(ui, { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'mine', waitSeconds: 0 });
      expect(service.summaries(), 'no session holds anything').toEqual([]);
      const ended = service.release(ui, (user as { lease: { leaseId: string } }).lease.leaseId);
      expect(ended.endReason, 'the release went through').toBe('released');
      expect(warnings, 'the failed write is logged').toEqual([expect.stringContaining('not written to the lease log: disk I/O error')]);
      expect(service.history({ limit: 10 }).map((lease) => lease.leaseId), 'the history of this run still has it').toEqual([ended.leaseId]);
      service.dispose();
      expect(warnings[1], 'a thrown value that is no Error').toContain('not written to the lease log: database is locked');
    } finally {
      console.warn = warn;
    }
  });
});
