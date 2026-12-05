import type { PermissionSummary } from './types';

/**
 * The rules of the approval that need no Node module: the order of dotted versions and the permissions a newer version adds. Kept
 * apart from `manifestRules.ts`, which needs `node:crypto`, so the installers and the window use the same functions.
 */

/** Numeric comparison of dotted integers; a missing part is zero. Negative when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export type AddedKind = 'permission' | 'optional_permission' | 'host' | 'content_script';

export interface AddedPermission {
  readonly kind: AddedKind;
  readonly value: string;
}

/** The key that a tick in the approval carries: the kind, a colon and the value. */
export const permissionKey = (added: AddedPermission): string => `${added.kind}:${added.value}`;

/** What `next` asks for that `previous` did not: required, optional and host permissions and content script matches. */
export function addedPermissions(previous: PermissionSummary, next: PermissionSummary): AddedPermission[] {
  const added: AddedPermission[] = [];
  const before = new Set(previous.permissions);
  const beforeAny = new Set([...previous.permissions, ...previous.optionalPermissions]);
  const beforeHosts = new Set(previous.hostPermissions);
  const beforeScripts = new Set(previous.contentScriptMatches);
  for (const value of next.permissions) if (!before.has(value)) added.push({ kind: 'permission', value });
  for (const value of next.optionalPermissions) if (!beforeAny.has(value)) added.push({ kind: 'optional_permission', value });
  for (const value of next.hostPermissions) if (!beforeHosts.has(value)) added.push({ kind: 'host', value });
  for (const value of next.contentScriptMatches) if (!beforeScripts.has(value)) added.push({ kind: 'content_script', value });
  return added;
}
