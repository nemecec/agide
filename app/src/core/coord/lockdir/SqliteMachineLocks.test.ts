import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { profilePaths } from '../../profile/index';
import { NO_MACHINE_LOCKS } from '../machineLocks';
import { describeMachineLocksContract } from '../machineLocksContract';
import { createMachineLocks, machineLockDirectory } from './createMachineLocks';
import { LockdirKit, startChild } from './lockdirTestKit';
import { LEDGER_APPLICATION_ID, LEDGER_FILE, OWN_LIVENESS_CHECK_MS, SqliteMachineLocks, STALL_BUDGET_MS, TRY_WAIT_MS } from './SqliteMachineLocks';

const kit = new LockdirKit();
afterEach(() => kit.cleanUp());

const T0 = '2026-12-06T10:00:00.000Z';
const fitsAll = (): boolean => true;
const mode = (path: string): number => statSync(path).mode & 0o777;

describeMachineLocksContract('SqliteMachineLocks', () => {
  const directory = kit.directory();
  return {
    instance: (profileId) => kit.instance(directory, { profileId }),
    kill: (locks) => (locks as SqliteMachineLocks).abandon(),
  };
});

describe('SqliteMachineLocks files', () => {
  it.each(['lock', 'marker', 'insert'])('retries pending %s work without another call', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const directory = kit.directory();
    const locks = kit.instance(directory, { profileId: 'work' });
    const booking = kind === 'lock' ? locks.tryLock('desktop')! : undefined;
    let marker = kind === 'marker' ? locks.markWaiting('desktop', T0) : undefined;
    const blocker = new DatabaseSync(join(directory, LEDGER_FILE));
    try {
      blocker.exec('BEGIN IMMEDIATE');
      booking?.release();
      marker?.clear();
      if (kind === 'insert') marker = locks.markWaiting('desktop', T0);
      blocker.exec('ROLLBACK');
      await vi.advanceTimersByTimeAsync(2000);
      expect(locks.entries().map((entry) => entry.kind), 'pending work is retried while idle').toEqual(kind === 'insert' ? ['waiting'] : []);
      marker?.clear();
      locks.dispose();
      expect(vi.getTimerCount(), 'dispose clears retry timers').toBe(0);
    } finally {
      blocker.close();
      vi.useRealTimers();
    }
  });

  it('keeps its liveness connection when the directory temporarily disappears', () => {
    const directory = kit.directory();
    const locks = kit.instance(directory, { profileId: 'work' });
    const away = `${directory}-away`;
    const clock = vi.spyOn(performance, 'now');
    renameSync(directory, away);
    try {
      clock.mockReturnValue(OWN_LIVENESS_CHECK_MS * 10);
      expect(() => locks.elsewhere('runs'), 'a missing directory refuses calls without closing the old connection').toThrow(/unable to open database file/);
      clock.mockReturnValue(OWN_LIVENESS_CHECK_MS * 20);
      expect(() => locks.elsewhere('runs'), 'another failed replacement retains the original error').toThrow(/unable to open database file/);
    } finally {
      renameSync(away, directory);
      clock.mockRestore();
    }
    expect(() => locks.dispose(), 'shutdown can close the retained connection').not.toThrow();
  });

  it('creates the lock directory with mode 0700 and its files with mode 0600, and narrows an existing directory to 0700', () => {
    const directory = kit.directory();
    mkdirSync(directory, { mode: 0o755 });
    const locks = kit.instance(directory, { profileId: 'work' });
    locks.tryLock('desktop');
    locks.tryBook('runs', 1, fitsAll);
    expect(mode(directory), 'the directory').toBe(0o700);
    const files = readdirSync(directory);
    expect(files, 'the ledger, a lock file and a liveness file').toEqual(expect.arrayContaining([LEDGER_FILE, 'lock-desktop.sqlite', expect.stringMatching(/^live-.+\.sqlite$/)]));
    for (const file of files) expect(mode(join(directory, file)), `the mode of ${file}`).toBe(0o600);
  });

  it('refuses a resource id that is not one, so that no file name leaves the directory', () => {
    const locks = kit.instance(kit.directory(), { profileId: 'work' });
    expect(() => locks.tryLock('../profiles/work'), 'a path').toThrow(/resource id/);
    expect(() => locks.tryBook('Runs', 1, fitsAll), 'upper case').toThrow(/resource id/);
    expect(() => locks.markWaiting('a/b', T0), 'a slash').toThrow(/resource id/);
  });

  it('removes its liveness file when it stops in order, and keeps the lock files', () => {
    const directory = kit.directory();
    const locks = kit.instance(directory, { profileId: 'work' });
    locks.tryLock('desktop')?.release();
    locks.dispose();
    expect(readdirSync(directory).filter((file) => file.startsWith('live-')), 'no liveness file').toEqual([]);
    expect(existsSync(join(directory, 'lock-desktop.sqlite')), 'the lock file stays, so two holders never hold two files').toBe(true);
  });

  it('removes the old liveness file of an instance that died with no rows, and leaves a young one to an instance that starts', () => {
    const directory = kit.directory();
    const old = kit.instance(directory, { profileId: 'work', instanceId: 'old-instance' });
    const young = kit.instance(directory, { profileId: 'lab', instanceId: 'young-instance' });
    old.abandon();
    young.abandon();
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(join(directory, 'live-old-instance.sqlite'), hourAgo, hourAgo);
    kit.instance(directory, { profileId: 'home' });
    expect(existsSync(join(directory, 'live-old-instance.sqlite')), 'the old one goes').toBe(false);
    expect(existsSync(join(directory, 'live-young-instance.sqlite')), 'the young one stays').toBe(true);
  });

  it('keeps the old liveness file of an instance that is alive', () => {
    const directory = kit.directory();
    kit.instance(directory, { profileId: 'work', instanceId: 'living-instance' });
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(join(directory, 'live-living-instance.sqlite'), hourAgo, hourAgo);
    kit.instance(directory, { profileId: 'home' });
    expect(existsSync(join(directory, 'live-living-instance.sqlite')), 'still held').toBe(true);
  });

  it('removes the liveness file of a dead instance whose rows it purges', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'dying-instance' });
    const home = kit.instance(directory, { profileId: 'home' });
    work.tryBook('runs', 1, fitsAll);
    work.abandon();
    expect(home.purgeDead(), 'its row').toBe(1);
    expect(existsSync(join(directory, 'live-dying-instance.sqlite')), 'its liveness file').toBe(false);
  });

  it('closes its probe of an instance that stopped in order, so a later instance with rows is probed afresh', () => {
    const directory = kit.directory();
    const home = kit.instance(directory, { profileId: 'home' });
    const work = kit.instance(directory, { profileId: 'work' });
    work.tryBook('runs', 1, fitsAll);
    expect(home.elsewhere('runs').amount, 'seen while alive').toBe(1);
    work.dispose();
    expect(home.elsewhere('runs').amount, 'gone with the instance').toBe(0);
    const lab = kit.instance(directory, { profileId: 'lab' });
    lab.tryBook('runs', 2, fitsAll);
    expect(home.elsewhere('runs').amount, 'a new instance counts').toBe(2);
    lab.abandon();
    expect(home.elsewhere('runs').amount, 'and is purged when it dies').toBe(0);
  });
});

