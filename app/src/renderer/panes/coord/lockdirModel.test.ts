import { describe, expect, it } from 'vitest';
import { LOCKDIR_AVAILABLE, LOCKDIR_REASONS, type LockdirState } from '../../../core/coord/lockdir/lockdirState';
import { LOCAL_LEASES_TEXT, lockdirMark, lockdirNotice, LOCKDIR_REASON_TEXT, readLockdirState } from './lockdirModel';

const SINCE = '2026-12-12T10:00:00.000Z';
const off = (reason: 'open_failed' | 'overlap' | 'degraded', localLeases = false): LockdirState => ({ available: false, since: SINCE, reason, localLeases });

describe('the words of the banner', () => {
  it('holds the text of each reason as the record words it, with no path and no e-mail address', () => {
    expect(LOCKDIR_REASON_TEXT.open_failed, 'the open failed').toBe('Machine-wide locks are off. This profile cannot see leases of other profiles. Agide keeps trying to turn them on.');
    expect(LOCKDIR_REASON_TEXT.overlap, 'the folders overlap').toBe(
      'Machine-wide locks are off because the data folder of this profile lies inside the lock folder of Agide, or the lock folder inside it. Move the data folder to turn them on.',
    );
    expect(LOCKDIR_REASON_TEXT.degraded, 'a fault of the open directory').toBe('Machine-wide locks have a fault. Leases of other profiles may be out of date until the lock folder works again.');
    expect(LOCAL_LEASES_TEXT, 'the second line').toBe('Leases held when the locks came on are not visible to other profiles until they end.');
    for (const text of [...Object.values(LOCKDIR_REASON_TEXT), LOCAL_LEASES_TEXT]) {
      expect(text, 'no path').not.toMatch(/[/\\]/);
      expect(text, 'no e-mail address').not.toContain('@');
    }
  });

  it('has a text for every reason the core knows', () => {
    expect(Object.keys(LOCKDIR_REASON_TEXT).sort(), 'one text per reason').toEqual([...LOCKDIR_REASONS].sort());
  });
});

describe('readLockdirState', () => {
  it('reads each shape of the contract', () => {
    expect(readLockdirState({ available: true, localLeases: false }), 'on').toEqual(LOCKDIR_AVAILABLE);
    expect(readLockdirState({ available: true, localLeases: true }), 'on with leases that stay local').toEqual({ available: true, localLeases: true });
    for (const reason of LOCKDIR_REASONS) expect(readLockdirState({ available: false, since: SINCE, reason, localLeases: false }), `off: ${reason}`).toEqual(off(reason));
  });

  it('gives nothing for a value that is not a state', () => {
    const invalid: [string, unknown][] = [
      ['undefined', undefined],
      ['null', null],
      ['a string', 'off'],
      ['a list', []],
      ['no localLeases', { available: true }],
      ['available as a word', { available: 'yes', localLeases: false }],
      ['an unknown reason', { available: false, since: SINCE, reason: 'broken', localLeases: false }],
      ['a since that is no time', { available: false, since: 'yesterday', reason: 'open_failed', localLeases: false }],
      ['a field the contract does not have', { available: true, localLeases: false, message: 'The open failed' }],
      ['the type of the event', { type: 'coord.lockdir_changed', available: true, localLeases: false }],
      ['off with no reason', { available: false, since: SINCE, localLeases: false }],
    ];
    for (const [name, value] of invalid) expect(readLockdirState(value), name).toBeUndefined();
  });
});

describe('lockdirNotice', () => {
  it('shows nothing before the state is known and while the locks are on with no local leases', () => {
    expect(lockdirNotice(undefined), 'unknown').toBeUndefined();
    expect(lockdirNotice(LOCKDIR_AVAILABLE), 'on').toBeUndefined();
  });

  it('shows the text of the reason as a warning for each reason that turns the locks off', () => {
    for (const reason of LOCKDIR_REASONS) expect(lockdirNotice(off(reason)), reason).toMatchObject({ tone: 'warning', lines: [LOCKDIR_REASON_TEXT[reason]] });
  });

  it('offers Retry for an open that failed and for no other reason', () => {
    expect(lockdirNotice(off('open_failed'))?.retry, 'open_failed').toBe(true);
    expect(lockdirNotice(off('overlap'))?.retry, 'overlap, which no retry changes').toBe(false);
    expect(lockdirNotice(off('degraded'))?.retry, 'degraded, which is not retried').toBe(false);
    expect(lockdirNotice({ available: true, localLeases: true })?.retry, 'on with local leases').toBe(false);
    expect(lockdirNotice(off('open_failed', true))?.retry, 'open_failed with local leases').toBe(true);
  });

  it('shows the second line alone, as information, while the locks are on and leases from before the switch are held', () => {
    expect(lockdirNotice({ available: true, localLeases: true })).toEqual({ tone: 'info', lines: [LOCAL_LEASES_TEXT], retry: false });
  });

  it('shows the reason and then the second line when the locks are off and such leases are held', () => {
    expect(lockdirNotice(off('degraded', true))).toEqual({ tone: 'warning', lines: [LOCKDIR_REASON_TEXT.degraded, LOCAL_LEASES_TEXT], retry: false });
  });
});

describe('lockdirMark', () => {
  it('shows nothing before the state is known', () => {
    expect(lockdirMark(undefined)).toBeUndefined();
  });

  it('names the state in words', () => {
    expect(lockdirMark(LOCKDIR_AVAILABLE), 'on').toEqual({ label: 'Machine-wide locks on', tone: 'neutral' });
    expect(lockdirMark({ available: true, localLeases: true }), 'on with leases that stay local').toEqual({ label: 'Machine-wide locks on, some leases stay local', tone: 'neutral' });
    expect(lockdirMark(off('open_failed')), 'the open failed').toEqual({ label: 'Machine-wide locks off, retrying', tone: 'warning' });
    expect(lockdirMark(off('overlap')), 'the folders overlap').toEqual({ label: 'Machine-wide locks off', tone: 'warning' });
    expect(lockdirMark(off('degraded')), 'a fault').toEqual({ label: 'Machine-wide locks have a fault', tone: 'warning' });
  });

  it('names the reason, not the leases, while the locks are off', () => {
    expect(lockdirMark(off('degraded', true))?.label, 'off with local leases').toBe('Machine-wide locks have a fault');
  });
});
