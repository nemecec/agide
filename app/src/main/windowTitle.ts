import type { AppEventBus } from '../core/events/index';
import type { NodeId, TreeNode, TreeService } from '../core/tree/index';
import { buildWindowTitle } from '../core/window/index';

export interface WindowTitleWiring {
  readonly events: Pick<AppEventBus, 'on'>;
  readonly tree: Pick<TreeService, 'get'>;
  /** `<profile name> · Agide`, or `Agide` when the app runs without a profile. */
  readonly base: string;
  readonly setTitle: (title: string) => void;
}

/**
 * Keeps the title of the app window on the focused tree node: `<node> · <parent folder> · <base>`, and the base alone
 * while no node is focused. Only the main process takes part: the node comes from `ui.focus_node` and the titles from
 * the tree. Sets the base at once and calls `setTitle` again only when the text changes. Returns the unsubscribe function.
 */
export function wireWindowTitle({ events, tree, base, setTitle }: WindowTitleWiring): () => void {
  let focusedId: NodeId | undefined;
  let lastTitle: string | undefined;

  const focused = (): [node: TreeNode | undefined, parent: TreeNode | undefined] => {
    const node = focusedId === undefined ? undefined : tree.get(focusedId);
    return [node, node?.parentId ? tree.get(node.parentId) : undefined];
  };

  const refresh = (): void => {
    const [node, parent] = focused();
    const title = buildWindowTitle({ base, node: node && { title: node.title, parentTitle: parent?.title } });
    if (title === lastTitle) return;
    lastTitle = title;
    setTitle(title);
  };

  const unsubscribes = [
    events.on('ui.focus_node', (event) => {
      focusedId = event.nodeId;
      refresh();
    }),
    events.on('tree.node_renamed', (event) => {
      if (focused().some((candidate) => candidate?.id === event.node.id)) refresh();
    }),
    events.on('tree.node_moved', (event) => {
      if (event.node.id === focusedId) refresh();
    }),
    events.on('tree.subtree_removed', () => {
      if (focusedId !== undefined && !tree.get(focusedId)) focusedId = undefined;
      refresh();
    }),
  ];
  refresh();
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
}
