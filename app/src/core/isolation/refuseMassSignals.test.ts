import { describe, expect, it, vi } from 'vitest';
import { refuseMassSignals } from './refuseMassSignals.setup';

/** The wrapper gets a stand-in for `process.kill`: nothing here sends a real signal. */
const wrapped = () => {
  const kill = vi.fn(() => true);
  return { kill, guarded: refuseMassSignals(kill as unknown as typeof process.kill) as (pid: unknown, signal?: unknown) => boolean };
};

describe('refuseMassSignals', () => {
  it.each([-1, 0, 1, NaN, '1', undefined])('refuses a signal to %s, whatever the signal is', (pid) => {
    for (const signal of ['SIGTERM', 'SIGKILL', 15, 9, undefined]) {
      const { kill, guarded } = wrapped();
      expect(() => guarded(pid, signal), `${String(signal)} to ${String(pid)}`).toThrow(/refused/);
      expect(kill, `nothing reaches process.kill for ${String(pid)}`).not.toHaveBeenCalled();
    }
  });

  it.each([2, 4242, -4242])('lets a signal to %s through, also one that is left out', (pid) => {
    const { kill, guarded } = wrapped();
    guarded(pid, 'SIGTERM');
    guarded(pid);
    expect(kill.mock.calls, 'a plain pid or the group of one').toEqual([[pid, 'SIGTERM'], [pid, undefined]]);
  });

  it.each([0, 1, 4242])('lets the probe with signal 0 through for %s: it sends nothing', (pid) => {
    const { kill, guarded } = wrapped();
    guarded(pid, 0);
    expect(kill, 'an existence check').toHaveBeenCalledWith(pid, 0);
  });

  it('is installed in every test process', () => {
    expect((process as unknown as Record<symbol, boolean>)[Symbol.for('agide.refuseMassSignals')], 'the setup file ran').toBe(true);
  });
});
