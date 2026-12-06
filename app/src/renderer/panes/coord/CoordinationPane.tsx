import { useEffect } from 'react';
import { EmptyState } from '../../ui/EmptyState';
import { PANE_ICONS } from '../../ui/icons';
import { callCommand } from '../notes/commandCall';
import type { PaneProps } from '../paneTypes';

/**
 * The Resources pane (`agide/coord`). This stub asks for the resource list once, so the command path from the pane to the module
 * runs, and shows an empty state whatever the answer is.
 */
export function CoordinationPane(_props: PaneProps) {
  useEffect(() => {
    void callCommand('resource_list');
  }, []);
  return <EmptyState icon={PANE_ICONS.coord.icon} title="Resources" help="Shared resources and messages between agent sessions are not built yet." data-testid="coord-pane" />;
}
