import {
  dragAndDropFeature,
  hotkeysCoreFeature,
  keyboardDragAndDropFeature,
  renamingFeature,
  selectionFeature,
  syncDataLoaderFeature,
  type ItemInstance,
} from '@headless-tree/core';
import { useTree } from '@headless-tree/react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION, SURFACE_MOUNT, SURFACE_PROFILE_SETUP } from '../../core/surfaces/types';
import { TRUSTED_TITLE_SOURCES, type NodeId, type TreeNode } from '../../core/tree/types';
import { summaryTextOf } from '../../core/summary/summaryText';
import { createTreeFilter } from './tree/filter/treeFilterStore';
import { TreeFilterBar } from './tree/filter/TreeFilterBar';
import { useFilterExpansion } from './tree/filter/useFilterExpansion';
import { visibleChildren } from './tree/filter/visibleChildren';
import { useMounted } from '../dialogs/import/useMounted';
import { api } from '../api';
import { openDialog } from '../dialogs/dialogStore';
import { startNewSession } from '../dialogs/newSession';
import { ContextMenu, type MenuEntry, type MenuState } from './ContextMenu';
import { setAgentsView, useAgentsView } from './agents/agentsStore';
import './agents/agents.css';
import { MountRows } from './mounts/MountRows';
import { AgentRows } from './tree/AgentRows';
import { FolderDecorations } from './tree/FolderDecorations';
import { SwarmFolderDecorations } from './tree/SwarmDecorations';
import { openActivityPane } from './assistant/openActivityPane';
import { openTasksPane } from './tasks/openTasksPane';
import { openFolderInbox } from './tree/inboxMenu';
import { summaryMenuEntries } from './tree/summaryMenu';
import { sealedFolderOf } from '../../core/tree/sealed';
import { useAssistant } from './assistant/assistantStore';
import { assistantMenuEntries } from './tree/assistantMenu';
import { swarmMenuEntries } from './tree/swarmMenu';
import { addMenuTypes } from './tree/addMenu';
import { createSurfaceLeaf } from './tree/createLeaf';
import { deferredFocusFeature } from './tree/deferredFocus';
import { removalPrompt } from './tree/removeConfirm';
import { LeafDecorations } from './tree/leafDecorations';
import { indexTree, isWithin, planTreeMove, ROOT_ID, type TreeIndex } from './treeModel';
import { rowTooltip, surfaceKindOf } from './tree/treeIcon';
import { EmptyState } from '../ui/EmptyState';
import { Icon } from '../ui/Icon';
import { Notice } from '../ui/Notice';
import { ACTION_ICONS, CONTROL_ICONS, PANE_ICONS, SURFACE_ICONS } from '../ui/icons';
import './TreePane.css';

interface SurfaceTypeInfo {
  readonly id: string;
  readonly label: string;
}

const ROOT_ENTRY: TreeNode = { kind: 'folder', id: ROOT_ID, parentId: null, title: '', titleSource: 'unknown', order: 0 };
/** How long after its focus event a move of a node counts as one that the event announced. */
export const MOVE_WAIT_MS = 2000;
const INDENT = 14;
const ROW_INSET = 4;
/** Disclosure slot, icon slot and the two gaps between them and the title. */
const TITLE_OFFSET = 16 + 6 + 16 + 6;
const INTERACTIVE_CONTROLS = 'button, a[href], input, textarea, select, [contenteditable], [role=button], [role=menuitem]';

/** A new node to rename once it shows, and the element that had the focus when the user asked for the node. */
interface RenameRequest {
  readonly id: NodeId;
  readonly focus: Element | null;
}

interface TreePaneProps {
  /** The nodes from `useTreeNodes`. */
  readonly nodes: readonly TreeNode[];
  readonly loaded: boolean;
  /** Called with the node whose surface the window should show: on click and for a new session. */
  readonly onOpen: (nodeId: NodeId) => void;
}

