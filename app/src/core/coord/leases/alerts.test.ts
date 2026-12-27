import { describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../commands/types';
import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import { SqliteInboxService } from '../../inbox/SqliteInboxService';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { FakeClock, FakeCoordWorld, FakeMeasurer, FakeResources } from '../fakes';
import { DEFAULT_COORD_SETTINGS } from '../settings';
import { COORD_ORIGINS, floorDedupeKey, waitDedupeKey, type HolderView, type ResourceView } from '../types';
import { CoordAlerts } from './alerts';
import { coordDatabase, sessionLeaseService } from './testing';

const MINUTE = 60_000;
const mcp = (sessionId: string): Caller => ({ kind: 'mcp', sessionId, folderId: 'root' });

function setup() {
  const db = coordDatabase();
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const clock = new FakeClock();
  const world = new FakeCoordWorld(clock);
  const resources = new FakeResources();
  const measurer = new FakeMeasurer(clock);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const leases = sessionLeaseService({ clock, settings: () => settings, world, resources, measurer, delivery: new InMemoryNoticeDelivery(world), db });
  for (const id of ['s1', 's2']) world.add(id, { status: 'busy', title: `Session ${id}` });
  const make = () => new CoordAlerts({ inbox, clock, settings: () => settings, resources, measurer, leases });
  const open = (origin: string) => inbox.list({ states: ['new', 'seen', 'snoozed'] }).filter((item) => item.origin === origin);
  return { db, inbox, clock, world, resources, measurer, settings, leases, make, open };
}

describe('CoordAlerts (coordinates: the inbox items of 0050 section 5.10)', () => {
  it('retries a wait alert after its post fails', async () => {
    const h = setup();
    h.resources.exclusive('desktop');
    const alerts = h.make();
    for (const id of ['s1', 's2']) await h.leases.acquire(mcp(id), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'work', waitSeconds: 0 });
    await h.clock.advance(h.settings.waitAlertMinutes * MINUTE);
    vi.spyOn(h.inbox, 'post').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => alerts.check(), 'failed wait post is reported').toThrow('disk full');
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait), 'next check retries the wait alert').toHaveLength(1);
  });

  it('retries resolving a floor alert after the database refuses it', () => {
    const h = setup();
    h.resources.disk('disk-home', 3072);
    h.measurer.set('disk-home', 100);
    const alerts = h.make();
    alerts.check();
    h.measurer.set('disk-home', 10000);
    vi.spyOn(h.inbox, 'resolveByDedupeKey').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => alerts.check(), 'resolution failure reaches the sweep').toThrow('disk full');
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'the next check resolves the alert').toEqual([]);
  });

  it('retries a floor alert after its post fails', () => {
    const h = setup();
    h.resources.disk('disk-home', 3072);
    h.measurer.set('disk-home', 100);
    const alerts = h.make();
    vi.spyOn(h.inbox, 'post').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => alerts.check(), 'the failed post is reported').toThrow('disk full');
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'the next check retries the alert').toHaveLength(1);
  });

  it('posts the wait alert once a request has waited waitAlertMinutes, naming the holder, and resolves it when the queue empties', async () => {
    const h = setup();
    h.resources.exclusive('desktop', { title: 'E2E desktop' });
    const alerts = h.make();
    const held = await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    const queued = await h.leases.acquire(mcp('s2'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e too', waitSeconds: 0 });
    h.settings.waitAlertMinutes = 15;
    await h.clock.advance(15 * MINUTE - 1000);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait), 'not yet, a second short').toEqual([]);
    await h.clock.advance(1000);
    alerts.check();
    alerts.check();
    const [item] = h.open(COORD_ORIGINS.wait);
    expect(item, 'one alert, posted once').toMatchObject({ kind: 'alert', urgency: 'normal', source: 'app', textAuthor: 'app', dedupeKey: waitDedupeKey('desktop'), occurrences: 1, message: 'E2E desktop: a session has waited 15 minutes', details: 'Held by: session Session s1' });
    const heldId = (held as { lease: { leaseId: string } }).lease.leaseId;
    expect(item?.payload, 'the holder the card can release').toEqual({ resourceId: 'desktop', holders: [{ leaseId: heldId, holder: 'session Session s1' }] });
    h.leases.release(mcp('s2'), (queued as { lease: { leaseId: string } }).lease.leaseId);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait), 'resolved when nobody waits').toEqual([]);
  });

  it('times the wait alert from the oldest waiter of the resource', async () => {
    const h = setup();
    h.world.add('s3', { status: 'busy', title: 'Session s3' });
    h.resources.exclusive('desktop', { title: 'Desktop' });
    const alerts = h.make();
    await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    await h.leases.acquire(mcp('s2'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'first in the queue', waitSeconds: 0 });
    await h.clock.advance(10 * MINUTE);
    await h.leases.acquire(mcp('s3'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'second in the queue', waitSeconds: 0 });
    await h.clock.advance(5 * MINUTE);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait).map((item) => item.message), 'fifteen minutes for the first waiter').toEqual(['Desktop: a session has waited 15 minutes']);
  });

  it('counts no request that this profile holds back, and says when the app waited', async () => {
    const h = setup();
    h.resources.exclusive('desktop', { title: 'Desktop' });
    h.resources.exclusive('phone', { title: 'Phone', paused: true });
    const alerts = h.make();
    await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    void h.leases.app.acquire('review-check', 'run-1', [{ resourceId: 'desktop', amount: 1 }], new AbortController().signal).catch(() => undefined);
    void h.leases.app.acquire('review-check', 'run-2', [{ resourceId: 'phone', amount: 1 }], new AbortController().signal).catch(() => undefined);
    await h.clock.advance(15 * MINUTE);
    alerts.check();
    expect(h.leases.waiting().length, 'both runs wait').toBe(2);
    expect(h.open(COORD_ORIGINS.wait).map((item) => item.message), 'the run behind a holder; the paused phone waits for no holder').toEqual(['Desktop: the app has waited 15 minutes']);
  });

  it('keeps one wait alert while the figure of the resource comes and goes', async () => {
    const h = setup();
    h.resources.disk('disk-home', 3072, { title: 'Free disk' });
    h.measurer.set('disk-home', 4000);
    const alerts = h.make();
    const queued = await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'disk-home', amount: 2000 }], reason: 'big run', waitSeconds: 0 });
    expect(queued.status, 'no room').toBe('queued');
    await h.clock.advance(15 * MINUTE);
    alerts.check();
    for (let round = 0; round < 3; round += 1) {
      h.measurer.clear('disk-home');
      alerts.check();
      h.measurer.set('disk-home', 4000);
      alerts.check();
    }
    const all = h.inbox.list({ states: ['new', 'seen', 'snoozed', 'done'] }).filter((item) => item.origin === COORD_ORIGINS.wait);
    expect(all.map((item) => [item.state, item.occurrences, item.message]), 'one open alert, posted once').toEqual([['new', 1, 'Free disk: a session has waited 15 minutes']]);
  });

  it('posts a wait alert for requests that wait for a reading that does not come', async () => {
    const h = setup();
    h.resources.disk('disk-home', 3072, { title: 'Free disk' });
    const alerts = h.make();
    for (const id of ['s1', 's2']) {
      const result = await h.leases.acquire(mcp(id), { parts: [{ resourceId: 'disk-home', amount: 1000 }], reason: 'run', waitSeconds: 0 });
      expect(result.status, 'no reading, so it waits').toBe('queued');
    }
    h.settings.waitAlertMinutes = 15;
    await h.clock.advance(15 * MINUTE - 1000);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait), 'not yet').toEqual([]);
    await h.clock.advance(1000);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait).map((item) => item.message), 'the missing reading and the waiters').toEqual(['Free disk has no reading; 2 requests wait']);
  });

  it('says a single request waits for a reading', async () => {
    const h = setup();
    h.resources.disk('disk-home', 3072, { title: 'Free disk' });
    const alerts = h.make();
    await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'disk-home', amount: 1000 }], reason: 'run', waitSeconds: 0 });
    await h.clock.advance(15 * MINUTE);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait).map((item) => item.message), 'one request').toEqual(['Free disk has no reading; a request waits']);
  });

  it('judges the floor of a disk resource moved to another folder by the figure there', () => {
    const h = setup();
    const disk = h.resources.disk('disk-home', 3072, { title: 'Free disk' });
    const alerts = h.make();
    h.measurer.set('disk-home', 100);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'below the floor on the first folder').toHaveLength(1);
    h.resources.put({ ...disk, measure: { source: 'disk', folder: '/elsewhere', floorMiB: 3072 } });
    h.measurer.set('disk-home', 3072 + 100);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'above the floor there, inside the margin: resolved').toEqual([]);
    h.measurer.set('disk-home', 200);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor).map((item) => item.message), 'a fall there posts again').toEqual(['Free disk is below its floor of 3072 MiB']);
  });

  it('resolves a floor alert when its resource goes or stops measuring a disk', () => {
    const h = setup();
    h.resources.disk('disk-home', 3072, { title: 'Free disk' });
    const scratch = h.resources.disk('scratch', 3072, { title: 'Scratch' });
    const alerts = h.make();
    h.measurer.set('disk-home', 100);
    h.measurer.set('scratch', 100);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'two alerts').toHaveLength(2);
    h.resources.remove('disk-home');
    h.resources.put({ ...scratch, measure: { source: 'none' } });
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'both resolved').toEqual([]);
  });

  it('resolves at the start a floor alert of an earlier run whose resource is gone', () => {
    const h = setup();
    h.inbox.post({ folderId: null, kind: 'alert', source: 'app', origin: COORD_ORIGINS.floor, dedupeKey: floorDedupeKey('scratch'), message: 'old', textAuthor: 'app', payload: { resourceId: 'scratch', floorMiB: 3072, figureMiB: 100 } });
    h.make();
    expect(h.open(COORD_ORIGINS.floor), 'resolved').toEqual([]);
  });

  it('resolves the wait alerts an earlier run left open, since no request outlives the app', () => {
    const h = setup();
    h.inbox.post({ folderId: null, kind: 'alert', source: 'app', origin: COORD_ORIGINS.wait, dedupeKey: waitDedupeKey('desktop'), message: 'old', textAuthor: 'app' });
    h.make();
    expect(h.open(COORD_ORIGINS.wait), 'resolved at the start').toEqual([]);
  });

  it('posts the floor alert when a disk falls below its floor and resolves it only above the floor plus 512 MiB', () => {
    const h = setup();
    h.resources.disk('disk-home', 3072, { title: 'Free disk' });
    const alerts = h.make();
    h.measurer.set('disk-home', 3072);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'at the floor is not below it').toEqual([]);
    h.measurer.set('disk-home', 3071);
    alerts.check();
    alerts.check();
    const open = h.open(COORD_ORIGINS.floor);
    expect(open, 'one alert').toHaveLength(1);
    expect(open[0], 'high, app text').toMatchObject({ urgency: 'high', dedupeKey: floorDedupeKey('disk-home'), message: 'Free disk is below its floor of 3072 MiB', occurrences: 1 });
    h.measurer.set('disk-home', 3072 + 511);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'still open inside the margin').toHaveLength(1);
    h.measurer.set('disk-home', 3072 + 512);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'resolved above the margin').toEqual([]);
    h.measurer.set('disk-home', 100);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'a new fall posts again').toHaveLength(1);
  });

  it('lists the holders of the disk with their reported use in the details of the floor alert', async () => {
    const h = setup();
    h.resources.disk('disk-home', 3072);
    h.measurer.set('disk-home', 20_000);
    const granted = await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'disk-home', amount: 8192 }], reason: 'run', waitSeconds: 0 });
    h.leases.renew(mcp('s1'), (granted as { lease: { leaseId: string } }).lease.leaseId, { reportedUse: 1000 });
    const alerts = h.make();
    h.measurer.set('disk-home', 2000);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor)[0]?.details, 'the figure and the holder').toBe(`Free: 2000 MiB at ${h.clock.now().toISOString()}.\nsession Session s1: reserved 8192 MiB, reported use 1000`);
  });

  it('resolves a floor alert of an earlier run at the first reading with room', () => {
    const h = setup();
    h.resources.disk('disk-home', 3072);
    h.inbox.post({ folderId: null, kind: 'alert', source: 'app', origin: COORD_ORIGINS.floor, dedupeKey: floorDedupeKey('disk-home'), message: 'old', textAuthor: 'app', payload: { resourceId: 'disk-home', floorMiB: 3072, figureMiB: 100 } });
    const alerts = h.make();
    expect(h.open(COORD_ORIGINS.floor), 'open until a reading').toHaveLength(1);
    h.measurer.set('disk-home', 10_000);
    alerts.check();
    expect(h.open(COORD_ORIGINS.floor), 'resolved').toEqual([]);
  });

  it('names the user and the app runs among the holders, and skips a disk that has no figure', async () => {
    const h = setup();
    h.resources.counted('runs', 3, { title: 'Container runs' });
    h.resources.disk('disk-home', 3072);
    const alerts = h.make();
    await h.leases.acquire({ kind: 'ui' }, { parts: [{ resourceId: 'runs', amount: 1 }], reason: 'mine', waitSeconds: 0 });
    await h.leases.app.acquire('review-check', 'run-1', [{ resourceId: 'runs', amount: 2 }], new AbortController().signal);
    await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'runs', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    await h.clock.advance(15 * MINUTE);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait)[0]?.details, 'the user and the run').toBe('Held by: you; the app (review-check)');
    expect(h.open(COORD_ORIGINS.floor), 'no figure, no floor alert').toEqual([]);
  });

  it('names a holder whose fields are hidden by what it has, and a resource without a view by nobody', async () => {
    const h = setup();
    h.resources.exclusive('desktop');
    h.resources.exclusive('phone');
    const since = h.clock.now().toISOString();
    const holders: HolderView[] = [
      { state: 'held', holderKind: 'session', inScope: false, amount: 1, since },
      { state: 'held', holderKind: 'session', inScope: true, leaseId: 'lease-2', sessionId: 's9', title: '', amount: 1, since },
      { state: 'held', holderKind: 'app', inScope: true, leaseId: 'lease-3', amount: 1, since },
    ];
    const alerts = new CoordAlerts({
      inbox: h.inbox,
      clock: h.clock,
      settings: () => h.settings,
      resources: h.resources,
      measurer: h.measurer,
      leases: { waiting: () => h.leases.waiting(), resources: () => [{ definition: h.resources.list()[0], holders } as unknown as ResourceView] },
    });
    for (const id of ['s3', 's4']) h.world.add(id, { status: 'busy', title: `Session ${id}` });
    for (const [resourceId, holder, waiter] of [['desktop', 's1', 's2'], ['phone', 's3', 's4']] as const) {
      await h.leases.acquire(mcp(holder), { parts: [{ resourceId, amount: 1 }], reason: 'first', waitSeconds: 0 });
      await h.leases.acquire(mcp(waiter), { parts: [{ resourceId, amount: 1 }], reason: 'second', waitSeconds: 0 });
    }
    await h.clock.advance(15 * MINUTE);
    alerts.check();
    const [desktop, phone] = ['desktop', 'phone'].map((resourceId) => h.open(COORD_ORIGINS.wait).find((item) => (item.payload as { resourceId?: string }).resourceId === resourceId));
    expect(desktop?.details, 'a session out of scope, a session by its id, a run without a label').toBe('Held by: session unknown; session s9; the app (run)');
    expect((desktop?.payload as { holders: unknown[] }).holders, 'only holders with a lease id can be released from the card').toEqual([
      { leaseId: 'lease-2', holder: 'session s9' },
      { leaseId: 'lease-3', holder: 'the app (run)' },
    ]);
    expect([phone?.details, (phone?.payload as { holders: unknown[] }).holders], 'no view, no holders').toEqual([undefined, []]);
  });

  it('posts no wait alert for a request whose resource is gone', async () => {
    const h = setup();
    h.resources.exclusive('desktop');
    const alerts = h.make();
    await h.leases.acquire(mcp('s1'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    await h.leases.acquire(mcp('s2'), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'e2e', waitSeconds: 0 });
    h.resources.remove('desktop');
    await h.clock.advance(15 * MINUTE);
    alerts.check();
    expect(h.open(COORD_ORIGINS.wait), 'nothing to name').toEqual([]);
  });
});
