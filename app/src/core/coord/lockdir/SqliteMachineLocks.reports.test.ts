import { chmodSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LockdirKit } from './lockdirTestKit';
import { randomUUID } from 'node:crypto';
import { LEDGER_FILE, OWN_LIVENESS_CHECK_MS, SqliteMachineLocks } from './SqliteMachineLocks';

/**
 * The kinds of the reports of a lock directory and its recovery (0051 section 9.1): a fault sets the state `degraded` in the
 * coordination module, a routine report does not, and `onRecover` follows once every fault has ended. A fault of a write ends
 * at the first later ledger write that commits; a fault of the liveness check of an instance ends when a later check of it
 * succeeds or it has no rows left, and it is reported once while it stays open. Busy errors are not reported.
 */

const kit = new LockdirKit();
afterEach(() => kit.cleanUp());

const T0 = '2026-12-06T10:00:00.000Z';
const fitsAll = (): boolean => true;

/** Makes every insert or delete of the ledger fail until the returned function is called. */
function failOn(directory: string, event: 'INSERT' | 'DELETE'): () => void {
  const raw = new DatabaseSync(join(directory, LEDGER_FILE));
  raw.exec(`CREATE TRIGGER fail_${event.toLowerCase()} BEFORE ${event} ON machine_entries BEGIN SELECT RAISE(FAIL, 'injected failure'); END`);
  return () => {
    raw.exec(`DROP TRIGGER fail_${event.toLowerCase()}`);
    raw.close();
  };
}

/** The reports so far, as [message pattern, kind] pairs. */
const reports = (): [string, string][] => kit.errors.map((message, index) => [message, kit.kinds[index] ?? '']);

describe('SqliteMachineLocks reports a fault', () => {
  it('when a lock is let go because its row could not be written', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const restore = failOn(directory, 'INSERT');
    work.tryLock('desktop');
    restore();
    expect(reports(), 'one fault for the lock let go').toEqual([[expect.stringMatching(/lock of desktop was let go/), 'fault']]);
  });

  it('reports a pending release once until its write recovers', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const booking = work.tryBook('runs', 1, fitsAll);
    const restore = failOn(directory, 'DELETE');
    booking?.release();
    for (let retry = 0; retry < 60; retry++) work.elsewhere('runs');
    restore();
    expect(reports(), 'pending retries report the fault once').toEqual([[expect.stringMatching(/A row is left for a later call/), 'fault']]);
    work.elsewhere('runs');
    expect(kit.recoveries, 'a successful pending write clears the fault').toBe(1);
    const next = work.tryBook('runs', 1, fitsAll);
    const restoreAgain = failOn(directory, 'DELETE');
    next?.release();
    restoreAgain();
    expect(reports(), 'a new failure after recovery is reported').toHaveLength(2);
  });

  it('when a waiting marker is left for a later call', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const restore = failOn(directory, 'INSERT');
    work.markWaiting('printer', T0);
    restore();
    expect(reports(), 'one fault for the marker').toEqual([[expect.stringMatching(/waiting marker is left/), 'fault']]);
  });

  it('when the liveness of another instance could not be checked', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'unreadable-instance' });
    work.tryBook('runs', 2, fitsAll);
    const liveFile = join(directory, 'live-unreadable-instance.sqlite');
    chmodSync(liveFile, 0);
    try {
      const home = kit.instance(directory, { profileId: 'home' });
      kit.errors.splice(0);
      kit.kinds.splice(0);
      home.elsewhere('runs');
      expect(reports(), 'the failed check is a fault').toEqual([[expect.stringMatching(/unreadable-instance could not be checked/), 'fault']]);
    } finally {
      chmodSync(liveFile, 0o600);
    }
  });
});

describe('SqliteMachineLocks reports a fault at a failed read of a liveness file', () => {
  it('when the liveness file it probes is no database any more', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'probed-instance' });
    work.tryBook('runs', 2, fitsAll);
    const home = kit.instance(directory, { profileId: 'home' });
    expect(home.elsewhere('runs').amount, 'probed and alive').toBe(2);
    work.abandon();
    writeFileSync(join(directory, 'live-probed-instance.sqlite'), 'not a database any more, and longer than a header of one hundred bytes so that SQLite reads it as one');
    kit.errors.splice(0);
    kit.kinds.splice(0);
    home.elsewhere('runs');
    expect(reports(), 'the failed read is a fault').toEqual([[expect.stringMatching(/probed-instance could not be checked/), 'fault']]);
  });
});