describe('SqliteMachineLocks edges', () => {
  it('refuses an instance id that is not one, and a second instance with an id that a live instance holds', () => {
    const directory = kit.directory();
    expect(() => kit.instance(directory, { profileId: 'work', instanceId: '../escape' }), 'a path').toThrow(/instance id/);
    kit.instance(directory, { profileId: 'work', instanceId: 'taken-id' });
    expect(() => kit.instance(directory, { profileId: 'home', instanceId: 'taken-id' }), 'the liveness lock is held').toThrow(/locked/);
  });

  it('refuses a lock directory that is a symbolic link', () => {
    const directory = kit.directory();
    const target = `${directory}-target`;
    mkdirSync(target);
    symlinkSync(target, directory);
    expect(() => kit.instance(directory, { profileId: 'work' }), 'a link').toThrow(/not a directory/);
  });

  it('throws when a lock file is not a database, and keeps its other locks', () => {
    const directory = kit.directory();
    const locks = kit.instance(directory, { profileId: 'work' });
    locks.tryLock('printer');
    writeFileSync(join(directory, 'lock-desktop.sqlite'), 'not a database, not a lock either');
    expect(() => locks.tryLock('desktop'), 'a damaged lock file').toThrow(/not a database/);
    expect(kit.instance(directory, { profileId: 'home' }).tryLock('printer'), 'the other lock holds').toBeUndefined();
  });

  it('rolls back a booking whose check throws and stays usable', () => {
    const directory = kit.directory();
    const locks = kit.instance(directory, { profileId: 'work' });
    expect(() => locks.tryBook('runs', 1, () => { throw new Error('the check failed'); }), 'the error of the check').toThrow('the check failed');
    expect(locks.entries(), 'no row').toEqual([]);
    expect(locks.tryBook('runs', 1, fitsAll), 'the next booking').toBeDefined();
  });

  it('throws when a write fails for a reason other than a busy ledger', () => {
    const row = kit.instance(kit.directory(), { profileId: 'work' }).tryBook('runs', 3, fitsAll);
    expect(() => row?.setOutstanding(Number.NaN), 'an amount that is not a number').toThrow();
  });

  it('purges the rows of an instance with no liveness file, and of an id that is not one, without touching a file outside', () => {
    const directory = kit.directory();
    const home = kit.instance(directory, { profileId: 'home' });
    const outside = join(directory, '..', 'outside.sqlite');
    writeFileSync(outside, '');
    const raw = new DatabaseSync(join(directory, LEDGER_FILE));
    const insert = raw.prepare(`INSERT INTO machine_entries (resource_id, kind, amount, outstanding, profile_id, instance_id, pid, expires_at, waiting_since) VALUES ('runs', 'ledger', 2, 2, 'work', ?, 1, NULL, NULL)`);
    insert.run('ghost-instance');
    insert.run('../outside');
    raw.close();
    expect(home.elsewhere('runs').amount, 'neither counts').toBe(0);
    expect(home.entries(), 'both rows are gone').toEqual([]);
    expect(existsSync(outside), 'the file outside stays').toBe(true);
  });

  it('skips a liveness entry that cannot be read when it looks for stray files', () => {
    const directory = kit.directory();
    kit.instance(directory, { profileId: 'work' }).dispose();
    symlinkSync(join(directory, 'nowhere'), join(directory, 'live-dangling.sqlite'));
    expect(() => kit.instance(directory, { profileId: 'home' }), 'opens').not.toThrow();
    expect(readdirSync(directory), 'the entry is left').toContain('live-dangling.sqlite');
  });

  it('answers nothing and writes nothing once it stops, and stops once', () => {
    const directory = kit.directory();
    const home = kit.instance(directory, { profileId: 'home' });
    const work = kit.instance(directory, { profileId: 'work' });
    const row = work.tryBook('runs', 2, fitsAll);
    const marker = work.markWaiting('desktop', T0);
    marker.clear();
    marker.clear();
    work.abandon();
    row?.release();
    expect(work.markWaiting('desktop', T0).clear(), 'no marker').toBeUndefined();
    expect(work.waitsAhead('desktop', T0), 'no waiter').toBe(false);
    expect(work.elsewhere('runs'), 'nothing elsewhere').toEqual({ held: false, waiting: false, amount: 0, outstanding: 0 });
    expect(work.entries(), 'no rows').toEqual([]);
    expect(work.purgeDead(), 'no purge').toBe(0);
    work.dispose();
    work.abandon();
    expect(home.elsewhere('runs').amount, 'a release after the stop leaves the row to the purge').toBe(0);
    expect(home.purgeDead(), 'already purged by the read').toBe(0);
  });
});

