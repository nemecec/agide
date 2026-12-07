import { SURFACE_CLAUDE_SESSION, SURFACE_MOUNT, SURFACE_NOTE, SURFACE_PROFILE_SETUP } from '../../../core/surfaces/types';
import type { NodeId } from '../../../core/tree/types';

/** The surface types whose leaf belongs to a folder: a session's MCP access, a note's scope and a mount's agents are scoped to one. */
const FOLDER_ONLY: ReadonlySet<string> = new Set([SURFACE_CLAUDE_SESSION, SURFACE_NOTE, SURFACE_MOUNT]);

/** The surface types the app creates itself. The user never adds one from a menu. */
const APP_ONLY: ReadonlySet<string> = new Set([SURFACE_PROFILE_SETUP]);

/** The surface types the tree's add menu offers at `parentId`; `null` is the root, where only a folder-less type is offered. */
export function addMenuTypes<T extends { readonly id: string }>(types: readonly T[], parentId: NodeId | null): T[] {
  return types.filter((type) => !APP_ONLY.has(type.id) && (parentId !== null || !FOLDER_ONLY.has(type.id)));
}
