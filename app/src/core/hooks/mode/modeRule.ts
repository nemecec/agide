import { MODE_RANK, type PermissionMode } from '../../session/types';

/** What the app does with a mode a session reported (0043 section 4.3). */
export interface ModeDecision {
  /** The reported mode becomes the stored mode of the next launch: never above the launch mode's rank. */
  readonly store: boolean;
  /** The session reports a mode looser than the one it was launched with; the header shows it and offers to keep it. */
  readonly looser: boolean;
  /** A `bypassPermissions` that the launch did not have raises an alert. */
  readonly alert: boolean;
}

const isMode = (value: unknown): value is PermissionMode => typeof value === 'string' && Object.hasOwn(MODE_RANK, value);

/** `permission_mode` of a hook payload, when it names a mode of the app; any other value is ignored. */
export function reportedModeOf(payload: Readonly<Record<string, unknown>>): PermissionMode | undefined {
  const value = payload['permission_mode'];
  return isMode(value) ? value : undefined;
}

export function decideMode(reported: PermissionMode, launchMode: PermissionMode): ModeDecision {
  const looser = MODE_RANK[reported] > MODE_RANK[launchMode];
  return { store: !looser, looser, alert: reported === 'bypassPermissions' && launchMode !== 'bypassPermissions' };
}
