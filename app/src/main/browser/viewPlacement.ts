import type { Bounds } from '../../core/surfaces/types';

/** The size a view has while it sits in the hidden window: large enough that the page lays out as in a normal tab. */
export const PARKED_BOUNDS: Bounds = { x: 0, y: 0, width: 1024, height: 768 };

/** CSS pixel bounds of a surface slot as native view bounds: scaled by the window zoom, rounded, at least one pixel in size. */
export function nativeBounds(bounds: Bounds, zoomFactor: number): Bounds {
  return {
    x: Math.round(bounds.x * zoomFactor),
    y: Math.round(bounds.y * zoomFactor),
    width: Math.max(1, Math.round(bounds.width * zoomFactor)),
    height: Math.max(1, Math.round(bounds.height * zoomFactor)),
  };
}

export interface EvictionCandidate {
  readonly leafId: string;
  readonly placed: boolean;
  readonly lastUsed: number;
  /** The sign-in window of the tab, which goes with it. */
  readonly popup?: object | undefined;
}

/** The view to destroy when the live limit is reached: the longest unused one that no surface shows, one with an open sign-in window last. Shown views stay. */
export function pickEvictionVictim(entries: readonly EvictionCandidate[], limit: number): string | undefined {
  if (entries.length < limit) return undefined;
  const parked = entries.filter((entry) => !entry.placed).sort((a, b) => Number(a.popup !== undefined) - Number(b.popup !== undefined) || a.lastUsed - b.lastUsed);
  return parked[0]?.leafId;
}

/** `loadURL` rejects with ERR_ABORTED when a redirect or a newer navigation replaces the load; that is not a failure. */
export function isAbortedLoad(error: unknown): boolean {
  return /ERR_ABORTED/.test(String(error));
}

/** The reason of a failed `loadURL` without the address that Electron adds: after a redirect it is one that nobody asked for, with the values in its query. */
export function loadFailure(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/ loading '.*$/s, '');
}