describe('SqliteMachineLocks writes', () => {
  /** Another connection holds the ledger in a write transaction, as another process does between its statements. */
  function holdLedger(directory: string): DatabaseSync {
    const other = new DatabaseSync(join(directory, LEDGER_FILE));
    other.exec('BEGIN IMMEDIATE');
    return other;
  }

  it('answers busy for the outstanding amount and the expiry while another connection holds the ledger, and writes them after', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const home = kit.instance(directory, { profileId: 'home' });
    const row = work.tryBook('runs', 4, fitsAll);
    const lock = work.tryLock('desktop');
    const other = holdLedger(directory);
    const started = Date.now();
    expect(row?.setOutstanding(1), 'the outstanding amount').toEqual({ ok: false, reason: 'busy' });
    expect(row?.setExpiry('2026-12-06T11:00:00.000Z'), 'the expiry of a ledger row').toEqual({ ok: false, reason: 'busy' });
    expect(lock?.setExpiry('2026-12-06T11:00:00.000Z'), 'the expiry of a lock row').toEqual({ ok: false, reason: 'busy' });
    expect(Date.now() - started, 'the busy answers do not wait').toBeLessThan(50);
    other.exec('ROLLBACK');
    other.close();
    expect(home.elsewhere('runs').outstanding, 'unchanged by the busy write').toBe(4);
    expect(row?.setOutstanding(1), 'written').toEqual({ ok: true });
    expect(row?.setExpiry('2026-12-06T11:00:00.000Z'), 'written').toEqual({ ok: true });
    expect(home.elsewhere('runs'), 'the written outstanding amount').toMatchObject({ amount: 4, outstanding: 1 });
    expect(work.entries().find((entry) => entry.kind === 'ledger')?.expiresAt, 'the written expiry').toBe('2026-12-06T11:00:00.000Z');
    work.tryBook('runs', 2, fitsAll);
    expect(home.purgeDead(), 'a live instance is not purged').toBe(0);
  });

  it('keeps the outstanding amount between none and the booked amount', () => {
    const directory = kit.directory();
    const row = kit.instance(directory, { profileId: 'work' }).tryBook('runs', 3, fitsAll);
    const home = kit.instance(directory, { profileId: 'home' });
    row?.setOutstanding(-2);
    expect(home.elsewhere('runs').outstanding, 'not below none').toBe(0);
    row?.setOutstanding(9);
    expect(home.elsewhere('runs').outstanding, 'not above the amount').toBe(3);
  });

  it('writes nothing for a row that is released', () => {
    const directory = kit.directory();
    const row = kit.instance(directory, { profileId: 'work' }).tryBook('runs', 3, fitsAll);
    row?.release();
    row?.release();
    expect(row?.setOutstanding(1), 'nothing to write').toEqual({ ok: true });
    expect(kit.instance(directory, { profileId: 'home' }).entries(), 'no row').toEqual([]);
  });

  it('waits through several tries for a ledger that another process holds a moment, and writes the marker in the call', async () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const row = work.tryBook('runs', 2, fitsAll);
    const lock = work.tryLock('desktop');
    const holdMs = 600;
    const proc = startChild(`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(join(directory, LEDGER_FILE))});
      db.exec('BEGIN IMMEDIATE');
      console.log('HOLDING');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
      db.exec('COMMIT');
      console.log('DONE');`);
    await proc.line('HOLDING');
    const started = performance.now();
    expect(row?.setOutstanding(0), 'a write that may answer busy does').toEqual({ ok: false, reason: 'busy' });
    const marker = work.markWaiting('printer', T0);
    const waited = performance.now() - started;
    expect(work.entries().filter((entry) => entry.kind === 'waiting'), 'the marker is written in the call').toHaveLength(1);
    marker.clear();
    row?.release();
    lock?.release();
    expect(await proc.exited, 'the child ends in order').toBe(0);
    expect(proc.lines, 'the child held the ledger and let it go').toEqual(['HOLDING', 'DONE']);
    expect(waited, 'the marker waited for the ledger, longer than one try').toBeGreaterThan(TRY_WAIT_MS * 2);
    expect(waited, 'and less than the budget').toBeLessThan(STALL_BUDGET_MS);
    expect(work.entries(), 'the marker, the booking and the lock row are gone').toEqual([]);
    expect(kit.instance(directory, { profileId: 'home' }).tryLock('desktop'), 'the lock is free').toBeDefined();
  });
});

