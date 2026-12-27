import { useEffect, useRef, useSyncExternalStore } from 'react';

const hosts = new Map<string, Set<symbol>>();
const listeners = new Set<() => void>();
const publish = (): void => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The first visible host places the native view; another host takes over when it leaves. */
export function useViewHost(leafId: string, visible: boolean): boolean | undefined {
  const token = useRef(Symbol());
  useEffect(() => {
    if (!visible) return;
    const group = hosts.get(leafId) ?? new Set<symbol>();
    hosts.set(leafId, group);
    group.add(token.current);
    publish();
    return () => {
      group.delete(token.current);
      if (group.size === 0) hosts.delete(leafId);
      publish();
    };
  }, [leafId, visible]);
  return useSyncExternalStore(subscribe, () => hosts.has(leafId) ? hosts.get(leafId)?.values().next().value === token.current : undefined);
}
