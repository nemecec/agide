import { afterEach, describe, expect, it, vi } from 'vitest';
import { isProcessId, signalProcess, signalProcessGroup } from './safeSignal';

/** Every test replaces `process.kill` first, so that no signal is ever sent, whatever the code under test does. */
const spyOnKill = () => vi.spyOn(process, 'kill').mockImplementation(() => true);
const failWith = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

/** 0 is the caller's group, 1 is launchd, -1 is every process of the user. */
const NOT_ONE_PROCESS: unknown[] = [-1, 0, 1, -4242, NaN, Infinity, 1.5, '4242', undefined, null];

afterEach(() => vi.restoreAllMocks());

describe('isProcessId', () => {
  it.each([2, 4242, 99_999])('names one process: %s', (pid) => {
    expect(isProcessId(pid), `${pid} is a process`).toBe(true);
  });

  it.each(NOT_ONE_PROCESS)('does not name one process: %s', (pid) => {
    expect(isProcessId(pid), `${String(pid)} is not one process`).toBe(false);
  });
});

describe('signalProcess', () => {
  it.each(NOT_ONE_PROCESS)('sends nothing to %s', (pid) => {
    const kill = spyOnKill();
    signalProcess(pid as number, 'SIGTERM');
    expect(kill, `a signal to ${String(pid)} would reach more than one process`).not.toHaveBeenCalled();
  });

  it('sends the signal to one process', () => {
    const kill = spyOnKill();
    signalProcess(4242, 'SIGTERM');
    expect(kill.mock.calls, 'the pid and the signal').toEqual([[4242, 'SIGTERM']]);
  });

  it('ignores a process that is gone and passes on any other error', () => {
    spyOnKill().mockImplementation(failWith('ESRCH'));
    expect(() => signalProcess(4242, 'SIGTERM'), 'a gone process is not an error').not.toThrow();
    spyOnKill().mockImplementation(failWith('EPERM'));
    expect(() => signalProcess(4242, 'SIGTERM'), 'a refused signal is an error').toThrow('EPERM');
  });
});

describe('signalProcessGroup', () => {
  it.each(NOT_ONE_PROCESS)('sends nothing for a leader of %s', (leader) => {
    const kill = spyOnKill();
    signalProcessGroup(leader as number, 'SIGKILL');
    expect(kill, `a group signal for ${String(leader)} would reach this group, launchd or every process of the user`).not.toHaveBeenCalled();
  });

  it('sends the signal to the group the leader leads', () => {
    const kill = spyOnKill();
    signalProcessGroup(4242, 'SIGKILL');
    expect(kill.mock.calls, 'a negative pid names the group').toEqual([[-4242, 'SIGKILL']]);
  });

  it('ignores a group that is gone and passes on any other error', () => {
    spyOnKill().mockImplementation(failWith('ESRCH'));
    expect(() => signalProcessGroup(4242, 'SIGKILL'), 'a gone group is not an error').not.toThrow();
    spyOnKill().mockImplementation(failWith('EPERM'));
    expect(() => signalProcessGroup(4242, 'SIGKILL'), 'a refused signal is an error').toThrow('EPERM');
  });
});
