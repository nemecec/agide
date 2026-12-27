import { afterEach, expect, it, vi } from 'vitest';
import { every } from './safeTimer';
afterEach(() => vi.useRealTimers());
it('reports a failure streak once, recovers and continues', async () => {
  vi.useFakeTimers(); let fail = true; const report = vi.fn();
  const work = vi.fn(() => { if (fail) throw Error('full'); });
  const timer = every(10, work, report);
  await vi.advanceTimersByTimeAsync(30);
  expect(report, 'repeated failure is reported once').toHaveBeenCalledTimes(1);
  fail = false; await vi.advanceTimersByTimeAsync(20);
  expect(report, 'recovery is reported').toHaveBeenLastCalledWith('periodic work recovered');
  expect(work, 'work continues after recovery').toHaveBeenCalledTimes(5);
  clearInterval(timer);
});
