import { afterEach, describe, expect, it } from 'vitest';
import { NO_MACHINE_LOCKS } from '../machineLocks';
import { LockdirKit } from './lockdirTestKit';
import { SwitchableMachineLocks } from './SwitchableMachineLocks';

/**
 * The machine locks of a profile whose lock directory opens later (0051 section 9.1): while closed the profile runs alone; at the
 * switch new acquires go to the ledger, and bookings made before it stay local, never touching the ledger, until released.
 */

const kit = new LockdirKit();
afterEach(() => kit.cleanUp());

const fitsAll = (): boolean => true;
const T1 = '2026-12-06T11:00:00.000Z';

describe('SwitchableMachineLocks', () => {
  it('transfers waiting markers with their original queue time', () => {
    const switchable = new SwitchableMachineLocks(NO_MACHINE_LOCKS, false);
    const cleared = switchable.markWaiting('gone', T1);
    const waiting = switchable.markWaiting('printer', T1);
    cleared.clear();
    const locks = kit.instance(kit.directory(), { profileId: 'work' });
    switchable.switchTo(locks);
    expect(locks.entries().map((entry) => [entry.resourceId, entry.waitingSince]), 'only the live marker transfers at its first time').toEqual([['printer', T1]]);
    waiting.clear();
    expect(locks.entries(), 'the original handle clears the transferred marker').toEqual([]);
    switchable.dispose();
  });

  it('forwards each call to the lock directory it holds', () => {
    const directory = kit.directory();
    const switchable = new SwitchableMachineLocks(kit.instance(directory, { profileId: 'work' }), true);
    const home = kit.instance(directory, { profileId: 'home' });
    switchable.tryLock('desktop');
    switchable.tryBook('runs', 2, fitsAll);
    switchable.markWaiting('printer', T1);
    expect(home.elsewhere('desktop').held, 'the lock is in the ledger').toBe(true);
    expect(home.elsewhere('runs').amount, 'the booking is in the ledger').toBe(2);
    expect(home.elsewhere('printer').waiting, 'the marker is in the ledger').toBe(true);
    expect(switchable.entries().length, 'the rows of the directory').toBe(3);
    expect(switchable.localLeases, 'no local lease').toBe(false);
  });

  it('keeps the bookings made while closed local after the switch: their renewal and release never reach the ledger', () => {
    const directory = kit.directory();
    let changes = 0;
    const switchable = new SwitchableMachineLocks(NO_MACHINE_LOCKS, false, () => changes++);
    const local = switchable.tryLock('desktop');
    const counted = switchable.tryBook('runs', 3, fitsAll);
    expect(switchable.localLeases, 'nothing is local before the switch: the profile runs alone').toBe(false);
    switchable.switchTo(kit.instance(directory, { profileId: 'work' }));
    expect(switchable.localLeases, 'the bookings from before the switch are local').toBe(true);
    expect(changes, 'the change was heard').toBe(1);
    expect(switchable.entries(), 'the ledger holds none of them').toEqual([]);
    expect(local?.setExpiry(T1), 'a renewal').toEqual({ ok: true });
    expect(counted?.setOutstanding(1), 'a reported use').toEqual({ ok: true });
    expect(switchable.entries(), 'after a renewal and a reported use the ledger holds none of them').toEqual([]);
    const fresh = switchable.tryLock('printer');
    expect(switchable.entries().map((entry) => [entry.resourceId, entry.kind]), 'a new acquire goes to the ledger').toEqual([['printer', 'lock']]);
    counted?.release();
    counted?.release();
    expect(switchable.localLeases, 'one local booking is left after a release made twice').toBe(true);
    local?.release();
    expect(switchable.localLeases, 'every local booking is released').toBe(false);
    expect(changes, 'the end of the local leases was heard once').toBe(2);
    expect(switchable.entries().map((entry) => entry.resourceId), 'the ledger row of the new acquire stays').toEqual(['printer']);
    fresh?.release();
    expect(switchable.entries(), 'its release reaches the ledger').toEqual([]);
  });

  it('switches with no local lease without a change', () => {
    let changes = 0;
    const switchable = new SwitchableMachineLocks(NO_MACHINE_LOCKS, false, () => changes++);
    switchable.tryLock('desktop')?.release();
    switchable.switchTo(kit.instance(kit.directory(), { profileId: 'work' }));
    expect([switchable.localLeases, changes], 'no local lease and no change').toEqual([false, 0]);
  });

  it('disposes the instance it holds, and an instance that opens after its dispose', () => {
    const directory = kit.directory();
    const switchable = new SwitchableMachineLocks(NO_MACHINE_LOCKS, false);
    switchable.dispose();
    const late = kit.instance(directory, { profileId: 'work' });
    switchable.switchTo(late);
    expect(late.tryLock('desktop'), 'the late instance is stopped').toBeUndefined();
    expect(switchable.tryLock('desktop'), 'the profile runs alone after the dispose').toBeDefined();
    const open = new SwitchableMachineLocks(kit.instance(directory, { profileId: 'home' }), true);
    open.tryLock('printer');
    open.dispose();
    open.dispose();
    expect(kit.instance(directory, { profileId: 'lab' }).tryLock('printer'), 'the lock of the disposed instance is free').toBeDefined();
  });
});
