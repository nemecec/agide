export function quitGate(options: { dispose: () => Promise<void>; exit: () => void; deadlineMs: number; report: (error: unknown) => void }) {
  let state: 'open' | 'closing' | 'done' = 'open';
  return {
    get closing(): boolean { return state !== 'open'; },
    quit(event: { preventDefault(): void }): void {
      if (state === 'done') return;
      event.preventDefault();
      if (state === 'closing') return;
      state = 'closing';
      const finish = (): void => {
        if (state === 'done') return;
        state = 'done';
        clearTimeout(timer);
        options.exit();
      };
      const timer = setTimeout(() => {
        options.report(new Error('shutdown deadline reached while module disposal is pending'));
        finish();
      }, options.deadlineMs);
      void Promise.resolve().then(options.dispose).catch(options.report).finally(finish);
    },
  };
}

export function relaunchArgs(appArgs: readonly string[], profileId: string): string[] {
  return [...appArgs, `--profile=${profileId}`];
}
