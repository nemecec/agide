import { describe, expect, it } from 'vitest';
import { PURGE_INTERVAL_MS, startRetention } from './retention';

function harness(retentionDays: () => number = () => 90) {
  let time = Date.parse('2026-12-01T00:00:00.000Z');
  const cutoffs: string[] = [];
  const pending = new Map<number, { work: () => void; ms: number }>();
  let next = 0;
  let failWith: Error | undefined;
  const errors: unknown[] = [];
  const timers = {
    setTimeout: (work: () => void, ms: number) => {
      pending.set(++next, { work, ms });
      return next;
    },
    clearTimeout: (handle: unknown) => void pending.delete(handle as number),
  };
  const stop = startRetention({
    inbox: {
      purgeDone: (cutoff) => {
        cutoffs.push(cutoff);
        if (failWith) throw failWith;
        return 0;
      },
    },
    now: () => new Date(time),
    retentionDays,
    timers,
    onError: (error) => errors.push(error),
  });
  const fire = (): void => {
    const [id, entry] = [...pending.entries()][0] ?? [];
    if (id === undefined || entry === undefined) throw new Error('no timer is armed');
    pending.delete(id);
    time += entry.ms;
    entry.work();
  };
  return { cutoffs, pending, stop, fire, errors, fail: (error: Error | undefined) => (failWith = error) };
}

describe('startRetention', () => {
  it('purges at the start with a cutoff of the retention days before now', () => {
    const { cutoffs } = harness(() => 90);
    expect(cutoffs, 'ninety days before 2026-12-01').toEqual(['2026-09-02T00:00:00.000Z']);
  });

  it('purges again every 24 hours and reads the retention days at each run', () => {
    let days = 90;
    const { cutoffs, fire, pending } = harness(() => days);
    expect([...pending.values()].map((entry) => entry.ms), 'the next run waits 24 hours').toEqual([PURGE_INTERVAL_MS]);
    days = 7;
    fire();
    expect(cutoffs[1], 'a changed setting applies at the next run, from the later time').toBe('2026-11-25T00:00:00.000Z');
    expect(cutoffs, 'two runs so far').toHaveLength(2);
    fire();
    expect(cutoffs, 'a third run follows').toHaveLength(3);
  });

  it('reports a failing run and keeps the schedule', () => {
    const { fail, fire, errors, cutoffs, pending } = harness();
    fail(new Error('database is locked'));
    fire();
    expect(errors.map((error) => (error as Error).message), 'the error is reported').toEqual(['database is locked']);
    expect(pending.size, 'the next run is armed').toBe(1);
    fail(undefined);
    fire();
    expect(cutoffs, 'the schedule went on').toHaveLength(3);
  });

  it('stops: no timer stays and a callback that fires after the stop does nothing', () => {
    const { stop, pending, cutoffs } = harness();
    const entry = [...pending.values()][0];
    stop();
    expect(pending.size, 'the armed timer is cleared').toBe(0);
    entry?.work();
    expect(cutoffs, 'a late callback purges nothing').toHaveLength(1);
    expect(pending.size, 'and arms no new timer').toBe(0);
  });
});
