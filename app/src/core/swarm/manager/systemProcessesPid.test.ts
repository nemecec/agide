import { afterEach, describe, expect, it, vi } from 'vitest';
import { systemProcesses } from './PersistentSwarmManager';

/** The replacement of `process.kill` comes first, so that no signal is sent whatever the manager does. */
const spyOnKill = () => vi.spyOn(process, 'kill').mockImplementation(() => true);

afterEach(() => vi.restoreAllMocks());

describe('systemProcesses.terminate with a pid that does not name one process', () => {
  it.each([1, 0, -1, NaN, 1.5])('sends nothing for the pid %s, which would reach launchd, this group or every process of the user', (pid) => {
    const kill = spyOnKill();
    systemProcesses.terminate(pid);
    expect(kill, `terminate(${pid}) sent nothing`).not.toHaveBeenCalled();
  });

  it('ends the group first and then the process', () => {
    const kill = spyOnKill();
    systemProcesses.terminate(4242);
    expect(kill.mock.calls, 'the tools of the agent started processes of their own').toEqual([
      [-4242, 'SIGTERM'],
      [4242, 'SIGTERM'],
    ]);
  });
});
