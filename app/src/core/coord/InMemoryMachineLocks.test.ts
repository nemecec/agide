import { describe, expect, it } from 'vitest';
import { InMemoryMachineDirectory } from './InMemoryMachineLocks';
import { describeMachineLocksContract } from './machineLocksContract';
import { NO_MACHINE_LOCKS, type MachineLocks } from './machineLocks';

describeMachineLocksContract('InMemoryMachineLocks', () => {
  const directory = new InMemoryMachineDirectory();
  const instances = new Map<MachineLocks, string>();
  let next = 0;
  return {
    instance: (profileId) => {
      next += 1;
      const instanceId = `${profileId}-instance-${next}`;
      const locks = directory.instance({ profileId, instanceId, pid: 1000 + next });
      instances.set(locks, instanceId);
      return locks;
    },
    kill: (locks) => directory.kill(instances.get(locks) ?? ''),
  };
});

describe('NO_MACHINE_LOCKS', () => {
  it('stands for a profile alone on the machine: every lock is free and the check sees nothing booked elsewhere', () => {
    expect(NO_MACHINE_LOCKS.tryLock('desktop'), 'a lock').toBeDefined();
    expect(NO_MACHINE_LOCKS.tryLock('desktop'), 'again, since nothing is recorded').toBeDefined();
    expect(NO_MACHINE_LOCKS.tryBook('runs', 2, (others) => others.amount === 0 && others.outstanding === 0), 'the check decides with nothing elsewhere').toBeDefined();
    expect(NO_MACHINE_LOCKS.tryBook('runs', 2, () => false), 'a check that says no').toBeUndefined();
    expect(NO_MACHINE_LOCKS.elsewhere('desktop'), 'nothing elsewhere').toEqual({ held: false, waiting: false, amount: 0, outstanding: 0 });
    NO_MACHINE_LOCKS.markWaiting('desktop', '2026-12-06T10:00:00.000Z').clear();
    expect(NO_MACHINE_LOCKS.elsewhere('desktop').waiting, 'a marker of the profile itself is not elsewhere').toBe(false);
    expect(NO_MACHINE_LOCKS.waitsAhead('desktop', '2026-12-06T10:00:00.000Z'), 'no waiter elsewhere goes first').toBe(false);
    expect(NO_MACHINE_LOCKS.entries(), 'no rows').toEqual([]);
    expect(NO_MACHINE_LOCKS.purgeDead(), 'nothing to purge').toBe(0);
    const booking = NO_MACHINE_LOCKS.tryLock('desktop');
    expect(booking?.setOutstanding(1), 'written').toEqual({ ok: true });
    expect(booking?.setExpiry(undefined), 'written').toEqual({ ok: true });
    booking?.release();
    NO_MACHINE_LOCKS.dispose();
  });
});
