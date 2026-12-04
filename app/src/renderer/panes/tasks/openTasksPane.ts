import { api } from '../../api';
import type { LayoutViewState } from '../../layout/useLayoutState';
import { planOpenPane, type Operation } from '../swarm/openSwarmPane';

const TASKS_PANE = 'agide/tasks';

/**
 * The layout patch that shows the tasks pane of a folder, or of every folder: an existing pane for that folder comes to the front of
 * its tab group; otherwise a pane is added next to the main surface.
 */
export function planOpenTasksPane(view: Pick<LayoutViewState, 'layout'>, folderId?: string): Operation[] | undefined {
  return planOpenPane(view, {
    type: TASKS_PANE,
    config: folderId === undefined ? {} : { folderId },
    idPrefix: 'tasks',
    subject: folderId ?? 'all',
    matches: (instance) => instance.config?.['folderId'] === folderId,
  });
}

/** Shows the tasks pane in the window's layout; resolves with a failure message, or undefined. */
export async function openTasksPane(folderId?: string): Promise<string | undefined> {
  const view = await api().invoke<LayoutViewState>('layout_get');
  if (!view.ok) return view.error.message;
  const patch = planOpenTasksPane(view.value, folderId);
  if (patch === undefined) return 'The layout has no place for the tasks pane.';
  const applied = await api().invoke('layout_apply', { layoutId: view.value.layoutId, expectedRevision: view.value.revision, patch });
  return applied.ok ? undefined : applied.error.message;
}
