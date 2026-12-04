/** The origin of the hook mapper's approval items; the broker holds some of them for the card. */
export const HOOK_APPROVAL_ORIGIN = 'hook:PermissionRequest';

/** An approval item of a request the broker held: the mapper writes `hold` into its payload. */
export function isHeld(payload: unknown): payload is { readonly hold: { readonly expiresAt: string } } {
  if (payload === null || typeof payload !== 'object') return false;
  const hold = (payload as { hold?: unknown }).hold;
  return hold !== null && typeof hold === 'object' && typeof (hold as { expiresAt?: unknown }).expiresAt === 'string';
}

const CLASS_ID = /^[A-Za-z0-9_.:-]{1,80}$/;

/** The action class the app's inspector gave the held call: the record of an ask, else the class the mapper looked up. */
export function heldClassId(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const record = payload as { gate?: { classId?: unknown }; classId?: unknown };
  const value = record.gate?.classId ?? record.classId;
  return typeof value === 'string' && CLASS_ID.test(value) ? value : undefined;
}

/** "Waits 14 more minutes" for the card, or undefined once the wait is over. */
export function waitLeftText(expiresAt: string, now: number): string | undefined {
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left <= 0) return undefined;
  const minutes = Math.floor(left / 60_000);
  const span = minutes < 1 ? 'less than a minute more' : minutes === 1 ? '1 more minute' : `${minutes} more minutes`;
  return `Waits ${span}; then the dialog in the session's terminal decides.`;
}