describe('SqliteMachineLocks reports a routine event', () => {
  it('when its own liveness file is gone and it takes a new one', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'renewed-instance' });
    unlinkSync(join(directory, 'live-renewed-instance.sqlite'));
    const later = performance.now() + OWN_LIVENESS_CHECK_MS + 1;
    const now = vi.spyOn(performance, 'now').mockReturnValue(later);
    try {
      work.elsewhere('runs');
    } finally {
      now.mockRestore();
    }
    expect(reports(), 'a new liveness file is routine').toEqual([[expect.stringMatching(/liveness file of this instance was gone/), 'routine']]);
  });

  it('when it stops and its rows stay for the purge of another profile', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    work.tryBook('runs', 1, fitsAll);
    const restore = failOn(directory, 'DELETE');
    work.dispose();
    restore();
    expect(reports(), 'rows left at the stop are routine').toEqual([[expect.stringMatching(/rows of this instance stay/), 'routine']]);
  });
});

describe('SqliteMachineLocks reports no busy error', () => {
  it('answers busy for an update while another connection holds the ledger and reports nothing', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const booking = work.tryBook('runs', 4, fitsAll);
    const other = new DatabaseSync(join(directory, LEDGER_FILE));
    other.exec('BEGIN IMMEDIATE');
    try {
      expect(booking?.setOutstanding(1), 'the update is busy').toEqual({ ok: false, reason: 'busy' });
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect(reports(), 'no report').toEqual([]);
  });
});

describe('SqliteMachineLocks recovery', () => {
  it('calls onRecover once after a fault, at the first later write that commits', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    work.tryBook('runs', 1, fitsAll);
    expect(kit.recoveries, 'no recovery without a fault').toBe(0);
    const restore = failOn(directory, 'INSERT');
    work.tryLock('desktop');
    expect(kit.recoveries, 'no recovery while the writes fail').toBe(0);
    restore();
    work.tryLock('printer');
    expect(kit.recoveries, 'the lock whose row is written recovers').toBe(1);
    work.tryBook('runs', 1, fitsAll);
    expect(kit.recoveries, 'once per fault').toBe(1);
  });

  it('recovers at a booking update that commits', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const booking = work.tryBook('runs', 4, fitsAll);
    const restore = failOn(directory, 'INSERT');
    work.markWaiting('printer', T0).clear();
    restore();
    expect(kit.recoveries, 'not yet').toBe(0);
    expect(booking?.setOutstanding(2), 'written').toEqual({ ok: true });
    expect(kit.recoveries, 'the update recovers').toBe(1);
  });

  it('recovers when the rows left for a later call are written', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work' });
    const marker = work.markWaiting('printer', T0);
    const restore = failOn(directory, 'DELETE');
    marker.clear();
    restore();
    expect(kit.recoveries, 'not yet').toBe(0);
    work.waitsAhead('printer', T0);
    expect(kit.recoveries, 'the flush of the left row recovers').toBe(1);
    expect(work.entries(), 'the row is gone').toEqual([]);
  });
});

