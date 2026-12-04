import type { InboxService } from './types';
import type { Timers } from './ViewTracker';

export const PURGE_INTERVAL_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface RetentionOptions {
  readonly inbox: Pick<InboxService, 'purgeDone'>;
  readonly now: () => Date;
  /** Read at every run, so a changed profile setting applies at the next one. */
  readonly retentionDays: () => number;
  readonly timers: Timers;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
}

/**
 * Removes the done items older than `retentionDays` once at the start and then every 24 hours (0043 section 4.6).
 * A failing run is reported and the schedule goes on. The returned function stops it.
 */
export function startRetention(options: RetentionOptions): () => void {
  let timer: unknown;
  let stopped = false;
  const run = (): void => {
    if (stopped) return;
    try {
      options.inbox.purgeDone(new Date(options.now().getTime() - options.retentionDays() * DAY_MS).toISOString());
    } catch (error) {
      options.onError?.(error);
    }
    timer = options.timers.setTimeout(run, options.intervalMs ?? PURGE_INTERVAL_MS);
  };
  run();
  return () => {
    stopped = true;
    if (timer !== undefined) options.timers.clearTimeout(timer);
    timer = undefined;
  };
}
