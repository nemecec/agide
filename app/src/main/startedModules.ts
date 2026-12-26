import type { ModuleHandle } from './context';

/** The modules that have started and are not disposed, in start order. */
export class StartedModules {
  private readonly handles: ModuleHandle<unknown>[] = [];
  private disposing: Promise<void> | undefined;

  /** Adds a module that has started and returns its service. */
  keep<S>(handle: ModuleHandle<S>): S {
    this.handles.push(handle);
    return handle.service;
  }

  /**
   * Disposes the modules one after the other in reverse start order. A module that fails does not hold back the ones before it;
   * the failures come together in one `AggregateError` at the end. A second call waits for the first and gets its outcome.
   */
  dispose(): Promise<void> {
    this.disposing ??= this.disposeAll();
    return this.disposing;
  }

  private async disposeAll(): Promise<void> {
    const failures: unknown[] = [];
    for (const handle of this.handles.splice(0).reverse()) {
      try {
        await handle.dispose?.();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, `${failures.length} of the modules failed to dispose`);
  }
}

/** How long a failed start waits for the disposal of what has started: a module that hangs then hides neither the reason nor the end of the process. */
export const FAILED_START_DISPOSAL_MS = 5_000;

/** Disposes what a failed start leaves running and gives the failures of that. It waits for at most `limitMs`; the time that ran out is a failure too. */
async function disposeAfterFailure(dispose: () => Promise<void>, limitMs: number): Promise<readonly unknown[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<readonly unknown[]>((resolve) => {
    timer = setTimeout(() => resolve([new Error(`what had started did not stop within ${limitMs / 1000} s`)]), limitMs);
  });
  const ended = dispose().then(
    () => [],
    (error: unknown) => (error instanceof AggregateError ? (error.errors as unknown[]) : [error]),
  );
  const failures = await Promise.race([ended, limit]);
  clearTimeout(timer);
  return failures;
}

/**
 * Runs `start`, which gives the services of the modules that it keeps. When it fails, the modules kept so far are disposed first;
 * then its error goes to the caller, together with the failures of the disposal if there are any.
 */
export async function startModules<S>(start: (started: StartedModules) => Promise<S>, limitMs = FAILED_START_DISPOSAL_MS): Promise<{ readonly services: S; dispose(): Promise<void> }> {
  const started = new StartedModules();
  try {
    return { services: await start(started), dispose: () => started.dispose() };
  } catch (error) {
    const failures = await disposeAfterFailure(() => started.dispose(), limitMs);
    if (failures.length === 0) throw error;
    throw new AggregateError([error, ...failures], 'the modules failed to start, and to dispose after that');
  }
}

export interface AppStart {
  start(): Promise<void>;
  /** Disposes what `start` has made, however far it came. */
  dispose(): Promise<void>;
  report(error: unknown): void;
  exit(code: number): void;
}

/** Starts the app. When the start fails, the reason is reported, what has started is disposed, and the app exits. */
export async function startOrExit({ start, dispose, report, exit }: AppStart, limitMs = FAILED_START_DISPOSAL_MS): Promise<void> {
  try {
    await start();
  } catch (error) {
    report(error);
    for (const failure of await disposeAfterFailure(dispose, limitMs)) report(failure);
    exit(1);
  }
}
