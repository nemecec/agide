import { isProcessId } from './safeSignal';

const INSTALLED = Symbol.for('agide.refuseMassSignals');

/**
 * Wraps `process.kill` of a test process so that a signal addressed to the caller's own group (0), to launchd (1), or to
 * every process of the user (-1) throws instead of being sent. Signal 0 only probes and goes through; a signal that is
 * left out is SIGTERM in Node and counts as one. A target outside a plain pid or its negative is refused too. This guards the test process itself: a shell or program that a test starts
 * sends its own signals and is not covered.
 */
export function refuseMassSignals(kill: typeof process.kill): typeof process.kill {
  return ((pid: number, signal?: string | number) => {
    if (signal !== 0 && !isProcessId(Math.abs(pid))) {
      throw new Error(`refused: process.kill(${String(pid)}, ${String(signal)}) would reach this process group, launchd or every process of the user`);
    }
    return kill(pid, signal);
  }) as typeof process.kill;
}

const marked = process as unknown as Record<symbol, boolean>;
if (!marked[INSTALLED]) {
  marked[INSTALLED] = true;
  process.kill = refuseMassSignals(process.kill.bind(process));
}
