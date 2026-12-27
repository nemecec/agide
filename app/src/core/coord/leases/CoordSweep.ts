import type { CoordSettings } from '../settings';
import type { CoordClock } from '../types';

const TICK_MS = 1000;

export interface CoordSweepDeps {
  readonly clock: CoordClock;
  readonly settings: () => CoordSettings;
  readonly measurer: { pollDisks(): Promise<void>; pollDocker(): Promise<void>; pollAppStarted(): void };
  readonly alerts: { check(): void };
  /** Drops from memory the leases that ended a while ago. */
  readonly leases: { forgetOldEnded(): void };
}

/**
 * The module's timer: every second it reads the disks when `diskPollSeconds` have passed, starts `docker system df` when
 * `dockerPollSeconds` have passed, announces a changed app-started count, checks the alerts and drops old ended leases from memory. The clock is injected; the
 * system clock's timers do not keep the process alive. The lease service runs its own sweep for holds and offers.
 */
export class CoordSweep {
  private cancel: (() => void) | undefined;
  private nextDisk = 0;
  private nextDocker = 0;

  constructor(private readonly deps: CoordSweepDeps) {}

  /** The first tick runs a second after the start. */
  start(): void {
    if (this.cancel !== undefined) return;
    const now = this.deps.clock.now().getTime();
    const settings = this.deps.settings();
    this.nextDisk = now + settings.diskPollSeconds * 1000;
    this.nextDocker = now;
    this.schedule();
  }

  stop(): void {
    this.cancel?.();
    this.cancel = undefined;
  }

  get running(): boolean {
    return this.cancel !== undefined;
  }

  private schedule(): void {
    this.cancel = this.deps.clock.setTimer(TICK_MS, () => {
      for (const step of [() => this.poll(), () => this.deps.measurer.pollAppStarted(), () => this.deps.alerts.check(), () => this.deps.leases.forgetOldEnded()]) {
        try {
          step();
        } catch (error) {
          this.warn(error);
        }
      }
      if (this.cancel !== undefined) this.schedule();
    });
  }

  private readonly warned = new Set<string>();

  private warn(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.warned.has(message)) return;
    this.warned.add(message);
    console.warn(`coord: ${message}`);
  }

  private poll(): void {
    const now = this.deps.clock.now().getTime();
    const settings = this.deps.settings();
    const diskMs = settings.diskPollSeconds * 1000;
    const dockerMs = settings.dockerPollSeconds * 1000;
    if (due(now, this.nextDisk, diskMs)) {
      this.nextDisk = now + diskMs;
      void this.deps.measurer.pollDisks().catch((error: unknown) => this.warn(error));
    }
    if (due(now, this.nextDocker, dockerMs)) {
      this.nextDocker = now + dockerMs;
      void this.deps.measurer.pollDocker().catch((error: unknown) => this.warn(error));
    }
  }
}

/** Due at the deadline, and also when the deadline is further away than one interval: the clock was set back. */
function due(now: number, next: number, intervalMs: number): boolean {
  return now >= next || next - now > intervalMs;
}
