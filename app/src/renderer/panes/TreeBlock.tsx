import { api } from '../api';
import type { PaneProps } from './paneTypes';
import { TreePane } from './TreePane';
import { useTreeNodes } from './useTreeNodes';

const open = (nodeId: string): void => void api().invoke('ui_focus_node', { nodeId });

/**
 * `agide/tree`: the task tree. Opening a node goes through `ui_focus_node`, which sets `node.current` in the
 * shared context. Each click sends one request, and the tree follows the resulting `ui.focus_node` events without a
 * request of its own, so requests that cross settle on the last one.
 */
export function TreeBlock(_props: PaneProps) {
  const { nodes, loaded } = useTreeNodes();
  return (
    <aside className="tree-pane" data-testid="tree-pane" aria-label="Task tree">
      <TreePane nodes={nodes} loaded={loaded} onOpen={open} />
    </aside>
  );
}
