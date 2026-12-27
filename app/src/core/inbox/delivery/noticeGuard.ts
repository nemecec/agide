import type { TextDelivery } from '../../session/types';
import type { Notice } from './types';

/** Whether the line of a notice may be typed now. A guard that throws refuses. */
export function lineMayGo(notice: Pick<Notice, 'guard'>): boolean {
  if (notice.guard === undefined) return true;
  try { return notice.guard() === undefined; } catch { return false; }
}

/** Takes the booking of a notice whose line is about to start. `undefined`: the line may not start. */
export function bookLine(notice: Pick<Notice, 'reserve'>): ((delivery: TextDelivery) => void) | undefined {
  if (notice.reserve === undefined) return () => undefined;
  try { return notice.reserve(); } catch { return undefined; }
}
