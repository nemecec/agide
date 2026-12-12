import { afterEach, describe, expect, it } from 'vitest';
import { FakeClock, settle } from '../fakes';
import { NO_MACHINE_LOCKS, type MachineLocks } from '../machineLocks';
import type { MachineLocksOpening, MachineLocksOutcome } from './createMachineLocks';
import { LockdirService, RETRY_EVERY_MS, type MachineLocksReports } from './LockdirService';
import type { LockdirState } from './lockdirState';
import { LockdirKit } from './lockdirTestKit';

/**
 * The lock directory of one profile process (0051 section 9.1) over a scripted open and a fake clock: the state and its changes,
 * the retry schedule of a failed open, single-flight retries, the throttled log, `overlap` and `degraded` without retries, the
 * recovery and the stop at dispose.
 */

const kit = new LockdirKit();
const services: LockdirService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  kit.cleanUp();
});

const T0 = '2026-12-06T09:00:00.000Z';

/** One step of the scripted open: the messages it reports and the case it meets. `open` hands out a real lock directory. */
interface Step {
  readonly outcome: MachineLocksOutcome;
  readonly messages?: readonly (readonly [string, 'routine' | 'fault'])[];
}

function harness(steps: readonly Step[], last: Step = steps.at(-1) ?? { outcome: 'open' }) {
  const clock = new FakeClock(T0);
  const logged: string[] = [];
  const opens: number[] = [];
  let reports: MachineLocksReports | undefined;
  const directory = kit.directory();
  const open = (given: MachineLocksReports): MachineLocksOpening => {
    const step = steps[opens.length] ?? last;
    opens.push(clock.now().getTime() - Date.parse(T0));
    for (const [message, kind] of step.messages ?? []) given.onError(message, kind);
    if (step.outcome !== 'open') return { locks: NO_MACHINE_LOCKS, outcome: step.outcome };
    reports = given;
    const locks: MachineLocks = kit.instance(directory, { profileId: 'work' });
    return { locks, outcome: 'open' };
  };
  const service = new LockdirService({ clock, open, log: (message) => logged.push(message) });
  services.push(service);
  const changes: LockdirState[] = [];
  service.subscribe((state) => changes.push(state));
  return { clock, service, logged, opens, changes, directory, reports: () => reports! };
}

const failed: Step = { outcome: 'open_failed', messages: [['the ledger cannot be opened', 'fault']] };

