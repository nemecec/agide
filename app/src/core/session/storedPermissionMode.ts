import { MODE_ORDER } from '../permissions/modes';
import type { DamagedRows } from '../store/DamagedRows';
import type { PermissionMode } from './types';

/** What a stored mode that this version does not know reads as: the strictest mode. */
export const UNKNOWN_MODE_READS_AS: PermissionMode = 'plan';

export function storedPermissionMode(value: string, id: string, damaged: DamagedRows): PermissionMode {
  const mode = MODE_ORDER.find((known) => known === value);
  if (mode !== undefined) return mode;
  damaged.name(id);
  return UNKNOWN_MODE_READS_AS;
}
