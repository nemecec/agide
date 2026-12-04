import { createHash } from 'node:crypto';
import { accessPathOf, type AccessAction, type AccessTarget } from './types';

/**
 * The dedupe key of the inbox item of a request. A mount request ends with the first 16 hex characters of the SHA-256 of
 * its path, so two files of one mount are two items and the path stays out of the key in clear.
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