/** Task tree. Every change goes through the command registry; the tree on screen follows `tree.*` events. */
export function TreePane({ nodes, loaded, onOpen }: TreePaneProps) {
  const assistant = useAssistant();
  const index = useMemo(() => indexTree(nodes), [nodes]);
  const mounted = useMounted();
  const [filter] = useState(createTreeFilter);
  const { active, leafIds, folderText, resultCriteria } = useSyncExternalStore(filter.subscribe, filter.snapshot);
  const children = useMemo(() => visibleChildren(index, leafIds, folderText), [index, leafIds, folderText]);
  const expansion = useFilterExpansion(leafIds === null ? null : children, resultCriteria, index);
  useEffect(filter.mount, [filter]);
  useLayoutEffect(() => filter.refresh(), [filter, index]);
  const clearForAction = useCallback(() => {
    if (filter.snapshot().active) flushSync(filter.clear);
  }, [filter]);
  const indexRef = useRef<TreeIndex>(index);
  indexRef.current = index;
  const sealedIn = (id: NodeId): boolean => sealedFolderOf({ get: (nodeId) => indexRef.current.byId.get(nodeId) }, id) !== undefined;

  const [surfaceTypes, setSurfaceTypes] = useState<SurfaceTypeInfo[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingRename = useRef<RenameRequest | null>(null);
  /** The node of the latest `ui.focus_node` event and the tree at that time, until the next tree that holds the node. */
  const pendingFocus = useRef<{ readonly id: NodeId; readonly index: TreeIndex; readonly at: number } | null>(null);
  const { showFinished } = useAgentsView();

  useEffect(() => {
    void api()
      .invoke<{ surfaceTypes: SurfaceTypeInfo[] }>('ui_list_surface_types')
      .then((result) => mounted.current && result.ok && setSurfaceTypes(result.value.surfaceTypes));
  }, [mounted]);

  const attempt = useCallback(async <T,>(command: string, input: unknown): Promise<{ value: T } | undefined> => {
    try {
      const result = await api().invoke<T>(command, input);
      if (result.ok) {
        if (mounted.current) setError(null);
        return { value: result.value };
      }
      if (mounted.current) setError(result.error.message);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'The command failed.');
    }
    return undefined;
  }, [mounted]);

  const run = useCallback(async <T,>(command: string, input: unknown): Promise<T | undefined> => (await attempt<T>(command, input))?.value, [attempt]);

  const renameStart = useRef<{ id: string | null; title: string | undefined }>({ id: null, title: undefined });
  const selecting = useRef(false);
  const tree = useTree<TreeNode>({
    ...expansion,
    rootItemId: ROOT_ID,
    getItemName: (item) => item.getItemData().title,
    isItemFolder: (item) => item.getItemData().kind === 'folder',
    indent: INDENT,
    canReorder: !active,
    canDrag: () => !filter.snapshot().active,
    onPrimaryAction: (item) => { if (!selecting.current) onOpen(item.getId()); },
    dataLoader: {
      getItem: (id) => (id === ROOT_ID ? ROOT_ENTRY : (indexRef.current.byId.get(id) ?? ROOT_ENTRY)),
      getChildren: (id) => [...(children.get(id) ?? [])],
    },
    canDrop: (items, target) =>
      !filter.snapshot().active && items.every((item) => !isWithin(indexRef.current, target.item.getId(), item.getId())),
    onDrop: async (items, target) => {
      if (filter.snapshot().active) return;
      const parentId = target.item.getId() === ROOT_ID ? null : target.item.getId();
      const start = 'insertionIndex' in target ? target.insertionIndex : undefined;
      for (const move of planTreeMove(indexRef.current, items.map((item) => item.getId()), parentId, start)) {
        if ((await attempt('ui_move_node', move)) === undefined) return;
      }
      if (parentId !== null) target.item.expand();
    },
    canRename: () => true,
    onRename: (item, value) => {
      const initial = renameStart.current.title;
      if (value === initial && value !== item.getItemName()) return;
      if (value.trim() && (value.trim() !== item.getItemName() || confirmsTitle(item))) {
        void run('ui_rename_node', { nodeId: item.getId(), title: value });
      }
    },
    features: [
      syncDataLoaderFeature,
      selectionFeature,
      hotkeysCoreFeature,
      dragAndDropFeature,
      keyboardDragAndDropFeature,
      renamingFeature,
      deferredFocusFeature,
    ],
  });

  const renamingId = tree.getState().renamingItem ?? null;
  if (renameStart.current.id !== renamingId) renameStart.current = { id: renamingId, title: renamingId === null ? undefined : tree.getItemInstance(renamingId).getItemName() };

  /** Opens the rename box of a new node, unless the user has since started another rename or gone to an element outside the tree. */
  const startRenaming = useCallback(
    ({ id, focus }: RenameRequest) => {
      const active = document.activeElement;
      const leftTree = active !== null && active !== document.body && active !== focus && !tree.getElement()?.contains(active);
      if (tree.getState().renamingItem || leftTree) return;
      const item = tree.getItemInstance(id);
      item.setFocused();
      item.startRenaming();
    },
    [tree],
  );

  /** A new node starts in rename mode: at once when its `tree.*` event came before the answer, else when the event comes. */
  const renameWhenShown = useCallback(
    (request: RenameRequest) => {
      if (indexRef.current.byId.has(request.id)) startRenaming(request);
      else pendingRename.current = request;
    },
    [startRenaming],
  );

  const expandPath = useCallback((folderId: NodeId | null) => {
    const path: string[] = [];
    for (let id = folderId; id !== null; id = indexRef.current.byId.get(id)?.parentId ?? null) path.push(id);
    tree.applySubStateUpdate('expandedItems', previous => [...new Set([...previous, ...path.reverse().slice(0, 128)])]);
  }, [tree]);

  /** A node that is asked for shows: the folders above it open. */
  const revealNode = useCallback((id: NodeId) => {
    expandPath(indexRef.current.byId.get(id)?.parentId ?? null);
    tree.getItemInstance(id).setFocused();
  }, [tree, expandPath]);

  useLayoutEffect(() => {
    tree.rebuildTree();
    const items = tree.getItems();
    if (!items.some(item => item.isFocused())) items[0]?.setFocused();
    const asked = pendingFocus.current;
    if (asked !== null && asked.index !== index && index.byId.has(asked.id)) {
      pendingFocus.current = null;
      const before = asked.index.byId.get(asked.id);
      const moved = before !== undefined && index.byId.get(asked.id)?.parentId !== before.parentId;
      if (before === undefined || (moved && Date.now() - asked.at < MOVE_WAIT_MS)) revealNode(asked.id);
    }
    const request = pendingRename.current;
    if (request && index.byId.has(request.id)) {
      pendingRename.current = null;
      startRenaming(request);
    }
  }, [tree, index, children, expansion.state.expandedItems, startRenaming, revealNode]);

  useEffect(
    () =>
      api().subscribe((event) => {
        if (event.type !== 'ui.focus_node') return;
        if (filter.snapshot().active && !tree.getItems().some(item => item.getId() === event.nodeId)) clearForAction();
        // The event of a new or moved node can come before the answer that brings the node to its place in the tree.
        pendingFocus.current = { id: event.nodeId, index: indexRef.current, at: Date.now() };
        revealNode(event.nodeId);
        tree.setSelectedItems([event.nodeId]);
      }),
    [tree, filter, clearForAction, revealNode],
  );

  const parentFor = (target: ItemInstance<TreeNode> | null): NodeId | null => {
    if (!target) return null;
    const node = target.getItemData();
    return node.kind === 'folder' ? node.id : node.parentId;
  };

  const create = useCallback(
    async (parentId: NodeId | null, kind: 'folder' | { surfaceType: string; label: string }) => {
      clearForAction();
      pendingRename.current = null;
      const focus = document.activeElement;
      expandPath(parentId);
      const where = parentId === null ? {} : { parentId };
      const title = kind === 'folder' ? 'New folder' : `New ${kind.label.toLowerCase()}`;
      if (kind !== 'folder' && kind.surfaceType === SURFACE_CLAUDE_SESSION && parentId !== null) {
        // The new session opens with its terminal focused, so its leaf does not start in rename mode.
        const session = await startNewSession(parentId, kind.label);
        if ('leafId' in session) {
          setError(null);
          onOpen(session.leafId);
        } else setError(session.error);
        return;
      }
      if (kind === 'folder') {
        const created = await run<TreeNode>('ui_create_folder', { title, ...where });
        if (created) renameWhenShown({ id: created.id, focus });
        return;
      }
      const leaf = await createSurfaceLeaf({ surfaceType: kind.surfaceType, title, parentId });
      if ('cancelled' in leaf) setError(null);
      else if ('error' in leaf) setError(leaf.error);
      else {
        setError(null);
        renameWhenShown({ id: leaf.id, focus });
      }
    },
    [run, onOpen, renameWhenShown, clearForAction, expandPath],
  );

  const remove = useCallback(
    async (item: ItemInstance<TreeNode>) => {
      const prompt = sealedIn(item.getId()) ? undefined : removalPrompt(indexRef.current, item.getId());
      if (prompt !== undefined && !window.confirm(prompt)) return;
      await run('ui_remove_node', { nodeId: item.getId() });
    },
    [run],
  );

  const assistantActions = {
    activity: () => void openActivityPane().then((message) => setError(message ?? null)),
    startFresh: async () => {
      const result = await run<{ leafId: string }>('assistant_restart_fresh', {});
      if (result?.leafId !== undefined) onOpen(result.leafId);
    },
    turnOn: async () => {
      const result = await run<import('../../core/assistant/types').AssistantStateView>('assistant_enable', {});
      if (result?.state.leafId !== undefined) onOpen(result.state.leafId);
    },
    turnOff: () => void run('assistant_disable', {}),
    remove: () => openDialog({ kind: 'assistant-remove' }),
  };

  const openMenu = (event: MouseEvent, target: ItemInstance<TreeNode> | null) => {
    event.preventDefault();
    event.stopPropagation();
    const parentId = parentFor(target);
    const entries: MenuEntry[] = [
      { label: 'New folder', icon: ACTION_ICONS['new-folder'].icon, run: () => void create(parentId, 'folder') },
      { label: 'New task…', icon: ACTION_ICONS['new-task'].icon, run: () => { clearForAction(); openDialog({ kind: 'new-task', parentFolderId: parentId }); } },
      { label: 'New swarm…', icon: ACTION_ICONS['new-swarm'].icon, run: () => { clearForAction(); openDialog({ kind: 'new-swarm', parentFolderId: parentId }); } },
      { label: 'Import sessions…', icon: SURFACE_ICONS.session.icon, run: () => openDialog({ kind: 'import-sessions' }) },
      // A Claude session, a note and a mount belong to a folder: the session's MCP access and the note's and mount's agent scope are that folder.
      ...addMenuTypes(surfaceTypes, parentId).map((type) => ({
        label: type.id === SURFACE_CLAUDE_SESSION ? `New ${type.label}…` : `New ${type.label}`,
        icon: SURFACE_ICONS[type.id === SURFACE_CLAUDE_SESSION ? 'session' : type.id === SURFACE_BROWSER_TAB ? 'browser-tab' : type.id === SURFACE_MOUNT ? 'mount' : 'note'].icon,
        run: () => void create(parentId, { surfaceType: type.id, label: type.label }),
      })),
    ];
    if (target) {
      const node = target.getItemData();
      if (node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION) {
        entries.push({ label: 'Labels…', run: async () => {
          const result = await run<{ opened: true }>('session_labels_open', { nodeId: node.id });
          const current = indexRef.current.byId.get(node.id);
          if (result?.opened && current?.kind === 'leaf' && current.surfaceId === node.surfaceId) {
            openDialog({ kind: 'session-labels', sessionId: node.surfaceId, title: current.title });
          }
        } });
      }
      entries.push(
        ...swarmMenuEntries(target.getItemData(), (message) => setError(message ?? null)),
        ...summaryMenuEntries(target.getItemData()),
        ...(sealedIn(target.getId()) ? assistantMenuEntries(assistant.view, assistantActions) : []),
        ...(target.getItemData().kind === 'folder'
          ? [
              { label: 'Open inbox for this folder', icon: PANE_ICONS.inbox.icon, run: () => void openFolderInbox(target.getId(), target.getItemData().title).then((message) => setError(message ?? null)) },
              { label: 'Open tasks for this folder', icon: ACTION_ICONS['new-task'].icon, run: () => void openTasksPane(target.getId()).then((message) => setError(message ?? null)) },
            ]
          : []),
        { label: 'Open to the side', icon: ACTION_ICONS['open-to-side'].icon, run: () => void run('ui_open_to_side', { nodeId: target.getId() }) },
        { label: 'Rename', icon: ACTION_ICONS.rename.icon, run: () => target.startRenaming() },
        { label: 'Delete', icon: ACTION_ICONS.remove.icon, separated: true, danger: true, run: () => void remove(target) },
      );
    } else {
      entries.push({ label: 'Profile settings…', icon: ACTION_ICONS.settings.icon, run: () => openDialog({ kind: 'settings' }) });
      entries.push({ label: showFinished ? 'Hide finished agents' : 'Show finished agents', run: () => setAgentsView({ showFinished: !showFinished }) });
    }
    setMenu({ x: event.clientX, y: event.clientY, entries });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(INTERACTIVE_CONTROLS)) return;
    if (target !== tree.getElement() && !tree.getItems().some((item) => item.getElement() === target)) return;
    const focused = tree.getItems().find((item) => item.isFocused());
    if (focused) {
      event.preventDefault();
      void remove(focused);
    }
  };

  return (
    <div className="tree-root" onContextMenu={(event) => openMenu(event, null)} onKeyDown={onKeyDown}>
      <TreeFilterBar store={filter} />
      <div {...tree.getContainerProps('Task tree')} className="tree-items">
        {tree.getItems().map((item) => {
          const node = item.getItemData();
          const title = summaryTextOf(item.getItemName(), 4096);
          const folder = node.kind === 'folder';
          const level = item.getItemMeta().level;
          const type = node.kind === 'leaf' ? typeLabel(surfaceTypes, node.surfaceType) : undefined;
          return (
            <Fragment key={item.getId()}>
              <div
                {...item.getProps()}
                onClick={(event) => {
                  selecting.current = event.metaKey || event.ctrlKey || event.shiftKey;
                  try { item.getProps().onClick?.(event); } finally { selecting.current = false; }
                }}
                {...(active && { draggable: false })}
                className="tree-item"
                title={rowTooltip(title, type)}
                aria-label={title}
                data-selected={item.isSelected()}
                data-focused={item.isFocused()}
                data-drop-target={item.isDragTarget()}
                data-kind={node.kind}
                data-expanded={folder ? item.isExpanded() : undefined}
                style={{ paddingLeft: ROW_INSET + level * INDENT }}
                onContextMenu={(event) => {
                  item.setFocused();
                  // The menu gives the focus back to the element that had it, and a rename box is gone once the menu has the focus.
                  if (item.isRenaming()) item.getElement()?.focus();
                  openMenu(event, item);
                }}
                onDoubleClick={() => (folder ? toggle(item) : undefined)}
              >
                <span className="tree-twisty" aria-hidden="true">
                  {folder ? <Icon icon={CONTROL_ICONS.disclosure} size="xs" className="tree-chevron" /> : null}
                </span>
                <Icon icon={SURFACE_ICONS[surfaceKindOf(node, item.isExpanded())].icon} size="md" className="tree-icon" />
                {item.isRenaming() ? (
                  <RenameInput item={item} />
                ) : (
                  <span className="tree-title">{title}</span>
                )}
                {node.kind === 'folder' && <SwarmFolderDecorations folderId={node.id} />}
                {node.kind === 'folder' && <FolderDecorations folderId={node.id} />}
                {node.kind === 'leaf' && <LeafDecorations nodeId={node.id} surfaceType={node.surfaceType} surfaceId={node.surfaceId} />}
              </div>
              {folder && item.isExpanded() && (indexRef.current.childIds.get(node.id)?.length ?? 0) === 0 && (
                <div className="tree-item tree-empty-folder" style={{ paddingLeft: ROW_INSET + (level + 1) * INDENT + TITLE_OFFSET }}>
                  (empty)
                </div>
              )}
              {node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && <AgentRows sessionId={node.surfaceId} level={level} />}
              {node.kind === 'leaf' && node.surfaceType === SURFACE_MOUNT && <MountRows mountId={node.surfaceId} level={level} />}
            </Fragment>
          );
        })}
        <div style={tree.getDragLineStyle()} className="tree-dragline" />
      </div>
      {loaded && nodes.length === 0 && <EmptyState className="tree-empty" icon={SURFACE_ICONS.folder.icon} title="Nothing here yet" help="Right-click to add a folder or a surface." />}
      {error && (
        <Notice className="tree-error" tone="danger">
          {error}
        </Notice>
      )}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

/**
 * Whether Enter on the unchanged title makes it the user's, so that the assistant reads it (0054 section 6.2). The rename box then
 * shows the stored title whole: the tree neither escapes nor cuts it, no character of it draws nothing, and it is no wider than the box.
 */
function confirmsTitle(item: ItemInstance<TreeNode>): boolean {
  const { title, titleSource } = item.getItemData();
  if (TRUSTED_TITLE_SOURCES.includes(titleSource)) return false;
  if (summaryTextOf(title, 4096) !== title) return false;
  const box = item.getElement()?.querySelector('input.tree-rename');
  return box != null && box.scrollWidth <= box.clientWidth;
}

function toggle(item: ItemInstance<TreeNode>): void {
  if (item.isExpanded()) item.collapse();
  else item.expand();
}

function typeLabel(types: readonly SurfaceTypeInfo[], id: string): string {
  // A setup step is made by the app, so the catalog of the add menu does not list it.
  if (id === SURFACE_PROFILE_SETUP) return SURFACE_ICONS.setup.label;
  return types.find((type) => type.id === id)?.label ?? id;
}

function RenameInput({ item }: { item: ItemInstance<TreeNode> }) {
  const props = item.getRenameInputProps();
  return <input {...props} className="tree-rename" aria-label="Rename" />;
}
