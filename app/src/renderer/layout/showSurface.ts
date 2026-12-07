import type { LayoutDocument } from '../../core/blocks/layout';

/**
 * A request, from a pane that is not the surface host, to bring the surface host to the front after it focused a node. The
 * layout host answers it: in a layout where the inbox and the surface host are tabs of one group, a focused node would
 * otherwise change in the background.
 */
const listeners = new Set<() => void>();

export const onShowSurface = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const showSurface = (): void => {
  for (const listener of [...listeners]) listener();
};

/** The panes of a layout whose `node` input follows the focused node: the surface hosts of the main area. */
export const surfaceInstanceIds = (layout: LayoutDocument): string[] =>
  Object.entries(layout.instances)
    .filter(([, instance]) => {
      const binding = instance.bindings?.['node'];
      return binding !== undefined && 'context' in binding && binding.context === 'node.current';
    })
    .map(([id]) => id);
