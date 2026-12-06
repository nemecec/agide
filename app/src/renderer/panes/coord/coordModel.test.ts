import { describe, expect, it } from 'vitest';
import type { HolderView, Lease, ResourceView } from '../../../core/coord/types';
import {
  addressText,
  agentText,
  exclusiveState,
  formatAge,
  formatAmount,
  formatUntil,
  holdable,
  holderName,
  leaseChipState,
  leaseHolderName,
  resourceMeter,
  sortHistory,
  sortQueue,
  sortResources,
  type PaneResourceView,
  type QueueEntryView,
} from './coordModel';
import { definition } from './testing/fakeCoordBackend';

const NOW = Date.parse('2026-12-06T10:00:00.000Z');
const at = (secondsAgo: number): string => new Date(NOW - secondsAgo * 1000).toISOString();

const holder = (over: Partial<HolderView> = {}): HolderView => ({ state: 'held', holderKind: 'session', inScope: true, leaseId: 'lease_a', sessionId: 's1', title: 'Builder', reason: 'e2e run', amount: 1, since: at(60), ...over });

const view = (over: Partial<PaneResourceView> & Pick<PaneResourceView, 'definition'>): PaneResourceView => ({ reserved: 0, elsewhere: { held: false, reserved: 0 }, holders: [], queueLength: 0, own: [], ...over });

const disk = definition({ id: 'disk-home', title: 'Free disk', kind: 'counted', unit: 'MiB', measure: { source: 'disk', folder: '/home/u', floorMiB: 3072 } });

describe('figures and times', () => {
  it('shows MiB below a GiB, GiB with one decimal above, and counts as whole numbers', () => {
    expect(formatAmount(512, 'MiB'), 'below a GiB').toBe('512 MiB');
    expect(formatAmount(1023, 'MiB'), 'just below a GiB').toBe('1023 MiB');
    expect(formatAmount(1024, 'MiB'), 'one GiB').toBe('1.0 GiB');
    expect(formatAmount(8704, 'MiB'), 'eight and a half GiB').toBe('8.5 GiB');
    expect(formatAmount(3, 'count'), 'a count').toBe('3');
    expect(formatAmount(1, undefined), 'an exclusive part').toBe('1');
  });

  it('says how long ago a time was in the largest whole unit', () => {
    expect(formatAge(at(2), NOW), 'a moment ago').toBe('just now');
    expect(formatAge(at(5), NOW), 'five seconds').toBe('5 s ago');
    expect(formatAge(at(59), NOW), 'below a minute').toBe('59 s ago');
    expect(formatAge(at(60), NOW), 'one minute').toBe('1 min ago');
    expect(formatAge(at(3599), NOW), 'below an hour').toBe('59 min ago');
    expect(formatAge(at(3600), NOW), 'one hour').toBe('1 h ago');
    expect(formatAge(at(86_399), NOW), 'below a day').toBe('23 h ago');
    expect(formatAge(at(86_400), NOW), 'exactly one day').toBe('1 d ago');
    expect(formatAge(at(86_400 * 2), NOW), 'two days').toBe('2 d ago');
    expect(formatAge(at(-30), NOW), 'a time ahead of the clock').toBe('just now');
    expect(formatAge('not a time', NOW), 'a broken time').toBe('at an unknown time');
  });

  it('says how long until a time, rounded up to minutes, and "now" once it passed', () => {
    expect(formatUntil(at(-1), NOW), 'one second left').toBe('in 1 min');
    expect(formatUntil(at(-60), NOW), 'one minute left').toBe('in 1 min');
    expect(formatUntil(at(-61), NOW), 'a little over a minute').toBe('in 2 min');
    expect(formatUntil(at(-3600), NOW), 'one hour').toBe('in 1 h');
    expect(formatUntil(at(-3660), NOW), 'an hour and a minute').toBe('in 1 h 1 min');
    expect(formatUntil(at(0), NOW), 'the time itself').toBe('now');
    expect(formatUntil(at(10), NOW), 'a time that passed').toBe('now');
    expect(formatUntil('soon', NOW), 'a broken time').toBe('at an unknown time');
  });
});

