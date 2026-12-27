import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Mount } from '../../../core/mounts/types';
import { api } from '../../api';
import { getMount } from './mountApi';

/** A mount's state, kept current from the mount events (`mount.tier_changed` carries the count, so it reloads too). Only the newest read counts. */
export function useMount(mountId: string): Mount | undefined {
  const [mount, setMount] = useState<Mount>();
  useEffect(() => {
    let live = true;
    let ticket = 0;
    const load = (): void => {
      const mine = ++ticket;
      void getMount(mountId).then((result) => {
        if (live && mine === ticket && result.ok) setMount(result.value);
      });
    };
    load();
    const off = api().subscribe((event) => {
      if ('mountId' in event && event.mountId === mountId && (event.type === 'mount.settings_changed' || event.type === 'mount.state_changed' || event.type === 'mount.tier_changed')) load();
    });
    return () => {
      live = false;
      off();
    };
  }, [mountId]);
  return mount;
}

/** The file of each mount that the user picked in the rows; the file view of the mount's leaf shows it. */
const selection = new Map<string, string>();
const listeners = new Set<() => void>();

export function selectMountPath(mountId: string, path: string): void {
  if (selection.get(mountId) === path) return;
  selection.set(mountId, path);
  for (const listener of [...listeners]) listener();
}

export function useMountSelection(mountId: string): string | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => selection.get(mountId),
  );
}

/** Forgets the picked files; for tests. */
export function resetMountSelection(): void {
  selection.clear();
}