describe('SqliteMachineLocks and a ledger held for long', () => {
  function holdLedger(directory: string): DatabaseSync {
    const other = new DatabaseSync(join(directory, LEDGER_FILE));
    other.exec('BEGIN IMMEDIATE');
    return other;
  }

  function lockFileFree(directory: string, resourceId: string): boolean {
    const probe = new DatabaseSync(join(directory, `lock-${resourceId}.sqlite`));
    try {
      probe.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE; ROLLBACK');
      return true;
    } catch {
      return false;
    } finally {
      probe.close();
    }
  }

  const timed = <T>(run: () => T): { value: T; ms: number } => {
    const started = performance.now();
    const value = run();
    return { value, ms: performance.now() - started };
  };

  it('waits one budget in all, then answers every call at once, and writes what it left at the next call after the ledger is free', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const home = kit.instance(directory, { profileId: 'home' });
    const lab = kit.instance(directory, { profileId: 'lab' });
    const row = work.tryBook('runs', 2, fitsAll);
    const lock = work.tryLock('desktop');
    const early = work.markWaiting('scanner', T0);
    lab.tryBook('runs', 3, fitsAll);
    lab.abandon();
    const other = holdLedger(directory);
    const first = timed(() => work.markWaiting('printer', T0));
    expect(first.ms, 'the first call waits up to the budget').toBeLessThan(STALL_BUDGET_MS * 2);
    expect(first.ms, 'and waits').toBeGreaterThan(TRY_WAIT_MS);
    const calls = {
      second: timed(() => work.markWaiting('plotter', T0)),
      tryLock: timed(() => work.tryLock('camera')),
      tryBook: timed(() => work.tryBook('runs', 1, fitsAll)),
      clear: timed(() => early.clear()),
      releaseRow: timed(() => row?.release()),
      releaseLock: timed(() => lock?.release()),
      purgeDead: timed(() => work.purgeDead()),
    };
    for (const [name, call] of Object.entries(calls)) expect(call.ms, `${name} does not wait again`).toBeLessThan(TRY_WAIT_MS);
    expect(calls.tryLock.value, 'no lock without its row').toBeUndefined();
    expect(lockFileFree(directory, 'camera'), 'and the file lock is let go').toBe(true);
    expect(calls.tryBook.value, 'no booking').toBeUndefined();
    expect(calls.purgeDead.value, 'nothing purged').toBe(0);
    expect(lockFileFree(directory, 'desktop'), 'a release frees the file lock at once').toBe(true);
    const seen = timed(() => home.elsewhere('runs'));
    expect(seen.ms, 'another instance waits one budget of its own').toBeLessThan(STALL_BUDGET_MS * 2);
    expect(seen.value.amount, 'the booking whose delete waits counts, the dead instance does not').toBe(2);
    expect(work.entries().filter((entry) => entry.profileId === 'lab'), 'the dead rows are still there').toHaveLength(1);
    other.exec('ROLLBACK');
    other.close();
    work.elsewhere('runs');
    const rows = work.entries().map((entry) => [entry.profileId, entry.kind, entry.resourceId]);
    expect(rows.sort(), 'the left markers are written, the released and cleared rows and the dead rows are gone').toEqual([
      ['work', 'waiting', 'plotter'],
      ['work', 'waiting', 'printer'],
    ]);
    expect(home.tryLock('desktop'), 'the lock is free').toBeDefined();
  });

  it('drops a marker that is cleared before it was written', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const other = holdLedger(directory);
    work.markWaiting('printer', T0).clear();
    other.exec('ROLLBACK');
    other.close();
    work.elsewhere('printer');
    expect(work.entries(), 'never written').toEqual([]);
  });

  it('stops within the budget while the ledger is held, and leaves its rows to the purge of another instance', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const home = kit.instance(directory, { profileId: 'home' });
    work.tryBook('runs', 2, fitsAll);
    work.tryLock('desktop');
    const other = holdLedger(directory);
    expect(timed(() => work.dispose()).ms, 'dispose does not wait').toBeLessThan(TRY_WAIT_MS);
    other.exec('ROLLBACK');
    other.close();
    expect(home.elsewhere('runs').amount, 'purged as dead').toBe(0);
    expect(home.tryLock('desktop'), 'the lock is free').toBeDefined();
  });

  it('answers a busy read cautiously', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const read = vi.spyOn(work as unknown as { sql(text: string): { get(...args: unknown[]): unknown } }, 'sql').mockImplementation(() => ({
      get: () => {
        throw Object.assign(new Error('database is locked'), { errcode: 5 });
      },
      all: () => [],
    }) as never);
    try {
      expect(work.elsewhere('runs'), 'all taken and someone waits').toMatchObject({ held: true, waiting: true, amount: Number.POSITIVE_INFINITY });
      expect(work.waitsAhead('runs', T0), 'a waiter goes first').toBe(true);
    } finally {
      read.mockRestore();
    }
  });
});

