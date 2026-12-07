import { SURFACE_BROWSER_TAB, SURFACE_MOUNT, SURFACE_NOTE, SURFACE_PROFILE_SETUP, SURFACE_SLACK_THREAD } from '../../../core/surfaces/types';
import type { TreeNode } from '../../../core/tree/types';
import { api } from '../../api';

/**
 * What the tree's "New <surface>" does for a surface type other than a Claude session. A `browser-tab` leaf is
 * created by the browser module together with its view (0026 section 1), never as a bare tree entry. A `profile-setup` leaf is made by the setup module and never from here. A `note` leaf is created
 * by `note_create` with its note and a `mount` leaf by `mount_create` after the user's dialog (0044 section 4.4); both answer the
 * leaf in `node`, and `mount_create` answers `cancelled` when the user closes its dialog without a choice.
 */
export async function createSurfaceLeaf(input: { readonly surfaceType: string; readonly title: string; readonly parentId: string | null }): Promise<TreeNode | { readonly error: string } | { readonly cancelled: true }> {
  if (input.surfaceType === SURFACE_PROFILE_SETUP) return { error: 'setup steps are made by the app' };
  if (input.surfaceType === SURFACE_BROWSER_TAB || input.surfaceType === SURFACE_SLACK_THREAD) {
    if (input.parentId === null) return { error: 'browser tabs go inside a folder' };
    const created = await api().invoke<{ leafId: string; node: TreeNode | undefined }>('browser_new_tab', { folderId: input.parentId, url: 'about:blank' });
    if (!created.ok) return { error: created.error.message };
    return created.value.node ?? { error: 'the new tab is not in the tree' };
  }
  if (input.surfaceType === SURFACE_NOTE || input.surfaceType === SURFACE_MOUNT) {
    if (input.parentId === null) return { error: input.surfaceType === SURFACE_NOTE ? 'notes go inside a folder' : 'mounts go inside a folder' };
    const created =
      input.surfaceType === SURFACE_NOTE
        ? await api().invoke<{ node: TreeNode | undefined }>('note_create', { folderId: input.parentId })
        : await api().invoke<{ node: TreeNode | undefined; cancelled?: true }>('mount_create', { parentId: input.parentId });
    if (!created.ok) return { error: created.error.message };
    // The user closed the mount dialog without a choice: nothing was made, and nothing failed.
    if ('cancelled' in created.value && created.value.cancelled === true) return { cancelled: true };
    return created.value.node ?? { error: 'the new leaf is not in the tree' };
  }
  const result = await api().invoke<TreeNode>('ui_create_leaf', {
    title: input.title,
    surfaceType: input.surfaceType,
    surfaceId: crypto.randomUUID(),
    ...(input.parentId === null ? {} : { parentId: input.parentId }),
  });
  return result.ok ? result.value : { error: result.error.message };
}
