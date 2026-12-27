import { useMemo, useRef, useState, type SetStateAction } from 'react';
import { ROOT_ID, type TreeIndex } from '../../treeModel';

export function useFilterExpansion(matches: TreeIndex['childIds'] | null, criteria: string | null, index: TreeIndex) {
  const expandable = useMemo(() => {
    const ids = new Set<string>();
    let level = [...(index.childIds.get(ROOT_ID) ?? [])];
    for (let depth = 1; depth <= 128 && level.length; depth++) {
      const next: string[] = [];
      for (const id of level) {
        if (ids.has(id)) continue;
        ids.add(id);
        next.push(...(index.childIds.get(id) ?? []));
      }
      level = next;
    }
    return ids;
  }, [index]);
  const [preferred, setPreferred] = useState<string[]>([]);
  const [manual, setManual] = useState<{ criteria: string; collapsed: Set<string> }>();
  if (manual && manual.criteria !== criteria) setManual(undefined);
  const expandedItems = useMemo(() => {
    if (!matches) return preferred.filter(id => expandable.has(id));
    const expanded = new Set(preferred);
    for (const id of matches.keys()) {
      if (id !== ROOT_ID && !manual?.collapsed.has(id)) expanded.add(id);
    }
    return [...expanded].filter(id => expandable.has(id));
  }, [matches, manual, preferred, expandable]);
  const shown = useRef(expandedItems);
  shown.current = expandedItems;

  function setExpandedItems(update: SetStateAction<string[]>) {
    const before = shown.current;
    const after = typeof update === 'function' ? update(before) : update;
    shown.current = after;
    if (criteria === null) { setPreferred(after); return; }
    const wasExpanded = new Set(before);
    const isExpanded = new Set(after);
    const opened = after.filter(id => !wasExpanded.has(id));
    const closed = new Set(before.filter(id => !isExpanded.has(id)));
    setManual(previous => {
      const collapsed = new Set(previous?.collapsed);
      for (const id of opened) collapsed.delete(id);
      for (const id of closed) collapsed.add(id);
      return { criteria, collapsed };
    });
    setPreferred(old => [...new Set([...old.filter(id => !closed.has(id)), ...opened])]);
  }
  return { state: { expandedItems }, setExpandedItems };
}
