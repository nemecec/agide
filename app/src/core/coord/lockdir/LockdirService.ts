import { NO_MACHINE_LOCKS } from '../machineLocks';
import type { CoordClock } from '../types';
import type { MachineLocksOpening, MachineLocksOutcome } from './createMachineLocks';
import { LOCKDIR_AVAILABLE, type LockdirReason, type LockdirRetryResult, type LockdirState } from './lockdirState';
import { messageOf, type MachineLocksReportKind } from './SqliteMachineLocks';
import { SwitchableMachineLocks } from './SwitchableMachineLocks';

/** The waits before the first retries of an open that failed; after them a retry runs every `RETRY_EVERY_MS`. */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];
export const RETRY_EVERY_MS = 60_000;

/** What an open lock directory reports to the service. */
export interface MachineLocksReports {
  onError(message: string, kind: MachineLocksReportKind): void;
  onRecover(): void;
}

export interface LockdirServiceDeps {
  readonly clock: CoordClock;
  /** Opens the lock directory, as `createMachineLocks` does, with the reports of the instance it opens. */
  readonly open: (reports: MachineLocksReports) => MachineLocksOpening;
  /** Default: `console.warn`. */
  readonly log?: (message: string) => void;
}

type Unavailable = { readonly available: false; readonly since: string; readonly reason: LockdirReason };
type Core = { readonly available: true } | Unavailable;

/**
 * The lock directory of the machine for one profile process (0051 section 9.1): it opens the directory at once, keeps the state
 * `{ available, since, reason }` and the machine locks that the lease service holds.
 *
 * - `open_failed` is retried after 1 s, 5 s and 30 s, then every 60 s until the directory opens or the service is disposed. A
 *   retry is single-flight: a `retry` call while one runs joins it, and a call resets the schedule to 60 s after it. The log keeps
 *   the first message of a failing open and each change of message, and drops repeats.
 * - `overlap` is not retried: the user moves the data directory.
 * - `degraded` follows a `fault` of the open directory and ends at its `onRecover`; it is not retried.
 */
export class LockdirService {
  readonly machine: SwitchableMachineLocks;
  private core: Core = { available: true };
  private announced: string | undefined;
  private readonly listeners = new Set<(state: LockdirState) => void>();
  private readonly log: (message: string) => void;
  /** The index of the next wait in `RETRY_DELAYS_MS`; past its end the wait is `RETRY_EVERY_MS`. */
  private step = 0;
  private cancelTimer: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private opening = false;
  private faultWhileOpening = false;
  /** The last message logged by a failing open. */
  private lastOpenMessage: string | undefined;
  /** The switch and the new state are announced as one change. */
  private switching = false;
  private disposed = false;

  constructor(private readonly deps: LockdirServiceDeps) {
    this.log = deps.log ?? ((message) => console.warn(message));
    const first = this.openOnce();
    this.machine = new SwitchableMachineLocks(first.locks, first.outcome === 'open', () => this.announce());
    this.apply(first.outcome);
    this.announced = JSON.stringify(this.state());
  }

  state(): LockdirState {
    const localLeases = this.machine.localLeases;
    return this.core.available ? { ...LOCKDIR_AVAILABLE, localLeases } : { ...this.core, localLeases };
  }

  /** Hears each change of the state. */
  subscribe(listener: (state: LockdirState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The user's Retry: only for `open_failed`. It joins a retry that runs, and the next one follows 60 s after it. */
  async retry(): Promise<LockdirRetryResult> {
    if (this.disposed || this.core.available || this.core.reason !== 'open_failed') return { started: false };
    this.step = RETRY_DELAYS_MS.length;
    this.stopTimer();
    await this.attempt();
    return { started: true };
  }

  /** Stops the retries; the machine locks go, if the lease service has not disposed them. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimer();
    this.listeners.clear();
    this.machine.dispose();
  }

  private readonly reports: MachineLocksReports = {
    onError: (message, kind) => {
      if (this.opening) {
        if (kind === 'fault') this.faultWhileOpening = true;
        if (message === this.lastOpenMessage) return;
        this.lastOpenMessage = message;
        this.log(message);
        return;
      }
      this.log(message);
      // Only an open lock directory reports outside an open, so a fault here is one of the directory in use.
      if (kind === 'fault') this.become('degraded');
    },
    onRecover: () => {
      if (this.opening) {
        this.faultWhileOpening = false;
        return;
      }
      if (!this.core.available && this.core.reason === 'degraded') this.setCore({ available: true });
    },
  };

  /** One open; an open that throws counts as a failed one, and its message goes to the log as the open's own warnings do. */
  private openOnce(): MachineLocksOpening {
    this.opening = true;
    this.faultWhileOpening = false;
    try {
      return this.deps.open(this.reports);
    } catch (error) {
      this.reports.onError(`Agide runs this profile without the machine lock directory: ${messageOf(error)}`, 'fault');
      return { locks: NO_MACHINE_LOCKS, outcome: 'open_failed' };
    } finally {
      this.opening = false;
    }
  }

  private apply(outcome: MachineLocksOutcome): void {
    switch (outcome) {
      case 'open':
        this.lastOpenMessage = undefined;
        this.stopTimer();
        if (this.faultWhileOpening) this.become('degraded');
        else this.setCore({ available: true });
        return;
      case 'no_profile':
        this.setCore({ available: true });
        return;
      case 'overlap':
        this.become('overlap');
        return;
      case 'open_failed':
        this.become('open_failed');
        this.schedule();
        return;
    }
  }

  private attempt(): Promise<void> {
    this.running ??= this.runAttempt().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async runAttempt(): Promise<void> {
    // A retry that another call joins starts in a later turn.
    await Promise.resolve();
    if (this.disposed) return;
    const opening = this.openOnce();
    if (opening.outcome === 'open') {
      this.switching = true;
      try {
        this.machine.switchTo(opening.locks);
      } finally {
        this.switching = false;
      }
    }
    this.apply(opening.outcome);
  }

  private schedule(): void {
    if (this.disposed) return;
    this.stopTimer();
    const wait = RETRY_DELAYS_MS[this.step] ?? RETRY_EVERY_MS;
    this.step++;
    this.cancelTimer = this.deps.clock.setTimer(wait, () => {
      this.cancelTimer = undefined;
      void this.attempt();
    });
  }

  private stopTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  /** Machine-wide locks are off for this reason; the time stays while the reason does. */
  private become(reason: LockdirReason): void {
    if (!this.core.available && this.core.reason === reason) return;
    this.setCore({ available: false, since: this.deps.clock.now().toISOString(), reason });
  }

  private setCore(core: Core): void {
    this.core = core;
    this.announce();
  }

  private announce(): void {
    // The constructor sets the first state before anyone listens.
    if (this.announced === undefined || this.switching) return;
    const state = this.state();
    const text = JSON.stringify(state);
    if (text === this.announced) return;
    this.announced = text;
    for (const listener of this.listeners) listener(state);
  }
}
