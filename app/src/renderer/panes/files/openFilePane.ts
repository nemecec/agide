import type { FileRootRef } from '../../../core/files/types';
import { openRequestedPane } from '../paneOpenRequests';
import type { LayoutViewState } from '../../layout/useLayoutState';
import { planOpenPane, type Operation } from '../swarm/openSwarmPane';

const FILE_PANE = 'agide/file';

const sameRoot = (a: unknown, b: FileRootRef): boolean => {
  const root = a as Partial<FileRootRef> | undefined;
  return b.kind === 'mount' ? root?.kind === 'mount' && root.mountId === b.mountId : root?.kind === 'worktree' && root.swarmId === b.swarmId && root.agent === b.agent;
};

/**
 * The layout patch that shows a file in the file pane: an existing pane for the file comes to the front, a pane for the same
 * root shows the file, otherwise a pane is added next to the main surface. `path` is relative to the root; without it the
 * pane opens on the file browser of the root.
 */
export function planOpenFilePane(view: Pick<LayoutViewState, 'layout'>, root: FileRootRef, path?: string): Operation[] | undefined {
  const config = { root, ...(path === undefined ? {} : { path }) };
  const subject = root.kind === 'mount' ? root.mountId : `${root.swarmId}-${root.agent}`;
  return planOpenPane(view, {
    type: FILE_PANE,
    config,
    idPrefix: 'file',
    subject,
    refreshConfig: true,
    matches: (instance) => sameRoot(instance.config?.['root'], root) && (path === undefined || instance.config?.['path'] === path || instance.config?.['path'] === undefined),
  });
}

/** Shows a file in the window's layout; resolves with a failure message, or undefined. */
export function openFilePane(root: FileRootRef, path?: string): Promise<string | undefined> {
  return openRequestedPane((view) => planOpenFilePane(view, root, path), 'The layout has no place for the file pane.');
}
