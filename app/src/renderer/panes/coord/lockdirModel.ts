import { lockdirStateSchema, type LockdirReason, type LockdirState } from '../../../core/coord/lockdir/lockdirState';

/** The words of the banner for each reason the machine-wide locks are off. They hold no path and no e-mail address. */
export const LOCKDIR_REASON_TEXT: Readonly<Record<LockdirReason, string>> = {
  open_failed: 'Machine-wide locks are off. This profile cannot see leases of other profiles. Agide keeps trying to turn them on.',
  overlap: 'Machine-wide locks are off because the data folder of this profile lies inside the lock folder of Agide, or the lock folder inside it. Move the data folder to turn them on.',
  degraded: 'Machine-wide locks have a fault. Leases of other profiles may be out of date until the lock folder works again.',
};

/** The second line while leases that began before the locks came on are held. */
export const LOCAL_LEASES_TEXT = 'Leases held when the locks came on are not visible to other profiles until they end.';

/**
 * The state in an answer of `coord_lockdir_state` or in the fields of `coord.lockdir_changed` (without its `type`), or undefined
 * when it is not a state. A state that is off with no reason cannot be worded, so it is not one either.
 */
export function readLockdirState(value: unknown): LockdirState | undefined {
  const parsed = lockdirStateSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const state: LockdirState = parsed.data;
  return !state.available && state.reason === undefined ? undefined : state;
}

export interface LockdirNotice {
  readonly tone: 'warning' | 'info';
  /** One line for the reason, then one for the leases that stay local. */
  readonly lines: readonly string[];
  /** Whether the banner offers Retry: only while the open of the lock directory failed. */
  readonly retry: boolean;
}

/**
 * What the banner shows. While the locks are off: the words of the reason, with Retry for an open that failed. While leases from
 * before the switch are held, whether or not the locks are on: the second line, alone when the locks are on. Nothing otherwise.
 */
export function lockdirNotice(state: LockdirState | undefined): LockdirNotice | undefined {
  if (state === undefined) return undefined;
  const lines: string[] = [];
  if (!state.available && state.reason !== undefined) lines.push(LOCKDIR_REASON_TEXT[state.reason]);
  if (state.localLeases) lines.push(LOCAL_LEASES_TEXT);
  if (lines.length === 0) return undefined;
  return { tone: state.available ? 'info' : 'warning', lines, retry: !state.available && state.reason === 'open_failed' };
}

export interface LockdirMark {
  readonly label: string;
  readonly tone: 'neutral' | 'warning';
}

/** The state in a few words for the header of the Resources pane; nothing until the state is known. */
export function lockdirMark(state: LockdirState | undefined): LockdirMark | undefined {
  if (state === undefined) return undefined;
  if (state.available) return { label: state.localLeases ? 'Machine-wide locks on, some leases stay local' : 'Machine-wide locks on', tone: 'neutral' };
  if (state.reason === 'degraded') return { label: 'Machine-wide locks have a fault', tone: 'warning' };
  return { label: state.reason === 'open_failed' ? 'Machine-wide locks off, retrying' : 'Machine-wide locks off', tone: 'warning' };
}