describe('agent text', () => {
  it('escapes hidden characters and cuts long text, keeping the whole escaped text', () => {
    const text = agentText('a‮b', 10);
    expect(text.shown, 'the override shows as an escape').toBe('a\\u{202E}b');
    expect(text.cut, 'short text is not cut').toBe(false);
    const long = agentText('x'.repeat(12), 10);
    expect(long, 'long text is cut with the whole text kept').toEqual({ shown: `${'x'.repeat(10)}…`, full: 'x'.repeat(12), cut: true });
    expect(agentText(undefined, 10).shown, 'no text').toBe('');
  });

  it('names holders by their title as data, the user as You and the app by its run', () => {
    expect(holderName(holder({ title: '<b>Builder</b>\u0007' })), 'a title with markup and a control character').toBe('<b>Builder</b>\\u{0007}');
    expect(holderName({ holderKind: 'user', inScope: true }), 'the user').toBe('You');
    expect(holderName(holder({ holderKind: 'app', label: 'review-check' })), 'an app run').toBe('Review check');
    expect(holderName({ holderKind: 'app', inScope: true }), 'an app run without its label').toBe('Agide');
    expect(holderName(holder({ title: '  ' })), 'an empty title').toBe('A session');
    expect(holderName(holder({ inScope: false, title: 'Secret project' })), 'a holder out of scope never shows its title').toBe('a session outside your folder');
  });

  it('names the holder of an ended lease from the tree, and a session the tree no longer has', () => {
    const lease = (holderRef: Lease['holder']): Lease => ({ leaseId: 'l', holder: holderRef, parts: [], reason: '', state: 'ended', requestedAt: at(10) });
    const titles = (sessionId: string): string | undefined => (sessionId === 's1' ? 'Builder‮' : undefined);
    expect(leaseHolderName(lease({ kind: 'session', sessionId: 's1' }), titles), 'a session the tree has').toBe('Builder\\u{202E}');
    expect(leaseHolderName(lease({ kind: 'session', sessionId: 's9' }), titles), 'a session that is gone').toBe('A session that is gone');
    expect(leaseHolderName(lease({ kind: 'user' }), titles), 'the user').toBe('You');
    expect(leaseHolderName(lease({ kind: 'app', label: 'task-start', runId: 'r' }), titles), 'an app run').toBe('Task start');
  });

  it('says who a message went to without trusting the address text', () => {
    const titles = (sessionId: string): string | undefined => (sessionId === 's1' ? 'Reviewer' : undefined);
    expect(addressText({ session: 's1' }, titles), 'a session').toBe('Reviewer');
    expect(addressText({ session: 's2' }, titles), 'a session that is gone').toBe('A session that is gone');
    expect(addressText({ swarm: 'sw‮1', agent: 'a1' }, titles), 'a swarm agent').toBe('Swarm sw\\u{202E}1, agent a1');
    expect(addressText({ swarm: 'sw1', role: 'worker' }, titles), 'a swarm role').toBe('Swarm sw1, the workers');
    expect(addressText({ swarm: 'sw1' }, titles), 'a whole swarm').toBe('Swarm sw1');
    expect(addressText({ replyTo: 'msg_1' }, titles), 'a reply').toBe('Reply to the sender');
  });
});

