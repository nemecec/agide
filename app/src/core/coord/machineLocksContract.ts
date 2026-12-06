import { describe, expect, it } from 'vitest';
import { MACHINE_ENTRY_KEYS, type MachineLocks } from './machineLocks';

/** One machine's lock directory with instances that stand for profile processes. */
export interface MachineLocksHarness {
  /** A new instance: a profile process that has taken its liveness lock. */
  instance(profileId: string): MachineLocks;
  /** The process of the instance dies without stopping in order. */
  kill(locks: MachineLocks): void;
}

/**
 * Behaviour every `MachineLocks` must show (0050 section 5.13, section 14 amendment 3) for the cases that need no real
 * processes: `w-lockdir` runs the same suite over its directory, and its own tests kill real processes (M10).
 */
export function describeMachineLocksContract(name: string, create: () => MachineLocksHarness | Promise<MachineLocksHarness>): void {
  describe(`${name} (MachineLocks contract)`, () => {
    const fitsAll = (): boolean => true;
    const T0 = '2026-12-06T10:00:00.000Z';
    const T1 = '2026-12-06T10:00:01.000Z';

    it('refuses the exclusive lock of a resource that another profile holds, and gives it after the release', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      const lock = work.tryLock('desktop', '2026-12-06T10:00:00.000Z');
      expect(lock, 'the first profile takes the lock').toBeDefined();
      expect(home.tryLock('desktop'), 'the second profile is refused').toBeUndefined();
      expect(work.tryLock('desktop'), 'a second lock of the same instance is refused too').toBeUndefined();
      expect(home.elsewhere('desktop').held, 'the second profile sees it held elsewhere').toBe(true);
      expect(work.elsewhere('desktop').held, 'the holder does not see its own lock as elsewhere').toBe(false);
      expect(home.tryLock('printer'), 'another resource is free').toBeDefined();
      lock?.release();
      expect(home.tryLock('desktop'), 'free after the release').toBeDefined();
    });

    it('sums a counted ledger over the profiles and lets the check decide inside the booking', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      const booked = work.tryBook('runs', 3, fitsAll);
      expect(booked, 'booked').toBeDefined();
      let seen: unknown;
      const refused = home.tryBook('runs', 2, (others) => {
        seen = others;
        return 4 - others.amount >= 2;
      });
      expect(seen, 'the other profile\'s rows').toEqual({ amount: 3, outstanding: 3 });
      expect(refused, 'two do not fit beside three of four').toBeUndefined();
      booked?.setOutstanding(1);
      expect(home.elsewhere('runs'), 'the reported use lowers the outstanding sum only').toEqual({ held: false, waiting: false, amount: 3, outstanding: 1 });
      expect(work.elsewhere('runs'), 'an instance does not count its own rows').toEqual({ held: false, waiting: false, amount: 0, outstanding: 0 });
      expect(home.tryBook('runs', 1, (others) => 4 - others.amount >= 1), 'one fits').toBeDefined();
      booked?.release();
      expect(home.elsewhere('runs').amount, 'a released row is gone').toBe(0);
    });

    it('sums every row of other instances for one resource', async () => {
      const h = await create();
      const work = h.instance('work');
      const lab = h.instance('lab');
      const home = h.instance('home');
      work.tryBook('runs', 1, fitsAll);
      work.tryBook('runs', 2, fitsAll);
      lab.tryBook('runs', 4, fitsAll)?.setOutstanding(1);
      work.tryBook('other', 8, fitsAll);
      home.tryBook('runs', 5, fitsAll);
      let seen: unknown;
      home.tryBook('runs', 1, (others) => {
        seen = others;
        return false;
      });
      expect(seen, 'two rows of one instance and one of another, not the other resource and not its own').toEqual({ amount: 7, outstanding: 4 });
      expect(home.elsewhere('runs'), 'the same sums').toMatchObject({ amount: 7, outstanding: 4 });
    });

    it('purges the rows of a dead instance inside a booking', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      work.tryBook('runs', 4, fitsAll);
      h.kill(work);
      let seen: unknown;
      const booked = home.tryBook('runs', 4, (others) => {
        seen = others;
        return 4 - others.amount >= 4;
      });
      expect(seen, 'the check sees no row of the dead instance').toEqual({ amount: 0, outstanding: 0 });
      expect(booked, 'the whole capacity is booked').toBeDefined();
    });

    it('shows a waiting marker to the other instances until it is cleared, without names', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      const mark = work.markWaiting('desktop', T0);
      expect(home.elsewhere('desktop').waiting, 'the other profile sees the waiter').toBe(true);
      expect(home.elsewhere('printer').waiting, 'for that resource only').toBe(false);
      expect(work.elsewhere('desktop').waiting, 'an instance does not see its own marker as elsewhere').toBe(false);
      expect(home.tryLock('desktop'), 'a marker is no lock').toBeDefined();
      const marker = work.entries().find((entry) => entry.kind === 'waiting');
      expect(marker && Object.keys(marker).sort(), 'only the allowed fields').toEqual([...MACHINE_ENTRY_KEYS].sort());
      expect(marker, 'no amounts and no expiry, the queue time of its request').toMatchObject({ resourceId: 'desktop', amount: 0, outstanding: 0, expiresAt: null, waitingSince: T0, profileId: 'work' });
      mark.clear();
      expect(home.elsewhere('desktop').waiting, 'gone after clear').toBe(false);
    });

    it('puts a waiter of another instance first when its queue time is earlier, or the same with the smaller instance id', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      const mark = work.markWaiting('desktop', T1);
      expect(home.waitsAhead('desktop', '2026-12-06T10:00:02.000Z'), 'an earlier waiter elsewhere goes first').toBe(true);
      expect(home.waitsAhead('desktop', T0), 'a later waiter elsewhere does not').toBe(false);
      expect(home.waitsAhead('printer', '2026-12-06T10:00:02.000Z'), 'for that resource only').toBe(false);
      expect(work.waitsAhead('desktop', '2026-12-06T10:00:02.000Z'), 'never its own marker').toBe(false);
      const homeMark = home.markWaiting('desktop', T1);
      const workId = work.entries().find((entry) => entry.profileId === 'work')?.instanceId ?? '';
      const homeId = home.entries().find((entry) => entry.profileId === 'home')?.instanceId ?? '';
      expect(workId === homeId, 'two instances').toBe(false);
      expect([home.waitsAhead('desktop', T1), work.waitsAhead('desktop', T1)], 'a tie goes to the smaller instance id').toEqual([workId < homeId, homeId < workId]);
      mark.clear();
      homeMark.clear();
      expect(home.waitsAhead('desktop', '2026-12-06T10:00:02.000Z'), 'nobody after clear').toBe(false);
    });

    it('purges the waiting marker of a dead instance', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      work.markWaiting('desktop', T0);
      h.kill(work);
      expect(home.waitsAhead('desktop', T1), 'a dead waiter goes first for nobody').toBe(false);
      expect(home.elsewhere('desktop').waiting, 'a dead waiter does not count').toBe(false);
      expect(home.entries(), 'its row is gone').toEqual([]);
    });

    it('answers the writes of a row', async () => {
      const h = await create();
      const row = h.instance('work').tryBook('runs', 2, fitsAll);
      expect(row?.setOutstanding(1), 'written or busy').toMatchObject({ ok: expect.any(Boolean) });
      expect(row?.setExpiry('2026-12-06T11:00:00.000Z'), 'written or busy').toMatchObject({ ok: expect.any(Boolean) });
    });

    it('frees the lock of a dead instance at once and purges its ledger rows', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      work.tryLock('desktop');
      work.tryBook('runs', 4, fitsAll);
      h.kill(work);
      expect(home.tryLock('desktop'), 'the lock of a dead process is free').toBeDefined();
      expect(home.elsewhere('runs').amount, 'the ledger rows of a dead instance do not count').toBe(0);
      expect(home.purgeDead(), 'nothing left to purge').toBe(0);
      expect(home.entries().some((entry) => entry.profileId === 'work'), 'no row of the dead instance remains').toBe(false);
      expect(home.tryBook('runs', 4, (others) => 4 - others.amount >= 4), 'the whole capacity is free').toBeDefined();
    });

    it('purges on request and counts the rows it removed', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      work.tryBook('runs', 1, fitsAll);
      work.tryBook('disk', 100, fitsAll);
      h.kill(work);
      expect(home.purgeDead(), 'two ledger rows').toBe(2);
    });

    it('stores rows without titles, reasons, paths or session ids', async () => {
      const h = await create();
      const work = h.instance('work');
      const lock = work.tryLock('desktop', '2026-12-06T10:00:00.000Z');
      const row = work.tryBook('disk-home', 2048, fitsAll);
      row?.setExpiry('2026-12-06T11:00:00.000Z');
      lock?.setExpiry(undefined);
      for (const entry of work.entries()) {
        expect(Object.keys(entry).sort(), 'only the allowed fields').toEqual([...MACHINE_ENTRY_KEYS].sort());
        expect(entry.profileId, 'the profile id').toBe('work');
        expect(Number.isInteger(entry.pid), 'a pid').toBe(true);
      }
      expect(work.entries().map((entry) => [entry.resourceId, entry.kind, entry.amount, entry.expiresAt]).sort(), 'the rows').toEqual([
        ['desktop', 'lock', 1, null],
        ['disk-home', 'ledger', 2048, '2026-12-06T11:00:00.000Z'],
      ]);
    });

    it('drops every row of an instance that stops in order and refuses its later calls', async () => {
      const h = await create();
      const work = h.instance('work');
      const home = h.instance('home');
      work.tryLock('desktop');
      work.tryBook('runs', 2, fitsAll);
      work.markWaiting('printer', T0);
      work.dispose();
      expect(home.entries(), 'nothing of the stopped instance').toEqual([]);
      expect(work.tryLock('printer'), 'a stopped instance takes nothing').toBeUndefined();
      expect(work.tryBook('runs', 1, fitsAll), 'nor books').toBeUndefined();
    });
  });
}
