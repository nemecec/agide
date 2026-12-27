import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import type { DockviewApi } from 'dockview-react';
import type { LayoutDocument } from '../../../core/blocks/layout';
import { ITEM_STATES, type ItemKind, type ItemSource, type ItemState, type Urgency } from '../../../core/inbox/types';
import { BUILTIN_VIEWS, type InboxView, type ItemRow } from '../../../core/inbox/viewTypes';
import { api } from '../../api';
import type { TreeNode } from '../../../core/tree/types';
import { openAllInbox, withFolderInboxTitles } from '../tree/inboxMenu';

/** The fields of `inbox_list` that a view sets. No states means every state. */
export interface InboxListQuery {
  readonly states?: readonly ItemState[];
  readonly kinds?: readonly ItemKind[];
  readonly minUrgency?: Urgency;
  readonly sources?: readonly ItemSource[];
  readonly text?: string;
  readonly folderId?: string;
}

interface InboxPage {
  readonly items: ItemRow[];
  readonly unread: number;
  readonly hasMore?: boolean;
}

/**
 * The items of one query and the unread count, refreshed on every inbox event. One load runs at a time: a change
 * during a load leads to one more after it, so the last change always has a load that began after it. Each page repeats
 * the items that wait for an answer. Another view begins at its first page, also when it asks the same query.
 */
export function useInbox(query: InboxListQuery, viewId = ''): { items: ItemRow[]; unread: number; loaded: boolean; settled: boolean; error: boolean; hasMore: boolean; loadMore: () => void; refresh: () => void } {
  const filter = JSON.stringify(query);
  const key = JSON.stringify([viewId, filter]);
  const [shown, setShown] = useState<{ key: string; items: ItemRow[] }>({ key, items: [] });
  const [page, setPage] = useState({ key, count: 1 });
  const [hasMore, setHasMore] = useState(false);
  const [unread, setUnread] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const [error, setError] = useState(false);
  /** The pages read since the last change. A change replaces the object, so a load can tell that it was overtaken. */
  const pages = useRef<{ key: string; rows: ItemRow[][] }>({ key, rows: [] });
  const changed = useRef<() => void>(() => undefined);

  if (page.key !== key) setPage({ key, count: 1 });
  const count = page.key === key ? page.count : 1;
  const loadMore = useCallback(() => setPage({ key, count: count + 1 }), [key, count]);

  useEffect(() => {
    const wanted = JSON.parse(filter) as InboxListQuery;
    let live = true;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (pages.current.key !== key) pages.current = { key, rows: [] };
    setError(false);

    const load = async (): Promise<void> => {
      running = true;
      const mine = pages.current;
      let result;
      do {
        const offset = mine.rows.length * 200;
        result = await api().invoke<InboxPage>('inbox_list', { ...wanted, states: wanted.states ?? [...ITEM_STATES], limit: 200, ...(offset === 0 ? {} : { offset }) }).catch(() => undefined);
        if (!live) return;
        if (!result?.ok) break;
        mine.rows.push(result.value.items);
      } while (result.value.hasMore && mine.rows.length < count);
      running = false;
      const overtaken = mine !== pages.current;
      setError(!result?.ok);
      if (result?.ok) {
        const read = mine.rows.flat();
        // Pages read around a change can miss a row that moved between them, so the rows shown before stay until the next load.
        const partial = overtaken && mine.rows.length > 1;
        setShown((seen) => ({ key, items: [...new Map([...(partial && seen.key === key ? seen.items : []), ...read].map((item) => [item.id, item])).values()] }));
        setHasMore(result.value.hasMore === true);
        setUnread(result.value.unread);
        setLoaded(true);
        if (!overtaken) setAnswered(`${key}:${count}`);
      }
      if (overtaken) schedule();
    };
    const schedule = (): void => {
      if (running) return;
      timer ??= setTimeout(() => {
        timer = undefined;
        void load();
      }, 30);
    };
    changed.current = () => {
      pages.current = { key, rows: [] };
      setAnswered(undefined);
      schedule();
    };

    void load();
    const off = api().subscribe((event) => {
      // An ask event also changes the item: the ask service copies the delivery into the item's payload.
      if (event.type === 'inbox.item_changed' || event.type === 'inbox.ask_changed') changed.current();
      // A move or a removal in the tree changes which items a folder holds, and no inbox event reports it.
      else if (event.type === 'tree.node_moved' || event.type === 'tree.subtree_removed') changed.current();
      else if (event.type === 'inbox.unread_changed') {
        // The event counts the whole profile, a folder has a count of its own.
        if (wanted.folderId === undefined) setUnread(event.count);
        else changed.current();
      }
    });
    return () => {
      live = false;
      clearTimeout(timer);
      off();
    };
  }, [key, filter, count]);

  const refresh = useCallback(() => changed.current(), []);
  /** `settled` is true once the items are the answer to the current query, not to the one before it. */
  return { items: shown.items, unread, loaded, settled: !error && answered === `${key}:${count}`, error, hasMore, loadMore, refresh };
}