describe('SqliteMachineLocks and a ledger that fails', () => {
  function failOn(directory: string, event: 'INSERT' | 'DELETE'): () => void {
    const raw = new DatabaseSync(join(directory, LEDGER_FILE));
    raw.exec(`CREATE TRIGGER fail_${event.toLowerCase()} BEFORE ${event} ON machine_entries BEGIN SELECT RAISE(FAIL, 'injected failure'); END`);
    return () => {
      raw.exec(`DROP TRIGGER fail_${event.toLowerCase()}`);
      raw.close();
    };
  }

  it('lets the file lock go when the row of a lock cannot be written', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const home = kit.instance(directory, { profileId: 'home' });
    const restore = failOn(directory, 'INSERT');
    expect(work.tryLock('desktop'), 'no lock').toBeUndefined();
    restore();
    expect(kit.errors, 'told').toEqual([expect.stringMatching(/injected failure/)]);
    expect(home.tryLock('desktop'), 'the file lock is free').toBeDefined();
  });

  it('frees the lock of a release whose row cannot be deleted, and deletes the row at a later call', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const home = kit.instance(directory, { profileId: 'home' });
    const lock = work.tryLock('desktop');
    const marker = work.markWaiting('printer', T0);
    const restore = failOn(directory, 'DELETE');
    lock?.release();
    marker.clear();
    expect(kit.errors.length, 'told').toBeGreaterThan(0);
    const raw = new DatabaseSync(join(directory, 'lock-desktop.sqlite'));
    raw.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE; ROLLBACK');
    raw.close();
    restore();
    work.elsewhere('desktop');
    expect(work.entries(), 'the rows are deleted at the next call').toEqual([]);
    expect(home.tryLock('desktop'), 'free').toBeDefined();
  });

  it('keeps a marker whose insert fails for a later call', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const restore = failOn(directory, 'INSERT');
    work.markWaiting('printer', T0);
    work.elsewhere('printer');
    expect(work.entries(), 'not written yet').toEqual([]);
    restore();
    work.elsewhere('printer');
    expect(work.entries().map((entry) => entry.waitingSince), 'written with its queue time').toEqual([T0]);
  });
});

