import { describe, expect, it } from 'vitest';
import type { LayoutDocument } from '../../core/blocks/layout';
import { onShowSurface, showSurface, surfaceInstanceIds } from './showSurface';

const layout = {
  instances: {
    main: { type: 'agide/surface-host', config: {}, bindings: { node: { context: 'node.current' } } },
    side: { type: 'agide/surface-host', config: {}, bindings: { node: { context: 'node.secondary' } } },
    fixed: { type: 'agide/surface-host', config: {}, bindings: { node: { value: 'n1' } } },
    inbox: { type: 'agide/inbox', config: {} },
  },
} as unknown as LayoutDocument;

describe('bringing the surface host to the front', () => {
  it('picks only the panes whose node input follows the focused node', () => {
    expect(surfaceInstanceIds(layout), 'the main host only').toEqual(['main']);
  });

  it('tells every listener once, and not after it stopped listening', () => {
    let heard = 0;
    const stop = onShowSurface(() => (heard += 1));
    showSurface();
    stop();
    showSurface();
    expect(heard, 'one request heard').toBe(1);
  });
});