/** The built-in views and the saved ones. The built-in views show at once; the saved ones follow the first answer. */
export function useInboxViews(): { views: InboxView[]; loaded: boolean } {
  const [views, setViews] = useState<InboxView[]>([...BUILTIN_VIEWS]);
  const [loaded, setLoaded] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    const result = await api().invoke<InboxView[]>('inbox_views_list', {});
    if (mine !== latest.current || !result.ok || !Array.isArray(result.value)) return;
    setViews(result.value);
    setLoaded(true);
  }, []);

  useEffect(() => {
    void load();
    const off = api().subscribe((event) => {
      // A saved view goes with its folder, which no views event reports.
      if (event.type === 'inbox.views_changed' || event.type === 'tree.subtree_removed') void load();
    });
    return () => {
      latest.current += 1;
      off();
    };
  }, [load]);

  return { views, loaded };
}

/** What a pane tells the layout about itself, so a notification click can find the pane whose list holds the item. */
export interface InboxPaneHandle {
  has(itemId: string): boolean;
}

const INBOX_PANE_TYPE = 'agide/inbox';
const panes = new Map<string, InboxPaneHandle>();

export function registerInboxPane(instanceId: string, handle: InboxPaneHandle): () => void {
  panes.set(instanceId, handle);
  return () => {
    if (panes.get(instanceId) === handle) panes.delete(instanceId);
  };
}

/**
 * The pane that opens an item (0043 section 4.6): the first inbox pane in layout order whose list holds it, else the
 * first pane that is not scoped to a folder. A pane scoped to another folder cannot show the item, so with neither the
 * caller adds a pane on All.
 */
export function pickInboxInstance(
  instances: Readonly<Record<string, { readonly type: string; readonly config: Readonly<Record<string, unknown>> }>>,
  itemId: string,
  registered: ReadonlyMap<string, InboxPaneHandle> = panes,
): string | undefined {
  const ids = Object.keys(instances).filter((id) => instances[id]?.type === INBOX_PANE_TYPE);
  return ids.find((id) => registered.get(id)?.has(itemId)) ?? ids.find((id) => typeof instances[id]?.config['folderId'] !== 'string');
}

export interface OpenRequest {
  readonly instanceId: string;
  readonly itemId: string;
}
let request: OpenRequest | undefined;
const requestListeners = new Set<() => void>();

/** Asks the pane of the instance to select the item once it shows it. */
export function requestOpenItem(instanceId: string, itemId: string): void {
  request = { instanceId, itemId };
  for (const listener of requestListeners) listener();
}

const subscribeRequests = (listener: () => void): (() => void) => {
  requestListeners.add(listener);
  return () => void requestListeners.delete(listener);
};

/** The open request that is waiting for this pane, if any. The same object is returned until it is completed. */
export function useOpenRequest(instanceId: string): OpenRequest | undefined {
  const current = useSyncExternalStore(subscribeRequests, () => request);
  return current?.instanceId === instanceId ? current : undefined;
}

/** Marks the request as taken by its pane. */
export function completeOpenRequest(taken: OpenRequest): void {
  if (request === taken) request = undefined;
  for (const listener of requestListeners) listener();
}

/**
 * The layout host follows `ui.inbox_open_item`: it picks the pane, brings its tab to the front and leaves the item to
 * the pane, which switches to a view that holds it when its own does not. A layout in which no inbox pane can show the
 * item (none, or only panes scoped to other folders) gets a pane on All first.
 */
export function useOpenInboxItem(dock: MutableRefObject<DockviewApi | null>, layout: LayoutDocument | undefined): void {
  useEffect(
    () =>
      api().subscribe((event) => {
        if (event.type !== 'ui.inbox_open_item' || layout === undefined) return;
        const itemId = event.itemId;
        const instanceId = pickInboxInstance(layout.instances, itemId);
        if (instanceId !== undefined) {
          requestOpenItem(instanceId, itemId);
          dock.current?.getPanel(instanceId)?.api.setActive();
          return;
        }
        void openAllInbox().then((opened) => {
          if ('instanceId' in opened) requestOpenItem(opened.instanceId, itemId);
        });
      }),
    [dock, layout],
  );
}

/**
 * The layout with the tab titles of folder inbox panes derived from the tree: the names come from `ui_list_tree` and
 * from `tree.node_renamed`, and nothing is written to the layout. Only the layout that is on screen follows a rename.
 */
export function useFolderInboxTitles(layout: LayoutDocument | undefined): LayoutDocument | undefined {
  const [names, setNames] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => {
    let live = true;
    void api()
      .invoke<{ nodes: TreeNode[] }>('ui_list_tree')
      .then((result) => {
        if (!live || !result.ok) return;
        const folders = Object.fromEntries(result.value.nodes.filter((node) => node.kind === 'folder').map((node) => [node.id, node.title]));
        setNames((seen) => ({ ...folders, ...seen }));
      });
    const off = api().subscribe((event) => {
      if (event.type === 'tree.node_renamed' && event.node.kind === 'folder') {
        const { id, title } = event.node;
        setNames((seen) => ({ ...seen, [id]: title }));
      }
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  return useMemo(() => (layout === undefined ? undefined : withFolderInboxTitles(layout, names)), [layout, names]);
}

let summaryVersion = 0;
const summaryListeners = new Set<() => void>();
const subscribeSummary = (listener: () => void): (() => void) => {
  summaryListeners.add(listener);
  return () => void summaryListeners.delete(listener);
};

/** The summary editor calls this after it saved, so every pane loads its cards' context again. */
export function announceProjectSummarySaved(): void {
  summaryVersion += 1;
  for (const listener of summaryListeners) listener();
}

/** Changes whenever a project summary was saved; a pane refreshes its card's context without replacing its editors. */
export const useProjectSummaryVersion = (): number => useSyncExternalStore(subscribeSummary, () => summaryVersion);
