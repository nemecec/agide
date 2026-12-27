// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import { renderHook } from '../../../testing/render';
import { indexTree } from '../../treeModel';
import { useFilterExpansion } from './useFilterExpansion';
it('bounds filter and manual expansion for an old deep chain', async () => {
  const index = indexTree(Array.from({ length: 20000 }, (_, i) => ({ id: String(i), parentId: i ? String(i - 1) : null, kind: 'folder' as const, title: 'old', titleSource: 'unknown' as const, order: 0 })));
  const hook = await renderHook(({ filtered }: { filtered: boolean }) => useFilterExpansion(filtered ? index.childIds : null, filtered ? 'old' : null, index), { filtered: true });
  try {
    expect(hook.current().state.expandedItems, 'filter expansion stops before library recursion becomes unsafe').toHaveLength(128);
    await hook.rerender({ filtered: false });
    await act(async () => hook.current().setExpandedItems([...index.byId.keys()]));
    expect(hook.current().state.expandedItems, 'manual and focus updates share the cap').toHaveLength(128);
    expect(hook.current().state.expandedItems.at(-1), 'the boundary folder stays visible').toBe('127');
  } finally { await hook.unmount(); }
});
