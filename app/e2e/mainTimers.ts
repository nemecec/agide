import type { ElectronApplication } from '@playwright/test';

/** The timers of the main process that a test holds. */
export interface HeldTimers {
  /** The delays in milliseconds of the held timers that the app has not cleared. */
  delays(): Promise<number[]>;
  /** Runs the held timers in the order the app started them, and lets later timers of the app run by the clock. */
  run(): Promise<void>;
}

interface Scope {
  heldTimers: { delays(): number[]; run(): void };
}

/**
 * Holds each timer that the main process starts from here on with a delay between the bounds (milliseconds, both included), so
 * that a test neither waits for it nor races it. The replacement goes in through the connection of the test to the main
 * process: the app has no setting for it, and a user or an agent has no way to it.
 */
export async function holdMainTimers(app: ElectronApplication, from: number, to: number): Promise<HeldTimers> {
  await app.evaluate(
    (_electron, [min, max]) => {
      if ((globalThis as unknown as Partial<Scope>).heldTimers !== undefined) throw new Error('Main timers are already held');
      const { setTimeout: start, clearTimeout: stop } = globalThis;
      const held = new Map<unknown, { readonly ms: number; readonly work: () => void }>();
      globalThis.setTimeout = new Proxy(start, {
        apply: (target, self, args: [(...values: unknown[]) => void, number?, ...unknown[]]) => {
          const [work, ms = 0, ...values] = args;
          if (!(ms >= min && ms <= max)) return Reflect.apply(target, self, args) as NodeJS.Timeout;
          // A real timer with the longest delay stands for the held one, so the app can clear it, `unref` it and compare it.
          const timer = start(() => undefined, 2 ** 31 - 1);
          held.set(timer, { ms, work: () => work(...values) });
          return timer;
        },
      });
      globalThis.clearTimeout = new Proxy(stop, {
        apply: (target, self, args: [NodeJS.Timeout?]) => {
          held.delete(args[0]);
          return Reflect.apply(target, self, args);
        },
      });
      (globalThis as unknown as Scope).heldTimers = {
        delays: () => [...held.values()].map((timer) => timer.ms),
        run: () => {
          globalThis.setTimeout = start;
          for (const [timer, { work }] of [...held]) {
            if (!held.has(timer)) continue;
            clearTimeout(timer as NodeJS.Timeout);
            work();
          }
          globalThis.clearTimeout = stop;
          delete (globalThis as unknown as Partial<Scope>).heldTimers;
        },
      };
    },
    [from, to] as const,
  );
  return {
    delays: () => app.evaluate(() => (globalThis as unknown as Scope).heldTimers.delays()),
    run: () => app.evaluate(() => (globalThis as unknown as Scope).heldTimers.run()),
  };
}