describe('the meter', () => {
  it('spans a measured disk over its free space and the reported use, with the floor and the reservations in words', () => {
    const meter = resourceMeter(view({ definition: disk, figure: { value: 10_240, at: at(4) }, reserved: 2048, available: 5120, holders: [holder({ amount: 3072, reportedUse: 1024 })] }), NOW);
    expect(meter, 'a counted resource has a meter').toBeDefined();
    expect(meter?.used, 'the reported use over free space plus that use').toBeCloseTo(1024 / 11_264);
    expect(meter?.reserved, 'the outstanding reservation').toBeCloseTo(2048 / 11_264);
    expect(meter?.floor, 'the floor').toBeCloseTo(3072 / 11_264);
    expect(meter?.level, 'room left').toBe('ok');
    expect(meter?.label, 'the words say what the bar shows').toBe('5.0 GiB available of 10.0 GiB free, 2.0 GiB reserved, floor 3.0 GiB, 1.0 GiB used by holders, measured just now');
  });

  it('counts the reservations of other profiles and says full when nothing is available', () => {
    const meter = resourceMeter(view({ definition: disk, figure: { value: 4096, at: at(30) }, reserved: 512, available: 0, elsewhere: { held: false, reserved: 512 } }), NOW);
    expect(meter?.reserved, 'this profile and the others').toBeCloseTo(1024 / 4096);
    expect(meter?.level, 'nothing available').toBe('danger');
    expect(meter?.label, 'full in words').toContain('1.0 GiB reserved');
    expect(meter?.label, 'full in words').toMatch(/30 s ago, full$/);
  });

  it('calls a figure out of date after three readings or two minutes, whichever is longer, in words and in its state', () => {
    const fresh = resourceMeter(view({ definition: disk, figure: { value: 10_000, at: at(120) }, available: 5000 }), NOW);
    expect(fresh?.stale, 'two minutes is still current at the default five-second readings').toBe(false);
    const old = resourceMeter(view({ definition: disk, figure: { value: 10_000, at: at(121) }, available: 5000 }), NOW);
    expect(old?.stale, 'past two minutes').toBe(true);
    expect(old?.label, 'said in words').toContain('measured 2 min ago, may be out of date');
    expect(old?.level, 'the level stays what the figure says').toBe('ok');
    const slow = { diskPollSeconds: 60, dockerPollSeconds: 600 };
    expect(resourceMeter(view({ definition: disk, figure: { value: 10_000, at: at(170) }, available: 5000 }), NOW, slow)?.stale, 'three readings of a minute').toBe(false);
    expect(resourceMeter(view({ definition: disk, figure: { value: 10_000, at: at(181) }, available: 5000 }), NOW, slow)?.stale, 'past three readings').toBe(true);
    const docker = definition({ id: 'docker-disk', title: 'Docker disk', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 10_240 } });
    expect(resourceMeter(view({ definition: docker, figure: { value: 10, at: at(1700) }, available: 5000 }), NOW, slow)?.stale, 'Docker reads every ten minutes here').toBe(false);
    expect(resourceMeter(view({ definition: docker, figure: { value: 10, at: at(1801) }, available: 5000 }), NOW, slow)?.stale, 'past three Docker readings').toBe(true);
    const agents = definition({ id: 'app-agents', title: 'Agents', kind: 'counted', unit: 'count', measure: { source: 'app-started' } });
    expect(resourceMeter(view({ definition: agents, figure: { value: 1, at: at(86_400) }, available: 3 }), NOW)?.stale, 'a live count is never out of date').toBe(false);
  });

  it('warns below a tenth of the frame', () => {
    expect(resourceMeter(view({ definition: disk, figure: { value: 10_000, at: at(0) }, available: 999 }), NOW)?.level, 'below a tenth').toBe('warning');
    expect(resourceMeter(view({ definition: disk, figure: { value: 10_000, at: at(0) }, available: 1000 }), NOW)?.level, 'a tenth').toBe('ok');
  });

  it('says a measured resource without a figure has none, after a failed reading as before the first, and draws no bar', () => {
    const none = 'No figure: the last reading failed, or none was taken yet.';
    expect(resourceMeter(view({ definition: disk }), NOW), 'no figure').toEqual({ used: 0, reserved: 0, floor: 0, level: 'ok', bar: false, stale: false, label: none });
    const docker = definition({ id: 'docker-disk', title: 'Docker disk', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 51_200 } });
    expect(resourceMeter(view({ definition: docker }), NOW)?.label, 'no Docker figure').toBe(none);
    expect(resourceMeter(view({ definition: docker, figure: { value: 1024, at: at(0) }, available: 10 }), NOW)?.bar, 'a figure draws the bar').toBe(true);
  });

  it('spans Docker’s disk over its limit with the measured use', () => {
    const docker = definition({ id: 'docker-disk', title: 'Docker disk', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 10_240 } });
    const meter = resourceMeter(view({ definition: docker, figure: { value: 5120, at: at(70) }, reserved: 1024, available: 4096 }), NOW);
    expect(meter?.used, 'half the limit used').toBeCloseTo(0.5);
    expect(meter?.reserved, 'a tenth reserved').toBeCloseTo(0.1);
    expect(meter?.label, 'the words').toBe('5.0 GiB used of 10.0 GiB, 1.0 GiB reserved, 4.0 GiB available, measured 1 min ago');
  });

  it('spans a fixed capacity over the capacity', () => {
    const runs = definition({ id: 'e2e-runs', title: 'E2E runs', kind: 'counted', unit: 'count', capacity: 4 });
    const meter = resourceMeter(view({ definition: runs, reserved: 3, available: 1 }), NOW);
    expect(meter?.reserved, 'three of four').toBeCloseTo(0.75);
    expect(meter?.used, 'nothing measured').toBe(0);
    expect(meter?.label, 'the words').toBe('3 of 4 reserved, 1 available');
    expect(resourceMeter(view({ definition: runs, reserved: 4 }), NOW)?.label, 'without the available figure').toBe('4 of 4 reserved, 0 available');
    expect(resourceMeter(view({ definition: runs, reserved: 4, available: 0 }), NOW)?.level, 'all reserved').toBe('danger');
  });

  it('shows the app-started agents as a count with the room left', () => {
    const agents = definition({ id: 'app-agents', title: 'App-started agents', kind: 'counted', unit: 'count', measure: { source: 'app-started' } });
    const meter = resourceMeter(view({ definition: agents, figure: { value: 3, at: at(0) }, available: 1 }), NOW);
    expect(meter?.used, 'three of four').toBeCloseTo(0.75);
    expect(meter?.label, 'the words').toBe('3 running, 1 more may start, measured just now');
    expect(resourceMeter(view({ definition: agents }), NOW)?.label, 'before a figure').toBe('0 running');
    expect(meter?.bar, 'a known limit draws the bar').toBe(true);
    const unbounded = resourceMeter(view({ definition: agents, figure: { value: 1, at: at(0) } }), NOW);
    expect(unbounded?.bar, 'no bar without a known limit, since it would look full').toBe(false);
    expect(unbounded?.label, 'the words alone').toBe('1 running, measured just now');
  });

  it('gives an exclusive resource no meter and says who has it', () => {
    const desktop = definition({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    expect(resourceMeter(view({ definition: desktop }), NOW), 'no meter').toBeUndefined();
    expect(exclusiveState(view({ definition: desktop })), 'free').toBe('Free');
    expect(exclusiveState(view({ definition: desktop, holders: [holder()] })), 'held').toBe('Held');
    expect(exclusiveState(view({ definition: desktop, holders: [holder({ state: 'offered' })] })), 'offered').toBe('Offered');
    expect(exclusiveState(view({ definition: desktop, holders: [holder()], elsewhere: { held: true, reserved: 0 } })), 'another profile').toBe('held by another Agide profile');
  });
});

