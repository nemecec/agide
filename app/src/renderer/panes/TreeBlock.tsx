import { openNode } from './openNode';
import { openSurface } from './openSurface';
import type { PaneProps } from './paneTypes';
import { TreePane } from './TreePane';
import { useTreeNodes } from './useTreeNodes';


/**
 * `agide/tree`: the task tree. Opening a node goes through `ui_focus_node`, which sets `node.current` in the
 * shared context. Each click sends one request, and the tree follows the resulting `ui.focus_node` events without a
 * request of its own, so requests that cross settle on the last one.
 */
export function TreeBlock(_props: PaneProps) {
  const { nodes, loaded } = useTreeNodes();
  const open = (nodeId: string): void => { void (nodes.find(node => node.id === nodeId)?.kind === 'leaf' ? openSurface(nodeId) : openNode(nodeId)); };
  return (
    <aside className="tree-pane" data-testid="tree-pane" aria-label="Task tree">
      <TreePane nodes={nodes} loaded={loaded} onOpen={open} />
    </aside>
  );
}