describe('SqliteMachineLocks liveness', () => {
  it('counts an instance whose liveness file cannot be read for a reason other than its absence as alive, and keeps the file', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'unreadable-instance' });
    work.tryBook('runs', 4, fitsAll);
    const liveFile = join(directory, 'live-unreadable-instance.sqlite');
    chmodSync(liveFile, 0);
    try {
      const home = kit.instance(directory, { profileId: 'home' });
      expect(home.elsewhere('runs').amount, 'its booking counts').toBe(4);
      expect(home.purgeDead(), 'nothing purged').toBe(0);
      expect(existsSync(liveFile), 'the file stays').toBe(true);
      expect(kit.errors, 'told').toEqual(expect.arrayContaining([expect.stringMatching(/unreadable-instance could not be checked/)]));
    } finally {
      chmodSync(liveFile, 0o600);
    }
  });

  it('holds an empty liveness file and leaves no journal, and removes the journal of a dead instance', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'empty-instance' });
    work.tryBook('runs', 1, fitsAll);
    expect(statSync(join(directory, 'live-empty-instance.sqlite')).size, 'empty').toBe(0);
    work.abandon();
    expect(existsSync(join(directory, 'live-empty-instance.sqlite-journal')), 'no journal').toBe(false);
    writeFileSync(join(directory, 'live-empty-instance.sqlite-journal'), '');
    const home = kit.instance(directory, { profileId: 'home' });
    expect(home.purgeDead(), 'the dead row').toBe(1);
    expect(readdirSync(directory).filter((file) => file.includes('empty-instance')), 'its files are gone').toEqual([]);
  });

  it('takes a new liveness file when its own is gone, at the next call after the check interval', async () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'renewed-instance' });
    work.tryBook('runs', 2, fitsAll);
    unlinkSync(join(directory, 'live-renewed-instance.sqlite'));
    await new Promise((resolve) => setTimeout(resolve, OWN_LIVENESS_CHECK_MS + 100));
    work.elsewhere('runs');
    expect(existsSync(join(directory, 'live-renewed-instance.sqlite')), 'a new file').toBe(true);
    const home = kit.instance(directory, { profileId: 'home' });
    expect(home.elsewhere('runs').amount, 'still alive to the others').toBe(2);
  });

  it('refuses a symbolic link in place of a lock file or a liveness file', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const target = join(directory, '..', 'elsewhere.sqlite');
    symlinkSync(target, join(directory, 'lock-desktop.sqlite'));
    expect(() => work.tryLock('desktop'), 'a lock file').toThrow(/symbolic link/);
    symlinkSync(target, join(directory, 'live-linked-instance.sqlite'));
    expect(() => kit.instance(directory, { profileId: 'home', instanceId: 'linked-instance' }), 'a liveness file').toThrow(/symbolic link/);
  });

  it('frees its locks when it stops in order, and refuses a lock that another holds at once', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const home = kit.instance(directory, { profileId: 'home' });
    work.tryLock('desktop');
    work.tryLock('printer');
    const refusal = performance.now();
    expect(home.tryLock('desktop'), 'held').toBeUndefined();
    expect(performance.now() - refusal, 'refused at once').toBeLessThan(TRY_WAIT_MS);
    work.dispose();
    expect(home.tryLock('desktop'), 'free after the stop').toBeDefined();
    expect(home.tryLock('printer'), 'free after the stop').toBeDefined();
  });
});

