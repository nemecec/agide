/** Reports a failure streak and its recovery; callers can keep retrying without overlapping work. */
export function guardedWork(work: () => void | Promise<void>, report: (error: unknown) => void): () => void {
  let failed = false;
  let running = false;
  return () => {
    if (running) return;
    running = true;
    const success = (): void => {
      if (failed) report('periodic work recovered');
      failed = false;
    };
    const failure = (error: unknown): void => {
      if (!failed) report(error);
      failed = true;
    };
    try {
      void Promise.resolve(work()).then(success, failure).finally(() => { running = false; });
    } catch (error) {
      failure(error);
      running = false;
    }
  };
}
export function every(ms: number, work: () => void | Promise<void>, report: (error: unknown) => void): NodeJS.Timeout {
  const timer = setInterval(guardedWork(work, report), ms);
  timer.unref();
  return timer;
}