describe('order', () => {
  it('sorts resources by rank with the id breaking ties, and leaves the input as it is', () => {
    const views = [view({ definition: definition({ id: 'b', title: 'B', kind: 'exclusive', rank: 1 }) }), view({ definition: definition({ id: 'c', title: 'C', kind: 'exclusive', rank: 0 }) }), view({ definition: definition({ id: 'a', title: 'A', kind: 'exclusive', rank: 1 }) })];
    expect(sortResources(views).map((one) => one.definition.id), 'rank, then id').toEqual(['c', 'a', 'b']);
    expect(views.map((one) => one.definition.id), 'the input keeps its order').toEqual(['b', 'c', 'a']);
  });

  it('sorts the queue by position and the history by the latest end', () => {
    const entry = (leaseId: string, position: number): QueueEntryView => ({ leaseId, position, holderKind: 'session', reason: '', amount: 1, requestedAt: at(0) });
    expect(sortQueue([entry('b', 2), entry('a', 1), entry('c', 3)]).map((one) => one.leaseId), 'by position').toEqual(['a', 'b', 'c']);
    expect(sortQueue(undefined), 'no queue given').toEqual([]);
    const ended = (leaseId: string, endedAt: string | undefined): Lease => ({ leaseId, holder: { kind: 'user' }, parts: [], reason: '', state: 'ended', requestedAt: at(0), ...(endedAt === undefined ? {} : { endedAt }) });
    expect(sortHistory([ended('old', at(300)), ended('new', at(10)), ended('none', undefined)]).map((one) => one.leaseId), 'latest end first').toEqual(['new', 'old', 'none']);
  });
});

