import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StartChecks } from '../../../core/browser/extensions/types';
import { StartCheckGate, within } from './startCheckGate';

const CHECKS: StartChecks = { changed: [], offers: [] };

function gate(results: (StartChecks | Error)[]) {
  const seen = { runs: 0, passed: 0, failed: 0, logged: 0 };
  const instance = new StartCheckGate({
    run: async () => {
      const next = results[seen.runs] ?? CHECKS;
      seen.runs += 1;
      if (next instanceof Error) throw next;
      return next;
    },
    passed: () => void (seen.passed += 1),
    failed: () => void (seen.failed += 1),
    log: () => void (seen.logged += 1),
  });
  return { instance, seen };
}

const ROWS = ['row'];

describe('the gate of the checks of the saved copies', () => {
  it('gives the entries only after a check has passed', async () => {
    const { instance, seen } = gate([CHECKS]);
    expect(instance.entries(() => ROWS), 'during the check').toEqual([]);
    await instance.ready();
    expect(instance.entries(() => ROWS), 'after a passed check').toEqual(ROWS);
    expect(seen, 'one run, passed').toMatchObject({ runs: 1, passed: 1, failed: 0 });
    await instance.retry();
    expect(seen.runs, 'no further check after a pass').toBe(1);
  });

  it('loads nothing after a failed check, posts one notice, and loads the rows once a later check passes', async () => {
    const { instance, seen } = gate([new Error('disk'), new Error('disk again'), CHECKS]);
    await expect(instance.ready(), 'a failed check settles').resolves.toBeUndefined();
    expect(instance.entries(() => ROWS), 'after the failure').toEqual([]);
    expect(seen, 'the failure is noticed and logged').toMatchObject({ failed: 1, logged: 1 });
    await instance.retry();
    expect(instance.entries(() => ROWS), 'after a second failure').toEqual([]);
    expect(seen, 'a second failure in a row is only logged').toMatchObject({ runs: 2, failed: 1, logged: 2 });
    await instance.retry();
    expect(instance.entries(() => ROWS), 'after a later check passed').toEqual(ROWS);
    expect(seen.passed, 'the passed checks are handed on').toBe(1);
  });

  it('hands nothing on for a check that settles after close, passed or failed', async () => {
    const passed = gate([CHECKS]);
    passed.instance.close();
    await passed.instance.ready();
    expect(passed.seen, 'a passed check after close').toMatchObject({ passed: 0, failed: 0 });
    expect(passed.instance.entries(() => ROWS), 'and loads nothing').toEqual([]);
    const failed = gate([new Error('disk')]);
    failed.instance.close();
    await failed.instance.ready();
    expect(failed.seen, 'a failed check after close').toMatchObject({ passed: 0, failed: 0 });
  });

  it('treats a check that throws at once like one that rejects', async () => {
    const instance = new StartCheckGate({
      run: () => {
        throw new Error('no database');
      },
      passed: () => undefined,
      failed: () => undefined,
      log: () => undefined,
    });
    await expect(instance.ready(), 'settles').resolves.toBeUndefined();
    expect(instance.entries(() => ROWS), 'nothing').toEqual([]);
  });

  it('stays open and settles when handing on the checks throws', async () => {
    let logged = 0;
    const instance = new StartCheckGate({
      run: async () => CHECKS,
      passed: () => {
        throw new Error('inbox');
      },
      failed: () => undefined,
      log: () => void (logged += 1),
    });
    await expect(instance.ready(), 'settles').resolves.toBeUndefined();
    expect(instance.entries(() => ROWS), 'the copies were checked').toEqual(ROWS);
    expect(logged, 'logged').toBe(1);
  });
});

describe('a bounded wait', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles after the time when the promise never settles', async () => {
    vi.useFakeTimers();
    let settled = false;
    void within(new Promise(() => undefined), 1000).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(settled, 'before the time').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled, 'at the time').toBe(true);
  });

  it('settles with the promise and leaves no timer behind', async () => {
    vi.useFakeTimers();
    await within(Promise.resolve(), 1000);
    expect(vi.getTimerCount(), 'the timer was cleared').toBe(0);
    await expect(within(Promise.reject(new Error('stalled')), 1000), 'a rejection settles the wait').rejects.toThrow('stalled');
    expect(vi.getTimerCount(), 'cleared after a rejection too').toBe(0);
  });
});
