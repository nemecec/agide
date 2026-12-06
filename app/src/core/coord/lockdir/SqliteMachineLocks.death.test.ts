import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LockdirKit, startChild } from './lockdirTestKit';
import { STALL_BUDGET_MS } from './SqliteMachineLocks';

// These tests kill a real process with SIGKILL and stop one with SIGSTOP, each by the child's own pid, so they run in a host
// `pnpm test` and in CI as well. Their time bounds leave room for a loaded runner: several budgets where a call may wait, half a
// budget where it must not wait at all.

/** A bound that a slow runner meets for a call or a stall that may last about one budget. */
const SLOW_RUNNER_MS = 3 * STALL_BUDGET_MS;
/** How long the holder of the ledger stays stopped: well past `SLOW_RUNNER_MS`, so a stall that lasts as long as the stop fails. */
const STOPPED_MS = 6 * STALL_BUDGET_MS;

const kit = new LockdirKit();
afterEach(() => kit.cleanUp());

describe('SqliteMachineLocks and a process that dies', () => {
  it('frees the lock of a killed process at once for another process and purges its booking, its marker and its liveness file', async () => {
    const directory = kit.directory();
    const home = kit.instance(directory, { profileId: 'home' });
    const proc = startChild(`
      const locks = SqliteMachineLocks.open({ directory: ${JSON.stringify(directory)}, identity: { profileId: 'work', instanceId: 'child-instance', pid: process.pid } });
      if (locks.tryLock('desktop', '2026-12-06T11:00:00.000Z') === undefined) throw new Error('no lock');
      if (locks.tryBook('runs', 3, () => true) === undefined) throw new Error('no booking');
      locks.markWaiting('printer', '2026-12-06T10:00:00.000Z');
      console.log('READY');
      // The timer keeps the instance reachable: a collected connection closes and lets its lock go.
      setInterval(() => locks, 1000);`);
    try {
      await proc.line('READY');
      expect(home.tryLock('desktop'), 'refused while the child holds it').toBeUndefined();
      expect(home.elsewhere('runs'), 'the child\'s booking').toMatchObject({ amount: 3, outstanding: 3 });
      expect(home.waitsAhead('printer', '2026-12-06T10:00:01.000Z'), 'the child\'s marker goes first').toBe(true);
      expect(home.entries().filter((entry) => entry.profileId === 'work').map((entry) => entry.kind).sort(), 'the child\'s rows').toEqual(['ledger', 'lock', 'waiting']);
      expect(home.entries().find((entry) => entry.kind === 'lock')?.pid, 'the child\'s pid').toBe(proc.pid);
    } finally {
      proc.kill();
    }
    expect(await proc.exited, 'killed, not exited').toBeNull();
    const started = performance.now();
    const lock = home.tryLock('desktop');
    const took = performance.now() - started;
    expect(lock, 'the lock is free at the first call after the kill').toBeDefined();
    expect(took, 'without waiting out a budget').toBeLessThan(STALL_BUDGET_MS);
    expect(home.elsewhere('runs'), 'the booking is purged').toMatchObject({ amount: 0, outstanding: 0, held: false, waiting: false });
    expect(home.entries().filter((entry) => entry.profileId === 'work'), 'no row of the dead process').toEqual([]);
    expect(existsSync(join(directory, 'live-child-instance.sqlite')), 'its liveness file').toBe(false);
    expect(existsSync(join(directory, 'live-child-instance.sqlite-journal')), 'the journal of its liveness file').toBe(false);
    expect(readdirSync(directory).filter((file) => file.startsWith('live-') && file.endsWith('.sqlite')), 'only the living instance').toHaveLength(1);
  });

  it('frees a lock of a killed process for a process that tried while it was held', async () => {
    const directory = kit.directory();
    const holder = startChild(`
      const locks = SqliteMachineLocks.open({ directory: ${JSON.stringify(directory)}, identity: { profileId: 'work', instanceId: 'holder-instance', pid: process.pid } });
      locks.tryLock('desktop');
      console.log('READY');
      setInterval(() => locks, 1000);`);
    await holder.line('READY');
    const tryer = startChild(`
      const locks = SqliteMachineLocks.open({ directory: ${JSON.stringify(directory)}, identity: { profileId: 'home', instanceId: 'tryer-instance', pid: process.pid } });
      console.log(locks.tryLock('desktop') === undefined ? 'REFUSED' : 'GOT');
      const timer = setInterval(() => {
        if (locks.tryLock('desktop') !== undefined) {
          console.log('GOT');
          clearInterval(timer);
          locks.dispose();
          process.exit(0);
        }
      }, 20);`);
    try {
      try {
        await tryer.line('REFUSED');
      } finally {
        holder.kill();
      }
      await holder.exited;
      await tryer.line('GOT');
      expect(await tryer.exited, 'the second process ends in order').toBe(0);
      expect(tryer.lines, 'refused, then the lock').toEqual(['REFUSED', 'GOT']);
    } finally {
      tryer.kill();
    }
  });

  it('waits one budget in all for a ledger that a stopped process holds, and keeps the timers of the main thread going', async () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const row = work.tryBook('runs', 1, () => true);
    const holder = startChild(`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(join(directory, 'ledger.sqlite'))});
      db.exec('BEGIN IMMEDIATE');
      console.log('HOLDING');
      process.stdin.on('data', () => { db.exec('COMMIT'); console.log('DONE'); process.exit(0); });`);
    try {
      await holder.line('HOLDING');
      holder.signal('SIGSTOP');
      const stoppedAt = performance.now();
      let last = performance.now();
      let longestGap = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        longestGap = Math.max(longestGap, now - last);
        last = now;
      }, 10);
      const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
      const durations: number[] = [];
      const timed = (call: () => unknown): void => {
        const started = performance.now();
        call();
        durations.push(performance.now() - started);
      };
      for (const call of [() => work.markWaiting('desktop', '2026-12-06T10:00:00.000Z'), () => row?.release(), () => work.tryBook('runs', 1, () => true), () => work.elsewhere('runs'), () => work.purgeDead()]) {
        await pause();
        timed(call);
      }
      while (performance.now() - stoppedAt < STOPPED_MS) await pause();
      timed(() => work.elsewhere('runs'));
      await pause();
      clearInterval(timer);
      expect(durations[0], 'the first call waits up to about the budget').toBeLessThan(SLOW_RUNNER_MS);
      expect(Math.max(...durations.slice(1)), 'later calls do not wait again, also long after the budget').toBeLessThan(STALL_BUDGET_MS / 2);
      expect(longestGap, 'a 10 ms timer stalls at most about the budget, not for as long as the holder is stopped').toBeLessThan(SLOW_RUNNER_MS);
      holder.signal('SIGCONT');
      holder.send('GO');
      await holder.line('DONE');
      work.elsewhere('runs');
      expect(work.entries().map((entry) => entry.kind), 'the marker is written and the released row is gone').toEqual(['waiting']);
    } finally {
      holder.signal('SIGCONT');
      holder.kill();
    }
  });
});