describe('LockdirService', () => {
  it('gives the state of a failed open at once, and a retry that opens makes the locks available and switches them in', async () => {
    const h = harness([failed, failed, { outcome: 'open' }]);
    expect(h.service.state(), 'the state set at the start').toEqual({ available: false, since: T0, reason: 'open_failed', localLeases: false });
    expect(h.service.machine.tryLock('desktop'), 'the profile runs alone meanwhile').toBeDefined();
    await h.clock.advance(1_000);
    expect(h.changes, 'the first retry fails without a change').toEqual([]);
    await h.clock.advance(5_000);
    expect(h.opens, 'the start, then the retries after 1 s and 5 s more').toEqual([0, 1_000, 6_000]);
    expect(h.changes, 'one change to available').toEqual([{ available: true, localLeases: true }]);
    h.service.machine.tryLock('printer');
    expect(h.service.machine.entries().map((entry) => entry.resourceId), 'a new acquire reaches the ledger').toEqual(['printer']);
    expect(h.clock.pending, 'no retry once open').toBe(0);
  });

  it('retries after 1 s, 5 s and 30 s, then every 60 s', async () => {
    const h = harness([failed]);
    await h.clock.advance(999);
    expect(h.opens.length, 'not before 1 s').toBe(1);
    await h.clock.advance(1 + 5_000 + 30_000 + 59_999);
    expect(h.opens, 'at 1 s, 6 s and 36 s').toEqual([0, 1_000, 6_000, 36_000]);
    await h.clock.advance(1 + RETRY_EVERY_MS);
    expect(h.opens.slice(4), 'then every 60 s').toEqual([96_000, 156_000]);
    expect(h.service.state(), 'the time of the first failure stays').toMatchObject({ available: false, since: T0, reason: 'open_failed' });
  });

  it('logs the first message of a permanent fault and each change of message, and drops repeats', async () => {
    const other: Step = { outcome: 'open_failed', messages: [['the disk refuses', 'fault']] };
    const h = harness([failed, failed, failed, other, other, failed, failed]);
    await h.clock.advance(1_000 + 5_000 + 30_000 + 3 * RETRY_EVERY_MS);
    expect(h.opens.length, 'seven opens').toBe(7);
    expect(h.logged, 'the first message and each change').toEqual(['the ledger cannot be opened', 'the disk refuses', 'the ledger cannot be opened']);
  });

  it('joins a Retry pressed while a retry runs, and resets the schedule to 60 s after it', async () => {
    const h = harness([failed]);
    const timed = h.clock.advance(1_000);
    const pressed = h.service.retry();
    await Promise.all([timed, pressed]);
    expect(await pressed, 'the press started a retry').toEqual({ started: true });
    expect(h.opens, 'one open for the timer and the press').toEqual([0, 1_000]);
    const [first, second] = [h.service.retry(), h.service.retry()];
    expect([await first, await second], 'both presses answer').toEqual([{ started: true }, { started: true }]);
    expect(h.opens.length, 'two presses at once open once').toBe(3);
    await h.clock.advance(RETRY_EVERY_MS - 1);
    expect(h.opens.length, 'no retry before 60 s after the press').toBe(3);
    await h.clock.advance(1);
    expect(h.opens.at(-1), 'the next retry 60 s after the press').toBe(1_000 + RETRY_EVERY_MS);
  });

  it('never retries an overlap, and Retry does nothing for it', async () => {
    const h = harness([{ outcome: 'overlap', messages: [['the folders overlap', 'fault']] }]);
    expect(h.service.state(), 'overlap').toEqual({ available: false, since: T0, reason: 'overlap', localLeases: false });
    await h.clock.advance(10 * RETRY_EVERY_MS);
    expect(await h.service.retry(), 'nothing to retry').toEqual({ started: false });
    expect(h.opens.length, 'opened once').toBe(1);
    expect(h.clock.pending, 'no timer').toBe(0);
  });

  it('sets degraded at a fault of the open directory without a retry, and clears it at the recovery', async () => {
    const h = harness([{ outcome: 'open' }]);
    await h.clock.advance(60_000);
    h.reports().onError('the row of a lock could not be written', 'fault');
    expect(h.changes, 'degraded since the fault').toEqual([{ available: false, since: '2026-12-06T09:01:00.000Z', reason: 'degraded', localLeases: false }]);
    h.reports().onError('a second fault', 'fault');
    expect(h.changes.length, 'a second fault changes nothing').toBe(1);
    expect(await h.service.retry(), 'nothing to retry').toEqual({ started: false });
    await h.clock.advance(10 * RETRY_EVERY_MS);
    expect(h.opens.length, 'not retried').toBe(1);
    h.reports().onRecover();
    expect(h.changes.at(-1), 'available again').toEqual({ available: true, localLeases: false });
    expect(h.logged, 'both faults are logged').toEqual(['the row of a lock could not be written', 'a second fault']);
  });

  it('leaves the state alone at a routine report', () => {
    const h = harness([{ outcome: 'open' }]);
    h.reports().onError('the liveness file was replaced', 'routine');
    expect(h.changes, 'no change').toEqual([]);
    expect(h.logged, 'logged').toEqual(['the liveness file was replaced']);
  });

  it('starts degraded when the open reports a fault and opens', () => {
    const h = harness([{ outcome: 'open', messages: [['a liveness check failed', 'fault']] }]);
    expect(h.service.state(), 'degraded from the start').toEqual({ available: false, since: T0, reason: 'degraded', localLeases: false });
  });

  it('is available without a profile, and answers no Retry', async () => {
    const h = harness([{ outcome: 'no_profile' }]);
    expect(h.service.state(), 'available').toEqual({ available: true, localLeases: false });
    expect(await h.service.retry(), 'nothing to retry').toEqual({ started: false });
  });

  it('reports the end of the local leases held across the switch', async () => {
    const h = harness([failed, { outcome: 'open' }]);
    const local = h.service.machine.tryLock('desktop');
    await h.clock.advance(1_000);
    expect(h.service.state(), 'available with local leases').toEqual({ available: true, localLeases: true });
    local?.release();
    expect(h.changes.at(-1), 'the local leases ended').toEqual({ available: true, localLeases: false });
  });

  it('counts an open that throws as a failed open, at the start and at a timed retry, and goes on retrying', async () => {
    const clock = new FakeClock(T0);
    const logged: string[] = [];
    let opens = 0;
    const thrown = [new Error('the open threw'), 'a thrown text'];
    const service = new LockdirService({
      clock,
      log: (message) => logged.push(message),
      open: () => {
        throw thrown[Math.min(opens++, thrown.length - 1)];
      },
    });
    services.push(service);
    expect(service.state(), 'a failed open').toMatchObject({ available: false, reason: 'open_failed' });
    await clock.advance(1_000 + 5_000);
    expect(opens, 'the retries go on').toBe(3);
    expect(logged, 'each message once').toEqual([expect.stringContaining('the open threw'), expect.stringContaining('a thrown text')]);
    expect(clock.pending, 'the next retry is due').toBe(1);
  });

  it('answers a retry whose open throws with a failed open and goes on retrying', async () => {
    const clock = new FakeClock(T0);
    const service = new LockdirService({
      clock,
      log: () => undefined,
      open: () => {
        throw 'a thrown text';
      },
    });
    services.push(service);
    expect(await service.retry(), 'the retry ran').toEqual({ started: true });
    expect(service.state(), 'a failed open after the retry').toMatchObject({ available: false, reason: 'open_failed' });
    expect(clock.pending, 'the next retry is due').toBe(1);
  });

  it('opens available when the open reports a fault that ends before the open returns', () => {
    const clock = new FakeClock(T0);
    const service = new LockdirService({
      clock,
      log: () => undefined,
      open: (reports) => {
        reports.onError('a stray file could not be checked', 'fault');
        reports.onRecover();
        return { locks: NO_MACHINE_LOCKS, outcome: 'open' };
      },
    });
    services.push(service);
    expect(service.state(), 'the fault ended during the open').toEqual({ available: true, localLeases: false });
  });

  it('stops its retries at dispose and opens nothing after it', async () => {
    const h = harness([failed, { outcome: 'open' }]);
    const pressed = h.service.retry();
    h.service.dispose();
    await pressed;
    await settle();
    expect(h.clock.pending, 'no timer').toBe(0);
    expect(h.opens.length, 'the retry in flight opened nothing').toBe(1);
    expect(await h.service.retry(), 'no retry after dispose').toEqual({ started: false });
  });
});