describe('the lease chip', () => {
  const desktop = definition({ id: 'desktop', title: 'Desktop', kind: 'exclusive', rank: 0 });
  const runs = definition({ id: 'runs', title: 'Runs <x>', kind: 'counted', unit: 'count', capacity: 2, rank: 1 });

  it('counts the leases a session holds, once per lease across resources, and names the resources', () => {
    const views = [view({ definition: desktop, holders: [holder({ leaseId: 'l1' })] }), view({ definition: runs, holders: [holder({ leaseId: 'l1' }), holder({ leaseId: 'l2', sessionId: 's2' })] })];
    expect(leaseChipState(views, 's1'), 'one lease over two resources').toEqual({ holds: 1, waits: false, label: 'Holds Desktop, Runs <x>', titles: ['Desktop', 'Runs <x>'] });
    expect(leaseChipState(views, 's2')?.holds, 'the other session').toBe(1);
    expect(leaseChipState(views, 's3'), 'a session without leases').toBeUndefined();
  });

  it('says a session waits from the queue, and both when it holds one and waits for another', () => {
    const queued: QueueEntryView = { leaseId: 'l3', position: 1, holderKind: 'session', sessionId: 's1', reason: '', amount: 1, requestedAt: at(0) };
    const waiting = [view({ definition: desktop, queue: [queued], queueLength: 1 })];
    expect(leaseChipState(waiting, 's1'), 'waits only').toEqual({ holds: 0, waits: true, label: 'Waits for Desktop', titles: ['Desktop'] });
    const both = [view({ definition: desktop, queue: [queued], queueLength: 1 }), view({ definition: runs, holders: [holder({ leaseId: 'l9' })] })];
    expect(leaseChipState(both, 's1')?.label, 'holds and waits').toBe('Holds Runs <x>; Waits for Desktop');
  });

  it('offers the user, while the user holds nothing, every exclusive resource that is not paused', () => {
    const views = [
      view({ definition: definition({ id: 'a', title: 'A', kind: 'exclusive', rank: 2 }), holders: [holder()] }),
      view({ definition: definition({ id: 'c', title: 'C', kind: 'exclusive', rank: 0, paused: true }) }),
      view({ definition: runs }),
      view({ definition: definition({ id: 'd', title: 'D', kind: 'exclusive', rank: 3 }) }),
    ];
    expect(holdable(views).map((one) => one.definition.id), 'held ones too: the user waits for them').toEqual(['a', 'd']);
  });

  it('offers a holding user only free resources, a waiting user nothing, and a user at the lease limit nothing', () => {
    const mine = (id: string, state: Lease['state'] = 'held'): Lease => ({ leaseId: `u-${id}`, holder: { kind: 'user' }, parts: [{ resourceId: id, amount: 1 }], reason: '', state, requestedAt: at(0) });
    const exclusive = (id: string, rank: number) => definition({ id, title: id.toUpperCase(), kind: 'exclusive', rank });
    const views = [
      view({ definition: exclusive('a', 0), holders: [holder()] }),
      view({ definition: exclusive('b', 1), own: [mine('b')] }),
      view({ definition: exclusive('c', 2), queueLength: 1 }),
      view({ definition: exclusive('d', 3), elsewhere: { held: true, reserved: 0 } }),
      view({ definition: exclusive('e', 4) }),
    ];
    expect(holdable(views).map((one) => one.definition.id), 'only the free one').toEqual(['e']);
    const waiting = views.map((one) => (one.definition.id === 'b' ? { ...one, own: [mine('b', 'queued')] } : one));
    expect(holdable(waiting), 'nothing while the user waits').toEqual([]);
    const full = [...['p', 'q', 'r', 's'].map((id, index) => view({ definition: exclusive(id, 10 + index), own: [mine(id)] })), view({ definition: exclusive('t', 20) })];
    expect(holdable(full), 'nothing at the lease limit').toEqual([]);
    expect(holdable(full.slice(1)).map((one) => one.definition.id), 'one below the limit').toEqual(['t']);
  });
});

describe('the resource view type', () => {
  it('accepts a view of the contract without a queue', () => {
    const plain: ResourceView = view({ definition: disk });
    expect(leaseChipState([plain], 's1'), 'no queue means no wait').toBeUndefined();
  });
});
