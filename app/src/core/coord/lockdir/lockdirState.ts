import { z } from 'zod';

// The renderer imports this file: zod and types only.

/**
 * Why machine-wide locks are off: `open_failed` (the open threw; retried), `overlap` (the lock directory and the data directory
 * overlap, a configuration fault that no retry changes) and `degraded` (a fault reported by the open lock directory). A fault of a
 * write ends at the first later ledger write that commits; a fault of the liveness check of an instance ends when a later check of
 * it succeeds or the instance has no rows left. The state is available again once every fault has ended.
 */
export const LOCKDIR_REASONS = ['open_failed', 'overlap', 'degraded'] as const;
export type LockdirReason = (typeof LOCKDIR_REASONS)[number];

/**
 * The state of the machine lock directory for the user's window. `since` and `reason` are present exactly while `available` is
 * false. `localLeases`: leases granted while the directory was closed are held after it opened, so other profiles do not see
 * them until they end. No message text and no path.
 */
export const lockdirStateSchema = z
  .object({
    available: z.boolean(),
    since: z.iso.datetime().optional(),
    reason: z.enum(LOCKDIR_REASONS).optional(),
    localLeases: z.boolean(),
  })
  .strict();

export type LockdirState = Readonly<z.infer<typeof lockdirStateSchema>>;

/** The state of a profile whose lock directory works, and of a test setup without a profile. */
export const LOCKDIR_AVAILABLE: LockdirState = { available: true, localLeases: false };

/** The state changed; the event carries the whole state. */
export type LockdirEvent = { readonly type: 'coord.lockdir_changed' } & LockdirState;

/** The answer of `coord_lockdir_retry`: `started` is false when there is nothing to retry (the reason is not `open_failed`). */
export interface LockdirRetryResult {
  readonly started: boolean;
}
