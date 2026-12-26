import { useEffect, useState } from 'react';
import { isHeld } from '../../../core/hooks/approvals/heldItem';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { api } from '../../api';
import { isLaunch } from '../inbox/appLine';
import { callCommand } from '../notes/commandCall';

export function openLaunchesOf(items: readonly ItemRow[], sessionId: string): ItemRow[] {
  return items.filter(item => item.sessionId === sessionId && item.state !== 'done' && isHeld(item.payload) && isLaunch(item))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
export function useOpenLaunches(sessionId: string): readonly ItemRow[] {
  const [items, setItems] = useState<readonly ItemRow[]>([]);
  useEffect(() => {
    let latest = 0;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const mine = ++latest;
      const answer = await callCommand<{ items: ItemRow[] }>('inbox_list', { kinds: ['approval'], sources: ['hook'], sessionId, limit: 200 });
      if (!live || mine !== latest || !answer.ok) return;
      setItems(openLaunchesOf(Array.isArray(answer.value?.items) ? answer.value.items : [], sessionId));
    };
    setItems([]);
    void load();
    const off = api().subscribe(event => {
      if (event.type !== 'inbox.item_changed') return;
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 30);
    });
    return () => { live = false; clearTimeout(timer); off(); };
  }, [sessionId]);
  return items;
}