describe('createMachineLocks', () => {
  const profileRoot = (): string => join(kit.directory(), '..');

  it('runs a profile without a profile process alone on the machine', () => {
    expect(createMachineLocks({ dataDir: kit.directory() }), 'no profile, which is a test setup').toEqual({ locks: NO_MACHINE_LOCKS, outcome: 'no_profile' });
  });

  it('opens the lock directory under the app root beside the profiles, with a random instance id per call', () => {
    const root = profileRoot();
    const paths = profilePaths(root, 'work');
    const opened = createMachineLocks({ profile: { root, id: 'work' }, dataDir: paths.data });
    const first = opened.locks;
    const second = createMachineLocks({ profile: { root, id: 'home' }, dataDir: profilePaths(root, 'home').data }).locks;
    try {
      expect(opened.outcome, 'the case it met').toBe('open');
      expect(first, 'a lock directory').toBeInstanceOf(SqliteMachineLocks);
      first.tryLock('desktop');
      expect(second.tryLock('desktop'), 'shared by the profiles of the machine').toBeUndefined();
      const [row] = first.entries();
      expect(row, 'the profile id and the pid of the process').toMatchObject({ profileId: 'work', pid: process.pid });
      expect(row?.instanceId, 'a random id').toMatch(/^[0-9a-f-]{36}$/);
      second.tryBook('runs', 1, fitsAll);
      expect(second.entries().find((entry) => entry.profileId === 'home')?.instanceId === row?.instanceId, 'one id per instance').toBe(false);
      expect(existsSync(join(machineLockDirectory(root), LEDGER_FILE)), 'the ledger in <root>/coord').toBe(true);
      expect(existsSync(paths.data), 'nothing in the profile data directory').toBe(false);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('does not confuse a profile database with the ledger: the profile runs alone and the database stays as it was', () => {
    const root = profileRoot();
    const directory = machineLockDirectory(root);
    mkdirSync(directory, { recursive: true });
    const database = new DatabaseSync(join(directory, LEDGER_FILE));
    database.exec(`CREATE TABLE tree_nodes (id TEXT PRIMARY KEY); INSERT INTO tree_nodes VALUES ('root')`);
    database.close();
    const warnings: [string, string][] = [];
    const opening = createMachineLocks({ profile: { root, id: 'work' }, dataDir: profilePaths(root, 'work').data, onError: (message, kind) => warnings.push([message, kind]) });
    expect(opening, 'alone, and the open failed').toEqual({ locks: NO_MACHINE_LOCKS, outcome: 'open_failed' });
    expect(warnings, 'told why, as a fault').toEqual([[expect.stringMatching(/not a ledger of the lock directory/), 'fault']]);
    const check = new DatabaseSync(join(directory, LEDGER_FILE), { readOnly: true });
    const tables = (check.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((row) => row.name);
    const applicationId = (check.prepare('PRAGMA application_id').get() as { application_id: number }).application_id;
    check.close();
    expect(tables, 'no table added').toEqual(['tree_nodes']);
    expect(applicationId, 'not marked').toBe(0);
    expect(readdirSync(directory).filter((file) => file.startsWith('live-')), 'no liveness file left').toEqual([]);
  });

  it('marks its ledger so that it is known again, and keeps the lock directory apart from a profile named coord', () => {
    const root = profileRoot();
    createMachineLocks({ profile: { root, id: 'work' }, dataDir: profilePaths(root, 'work').data }).locks.dispose();
    const check = new DatabaseSync(join(machineLockDirectory(root), LEDGER_FILE), { readOnly: true });
    expect((check.prepare('PRAGMA application_id').get() as { application_id: number }).application_id, 'the ledger mark').toBe(LEDGER_APPLICATION_ID);
    check.close();
    const again = createMachineLocks({ profile: { root, id: 'coord' }, dataDir: profilePaths(root, 'coord').data }).locks;
    expect(again, 'opened again, by a profile whose id is coord').toBeInstanceOf(SqliteMachineLocks);
    expect(profilePaths(root, 'coord').data.startsWith(machineLockDirectory(root)), 'that profile\'s data lies elsewhere').toBe(false);
    again.dispose();
  });

  it('runs alone when the lock directory and the data directory overlap', () => {
    const root = profileRoot();
    const warnings: string[] = [];
    const onError = (message: string, kind: string): void => void warnings.push(kind);
    const overlap = { locks: NO_MACHINE_LOCKS, outcome: 'overlap' };
    expect(createMachineLocks({ profile: { root, id: 'work' }, dataDir: join(machineLockDirectory(root), 'data'), onError }), 'data inside the lock directory').toEqual(overlap);
    expect(createMachineLocks({ profile: { root, id: 'work' }, dataDir: root, onError }), 'the lock directory inside the data directory').toEqual(overlap);
    expect(warnings, 'told twice, as faults').toEqual(['fault', 'fault']);
    expect(existsSync(machineLockDirectory(root)), 'nothing created').toBe(false);
  });

  it('warns on the console by default when it runs alone', () => {
    const root = profileRoot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(createMachineLocks({ profile: { root, id: 'work' }, dataDir: root }).locks, 'alone').toBe(NO_MACHINE_LOCKS);
      expect(warn, 'one warning').toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('runs alone and says why when the open throws something that is not an error', () => {
    const root = profileRoot();
    const open = vi.spyOn(SqliteMachineLocks, 'open').mockImplementation(() => {
      throw 'a thrown text';
    });
    try {
      const warnings: string[] = [];
      expect(createMachineLocks({ profile: { root, id: 'work' }, dataDir: profilePaths(root, 'work').data, onError: (message) => warnings.push(message) }), 'alone').toEqual({ locks: NO_MACHINE_LOCKS, outcome: 'open_failed' });
      expect(warnings, 'the thrown text is in the warning').toEqual([expect.stringContaining('a thrown text')]);
    } finally {
      open.mockRestore();
    }
  });

  it('runs alone when a file stands where the lock directory goes', () => {
    const root = profileRoot();
    writeFileSync(machineLockDirectory(root), '');
    const warnings: string[] = [];
    const opening = createMachineLocks({ profile: { root, id: 'work' }, dataDir: profilePaths(root, 'work').data, onError: (message) => warnings.push(message) });
    expect(opening, 'alone, and the open failed').toEqual({ locks: NO_MACHINE_LOCKS, outcome: 'open_failed' });
    expect(warnings, 'told why').toHaveLength(1);
  });
});
