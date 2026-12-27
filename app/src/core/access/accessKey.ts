import { createHash } from 'node:crypto';
import { accessPathOf, type AccessAction, type AccessRequestRecord, type AccessTarget, type AccessTargetKind } from './types';

/**
 * The dedupe key of the inbox item of a request: session, action and target id, which for a session target is the id of the
 * session the action is about. A mount request ends with the first 16 hex characters of the SHA-256 of its path, so two files
 * of one mount are two items and the path stays out of the key in clear.
 */
export function accessDedupeKey(sessionId: string, action: AccessAction, target: AccessTarget): string {
  const base = `access:${sessionId}:${action}:${target.id}`;
  if (target.kind !== 'mount') return base;
  return `${base}:${createHash('sha256').update(accessPathOf(target)).digest('hex').slice(0, 16)}`;
}

/** Two stored inputs are the same call: the same keys with the same values. */
export function sameStoredInput(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
}

/** Whether a call may join a request whose decision runs: only the same read, which gets the content that is being read. */
export function joinsRunningDecision(request: Pick<AccessRequestRecord, 'action' | 'input'>, input: Readonly<Record<string, unknown>>): boolean {
  return (request.action === 'note.read' || request.action === 'mount.read') && sameStoredInput(request.input, input);
}

/**
 * The text of the refusal of a call whose input differs from the input of the open request it would join. A mount request is
 * for one file; a session request has no more to name than its id.
 */
export function anotherInputText(kind: AccessTargetKind, requestId: string): string {
  const request = kind === 'mount' ? `access request ${requestId} for this file` : `access request ${requestId}`;
  return `${request} is open with another input; wait for its result with access_request_result`;
}

/** The text of the refusal of a call for a target whose earlier request is damaged: the user ends that request with its inbox item. */
export function unreadableRequestText(requestId: string): string {
  return `access request ${requestId} for this target cannot be read; ask again once the user has dismissed its inbox item`;
}
