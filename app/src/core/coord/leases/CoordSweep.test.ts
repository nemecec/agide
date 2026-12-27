import { describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../fakes';
import { DEFAULT_COORD_SETTINGS } from '../settings';
import { CoordSweep } from './CoordSweep';

function setup() {
  const clock = new FakeClock();
  const calls: string[] = [];
  const settings = { ...DEFAULT_COORD_SETTINGS, diskPollSeconds: 5, dockerPollSeconds: 60 };
  const sweep = new CoordSweep({
    clock,
    settings: () => settings,
    measurer: { pollDisks: async () => void calls.push('disk'), pollDocker: async () => void calls.push('docker'), pollAppStarted: () => void calls.push('agents') },
    alerts: { check: () => void calls.push('alerts') },
    leases: { forgetOldEnded: () => void calls.push('forget') },
  });
  return { clock, calls, sweep };
}

const count = (calls: string[], name: string): number => calls.filter((call) => call === name).length;

describe('CoordSweep (coordinates: the timer of the coord module)', () => {
  it('continues independent steps and later ticks after a failed alert', async () => {
    const clock = new FakeClock();
    let checks = 0;
    let forgotten = 0;
    const sweep = new CoordSweep({ clock, settings: () => DEFAULT_COORD_SETTINGS,
      measurer: { pollDisks: async () => undefined, pollDocker: async () => undefined, pollAppStarted: () => undefined },
      alerts: { check: () => { if (++checks === 1) throw new Error('disk full'); } },
      leases: { forgetOldEnded: () => { forgotten++; } },
    });
    sweep.start();
    await clock.advance(3000);
    expect([checks, forgotten, clock.pending], 'a failed alert stops neither cleanup nor the timer').toEqual([3, 3, 1]);
    sweep.stop();
  });

  it('reads the disks every diskPollSeconds, Docker every dockerPollSeconds, and the count and the alerts every second', async () => {
    const h = setup();
    h.sweep.start();
    await h.clock.advance(61_000);
    expect(count(h.calls, 'disk'), 'a disk read every five seconds').toBe(12);
    expect(count(h.calls, 'docker'), 'docker at the first tick and a minute later').toBe(2);
    expect(count(h.calls, 'agents'), 'every second').toBe(61);
    expect(count(h.calls, 'alerts'), 'every second').toBe(61);
    expect(count(h.calls, 'forget'), 'old ended leases leave memory every second').toBe(61);
  });

  it('runs nothing before start and stops at stop, with no timer left', async () => {
    const h = setup();
    await h.clock.advance(5000);
    expect(h.calls, 'nothing before start').toEqual([]);
    h.sweep.start();
    h.sweep.start();
    expect(h.clock.pending, 'one timer').toBe(1);
    await h.clock.advance(1000);
    h.sweep.stop();
    expect([h.sweep.running, h.clock.pending], 'stopped, no timer').toEqual([false, 0]);
    const before = h.calls.length;
    await h.clock.advance(10_000);
    expect(h.calls.length, 'nothing after stop').toBe(before);
  });

  it('keeps reading the disks and Docker after the wall clock is set back an hour', async () => {
    const timers = new FakeClock();
    let offset = 0;
    // The timers run on their own clock; only the wall time that `now` reads steps back.
    const clock = { now: () => new Date(timers.now().getTime() - offset), setTimer: (ms: number, run: () => void) => timers.setTimer(ms, run) };
    const calls: string[] = [];
    const settings = { ...DEFAULT_COORD_SETTINGS, diskPollSeconds: 5, dockerPollSeconds: 60 };
    const sweep = new CoordSweep({
      clock,
      settings: () => settings,
      measurer: { pollDisks: async () => void calls.push('disk'), pollDocker: async () => void calls.push('docker'), pollAppStarted: () => undefined },
      alerts: { check: () => undefined },
      leases: { forgetOldEnded: () => undefined },
    });
    sweep.start();
    await timers.advance(10_000);
    offset = 60 * 60_000;
    calls.length = 0;
    await timers.advance(61_000);
    expect([count(calls, 'disk'), count(calls, 'docker')], 'a disk read every five seconds, Docker at the step and a minute later').toEqual([13, 2]);
    sweep.stop();
  });

  it('counts a deadline more than one interval away as due, and one exactly an interval away as not', async () => {
    const tickAfterStep = async (stepMs: number): Promise<boolean> => {
      const timers = new FakeClock();
      let offset = 0;
      const clock = { now: () => new Date(timers.now().getTime() - offset), setTimer: (ms: number, run: () => void) => timers.setTimer(ms, run) };
      let disks = 0;
      const sweep = new CoordSweep({
        clock,
        settings: () => ({ ...DEFAULT_COORD_SETTINGS, diskPollSeconds: 5, dockerPollSeconds: 60 }),
        measurer: { pollDisks: async () => void (disks += 1), pollDocker: async () => undefined, pollAppStarted: () => undefined },
        alerts: { check: () => undefined },
        leases: { forgetOldEnded: () => undefined },
      });
      sweep.start();
      while (disks === 0) await timers.advance(1000);
      const before = disks;
      // The next tick comes a second later; set back by `stepMs`, the deadline is 4000 + stepMs ms away.
      offset = stepMs;
      await timers.advance(1000);
      sweep.stop();
      return disks > before;
    };
    expect(await tickAfterStep(1000), 'exactly one interval away: not due').toBe(false);
    expect(await tickAfterStep(1001), 'one interval and a millisecond: due').toBe(true);
  });

  it('schedules no further tick when a check stops the sweep during its tick', async () => {
    const clock = new FakeClock();
    let checks = 0;
    const sweep: CoordSweep = new CoordSweep({
      clock,
      settings: () => DEFAULT_COORD_SETTINGS,
      measurer: { pollDisks: async () => undefined, pollDocker: async () => undefined, pollAppStarted: () => undefined },
      alerts: { check: () => ((checks += 1), sweep.stop()) },
      leases: { forgetOldEnded: () => undefined },
    });
    sweep.start();
    await clock.advance(5000);
    expect([checks, sweep.running, clock.pending], 'one check, stopped, no timer').toEqual([1, false, 0]);
  });
});

it.each(['pollDisks', 'pollDocker'] as const)('reports rejected %s polls and continues polling', async method => {
  const clock = new FakeClock();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const poll = vi.fn(async () => { throw new Error('poll unavailable'); });
  const sweep = new CoordSweep({ clock, settings: () => ({ ...DEFAULT_COORD_SETTINGS, diskPollSeconds: 1, dockerPollSeconds: 1 }),
    measurer: { pollDisks: async () => undefined, pollDocker: async () => undefined, pollAppStarted() {}, [method]: poll },
    alerts: { check() {} }, leases: { forgetOldEnded() {} },
  });
  try {
    sweep.start();
    await clock.advance(3000);
    expect(poll, 'later ticks retry a rejected poll').toHaveBeenCalledTimes(3);
    expect(warn, 'repeated poll failures are reported once').toHaveBeenCalledExactlyOnceWith('coord: poll unavailable');
  } finally { sweep.stop(); warn.mockRestore(); }
});
