/** The origin of the hook mapper's approval items; the broker holds some of them for the card. */
export const HOOK_APPROVAL_ORIGIN = 'hook:PermissionRequest';

/** An approval item of a request the broker held: the mapper writes `hold` into its payload. */
export function isHeld(payload: unknown): payload is { readonly hold: { readonly expiresAt: string } } {
  if (payload === null || typeof payload !== 'object') return false;
  const hold = (payload as { hold?: unknown }).hold;
  return hold !== null && typeof hold === 'object' && typeof (hold as { expiresAt?: unknown }).expiresAt === 'string';
}

/** The dedupe key of an approval item. A held request adds a part of its own, so that its card answers no other request. */
export const approvalKey = (sessionId: string, requestHash: string, own?: string): string => `perm:${sessionId}:${requestHash}${own === undefined ? '' : `:${own}`}`;

const CLASS_ID = /^[A-Za-z0-9_.:-]{1,80}$/;

/** The action class the app's inspector gave the held call: the record of an ask, else the class the mapper looked up. */
export function heldClassId(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const record = payload as { gate?: { classId?: unknown }; classId?: unknown };
  const value = record.gate?.classId ?? record.classId;
  return typeof value === 'string' && CLASS_ID.test(value) ? value : undefined;
}

/** Only a card approval starts a launch. */
export const LAUNCH_CLASS = 'assistant.launch';

/** The time left for a card answer, or undefined once the wait is over. */
export function waitLeftText(expiresAt: string, now: number, classId?: string): string | undefined {
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left) || left <= 0) return undefined;
  const minutes = Math.floor(left / 60_000);
  const span = minutes < 1 ? 'less than a minute more' : minutes === 1 ? '1 more minute' : `${minutes} more minutes`;
  return `Waits ${span}; ${classId === LAUNCH_CLASS ? 'then ask the assistant again.' : "then the dialog in the session's terminal decides."}`;
}

const REVISION = /^[0-9a-f]{64}$/;

/** The revision of what the app wrote on the card of a held request (`cardRevision`); undefined for a card with the agent's text. */
export function cardRevisionOf(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const line = (payload as { appLine?: unknown }).appLine;
  const value = line !== null && typeof line === 'object' ? (line as { revision?: unknown }).revision : undefined;
  return typeof value === 'string' && REVISION.test(value) ? value : undefined;
}
