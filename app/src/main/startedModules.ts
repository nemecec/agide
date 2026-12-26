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

/**
 * Runs `start`, which gives the services of the modules that it keeps. When it fails, the modules kept so far are disposed first;
 * then its error goes to the caller, together with the failures of the disposal if there are any.
 */
export async function startModules<S>(start: (started: StartedModules) => Promise<S>): Promise<{ readonly services: S; dispose(): Promise<void> }> {
  const started = new StartedModules();
  try {
    return { services: await start(started), dispose: () => started.dispose() };
  } catch (error) {
    await started.dispose().catch((failure: AggregateError) => {
      throw new AggregateError([error, ...(failure.errors as unknown[])], 'the modules failed to start, and to dispose after that');
    });
    throw error;
  }
}
