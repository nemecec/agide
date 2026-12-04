import { SURFACE_CLAUDE_SESSION } from '../../../core/surfaces/types';
import type { TreeNode } from '../../../core/tree/types';
import { INBOX_KIND_ICONS } from '../../ui/icons';
import type { MenuEntry } from '../ContextMenu';
import { currentSummaryRun, startSummary } from './summaryRuns';

/** The "Summarize" entry of the context menu of a session leaf (0043 section 4.7); no entry for any other node. */
export function summaryMenuEntries(node: TreeNode): MenuEntry[] {
  if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_CLAUDE_SESSION) return [];
  const running = currentSummaryRun(node.surfaceId).running;
  return [{ label: running ? 'Summarizing…' : 'Summarize', icon: INBOX_KIND_ICONS.status.icon, disabled: running, separated: true, run: () => void startSummary(node.surfaceId) }];
}
