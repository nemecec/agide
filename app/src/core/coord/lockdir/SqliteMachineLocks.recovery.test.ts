import { renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LockdirKit } from './lockdirTestKit';
import { LEDGER_FILE, SqliteMachineLocks } from './SqliteMachineLocks';

const kit = new LockdirKit();
afterEach(() => { vi.restoreAllMocks(); kit.cleanUp(); });

describe('lock ownership and liveness recovery', () => {
  it.each(['same', 'replacement'])('refuses every call until the %s liveness file returns', (kind) => {
    const directory = kit.directory();
    const faults: string[] = [];
    const recovered = vi.fn();
    const locks = SqliteMachineLocks.open({ directory, identity: { profileId: 'work', instanceId: 'owner', pid: process.pid }, onError: (message, severity) => { if (severity === 'fault') faults.push(message); }, onRecover: recovered });
    const away = `${directory}-away`;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1e9);
    renameSync(directory, away);
    try {
      for (let i = 0; i < 3; i += 1) {
        clock.mockReturnValue(1e9 + i * 10);
        expect(() => locks.tryBook('disk', 80, () => true), 'every booking is refused while liveness is missing').toThrow();
      }
      expect(faults, 'a continuing liveness fault is reported once').toHaveLength(1);
    } finally {
      renameSync(away, directory);
    }
    if (kind === 'replacement') unlinkSync(join(directory, 'live-owner.sqlite'));
    locks.elsewhere('disk');
    expect(recovered, 'a successful read ends the liveness fault without a ledger write').toHaveBeenCalledTimes(1);
    locks.dispose();
  });

  it.each(['release', 'pending release', 'outstanding', 'expiry'])('never changes a reused row during %s', (operation) => {
    const directory = kit.directory();
    const a = kit.instance(directory, { profileId: 'a', instanceId: 'a' });
    const b = kit.instance(directory, { profileId: 'b', instanceId: 'b' });
    const booking = a.tryBook('disk', 80, () => true)!;
    const raw = new DatabaseSync(join(directory, LEDGER_FILE));
    try {
      const old = raw.prepare('SELECT row_id FROM machine_entries').get()!;
      if (operation === 'pending release') {
        raw.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON machine_entries BEGIN SELECT RAISE(FAIL, 'disk full'); END");
        booking.release();
        raw.exec('DROP TRIGGER fail_delete');
      }
      raw.exec('DELETE FROM machine_entries');
      b.tryBook('disk', 80, () => true);
      expect(raw.prepare('SELECT row_id FROM machine_entries').get(), 'the other instance reused the row id').toEqual(old);
      if (operation === 'release') booking.release();
      if (operation === 'pending release') a.elsewhere('disk');
      if (operation === 'outstanding') booking.setOutstanding(0);
      if (operation === 'expiry') booking.setExpiry('2026-12-01T00:00:00.000Z');
      expect(raw.prepare('SELECT instance_id, amount, outstanding, expires_at FROM machine_entries').all(), 'the other instance retains its complete reservation').toEqual([{ instance_id: 'b', amount: 80, outstanding: 80, expires_at: null }]);
    } finally { raw.close(); }
  });

  it('attempts every connection close when an earlier close throws', () => {
    const locks = kit.instance(kit.directory(), { profileId: 'a' });
    locks.tryLock('a');
    locks.tryLock('b');
    const original = DatabaseSync.prototype.close;
    let closes = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      original.call(this);
      closes += 1;
      if (closes === 1) throw new Error('close failed');
    });
    expect(() => locks.abandon(), 'one close failure does not interrupt cleanup').not.toThrow();
    expect(spy, 'both lock connections, ledger and liveness are closed').toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });
});