describe('SqliteMachineLocks recovery from a failed liveness check', () => {
  /** An instance whose liveness file cannot be read by others while the returned function has not run. */
  function unreadable(directory: string): () => void {
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'unreadable-instance' });
    work.tryBook('runs', 4, fitsAll);
    const liveFile = join(directory, 'live-unreadable-instance.sqlite');
    chmodSync(liveFile, 0);
    return () => chmodSync(liveFile, 0o600);
  }

  it('does not recover at a write while the check keeps failing, and recovers once at the first check that succeeds', () => {
    const directory = kit.directory();
    const readable = unreadable(directory);
    const home = kit.instance(directory, { profileId: 'home' });
    try {
      for (let turn = 0; turn < 3; turn++) {
        home.elsewhere('runs');
        expect(home.tryBook('desk', 1, fitsAll), `a booking commits in turn ${turn}`).toBeDefined();
      }
      expect(kit.kinds.filter((kind) => kind === 'fault'), 'the failing check is reported once while it stays open').toEqual(['fault']);
      expect(kit.recoveries, 'no recovery while the check fails').toBe(0);
    } finally {
      readable();
    }
    home.elsewhere('runs');
    expect(kit.recoveries, 'it recovers at the first check that succeeds').toBe(1);
    home.elsewhere('runs');
    expect(kit.recoveries, 'once').toBe(1);
  });

  it('neither recovers nor reports again while one instance keeps failing its check and another passes it', () => {
    const directory = kit.directory();
    const good = kit.instance(directory, { profileId: 'other', instanceId: 'good-instance' });
    good.tryBook('runs', 1, fitsAll);
    const readable = unreadable(directory);
    const home = kit.instance(directory, { profileId: 'home' });
    try {
      for (let sweep = 0; sweep < 3; sweep++) home.elsewhere('runs');
      expect(kit.errors, 'one report for the failing instance').toEqual([expect.stringContaining('unreadable-instance')]);
      expect(kit.recoveries, 'no recovery while it fails').toBe(0);
    } finally {
      readable();
    }
    home.elsewhere('runs');
    expect(kit.recoveries, 'recovered once its check succeeds').toBe(1);
  });

  it('recovers once an instance whose check failed stops in order and takes its rows', () => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'leaving-instance' });
    work.tryBook('runs', 1, fitsAll);
    const liveFile = join(directory, 'live-leaving-instance.sqlite');
    chmodSync(liveFile, 0);
    const home = kit.instance(directory, { profileId: 'home' });
    try {
      home.elsewhere('runs');
    } finally {
      chmodSync(liveFile, 0o600);
    }
    work.dispose();
    expect(kit.recoveries, 'no recovery before the next sweep').toBe(0);
    home.elsewhere('runs');
    expect(kit.recoveries, 'the instance has no rows left: recovered').toBe(1);
  });

  it('ends the fault of a stray liveness file that cannot be checked when the open has looked at the stray files', () => {
    const directory = kit.directory();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stray = join(directory, 'live-stray-instance.sqlite');
    new DatabaseSync(stray).close();
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(stray, old, old);
    chmodSync(stray, 0);
    try {
      kit.instance(directory, { profileId: 'home' });
    } finally {
      chmodSync(stray, 0o600);
    }
    expect(kit.kinds, 'the failing check is reported').toEqual(['fault']);
    expect(kit.recoveries, 'the stray file has no rows: recovered at the end of the open').toBe(1);
  });

  it('waits for both a failed check and a failed write to end before it recovers', () => {
    const directory = kit.directory();
    const readable = unreadable(directory);
    const home = kit.instance(directory, { profileId: 'home' });
    try {
      home.elsewhere('runs');
      const restore = failOn(directory, 'INSERT');
      home.tryLock('desktop');
      restore();
      home.tryLock('printer');
      expect(kit.recoveries, 'the write committed while the check fails').toBe(0);
    } finally {
      readable();
    }
    home.elsewhere('runs');
    expect(kit.recoveries, 'both ended: one recovery').toBe(1);
  });

  it('does not recover at a check that succeeds while a failed write stays open', () => {
    const directory = kit.directory();
    const readable = unreadable(directory);
    const home = kit.instance(directory, { profileId: 'home' });
    let restore = (): void => undefined;
    try {
      home.elsewhere('runs');
      restore = failOn(directory, 'INSERT');
      home.tryLock('desktop');
    } finally {
      readable();
    }
    home.elsewhere('runs');
    expect(kit.recoveries, 'the check succeeded while the write fails').toBe(0);
    restore();
    home.tryLock('printer');
    expect(kit.recoveries, 'the write committed: one recovery').toBe(1);
  });

  it.each([
    ['its file is gone', (work: { abandon(): void }, liveFile: string) => {
      work.abandon();
      unlinkSync(liveFile);
    }],
    ['a read of its file succeeds', (work: { abandon(): void }) => work.abandon()],
  ])('recovers from a failed check at the next check of a dead instance: %s', (_, end) => {
    const directory = kit.directory();
    const work = kit.instance(directory, { profileId: 'work', instanceId: 'unreadable-instance' });
    work.tryBook('runs', 4, fitsAll);
    const liveFile = join(directory, 'live-unreadable-instance.sqlite');
    chmodSync(liveFile, 0);
    const home = kit.instance(directory, { profileId: 'home' });
    try {
      home.elsewhere('runs');
    } finally {
      chmodSync(liveFile, 0o600);
    }
    expect(kit.recoveries, 'no recovery before the next check').toBe(0);
    end(work, liveFile);
    home.elsewhere('runs');
    expect(kit.recoveries, 'the check that finds the instance dead ends the fault').toBe(1);
  });

  it('keeps the answer of a write whose recovery listener throws', () => {
    const directory = kit.directory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const locks = SqliteMachineLocks.open({
      directory,
      identity: { profileId: 'work', instanceId: randomUUID(), pid: process.pid },
      onError: () => undefined,
      onRecover: () => {
        throw new Error('the listener fails');
      },
    });
    try {
      const restore = failOn(directory, 'INSERT');
      locks.tryLock('desktop');
      restore();
      locks.markWaiting('printer', T0);
      locks.elsewhere('printer');
      expect(locks.entries().map((entry) => [entry.kind, entry.resourceId]), 'the marker is written once').toEqual([['waiting', 'printer']]);
      expect(warn, 'the failure of the listener is logged').toHaveBeenCalledTimes(1);
    } finally {
      locks.dispose();
      warn.mockRestore();
    }
  });
});
