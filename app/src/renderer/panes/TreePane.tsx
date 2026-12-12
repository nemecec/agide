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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION, SURFACE_MOUNT, SURFACE_PROFILE_SETUP } from '../../core/surfaces/types';
import type { NodeId, TreeNode } from '../../core/tree/types';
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
import { openTasksPane } from './tasks/openTasksPane';
import { openFolderInbox } from './tree/inboxMenu';
import { summaryMenuEntries } from './tree/summaryMenu';
import { swarmMenuEntries } from './tree/swarmMenu';
import { addMenuTypes } from './tree/addMenu';
import { createSurfaceLeaf } from './tree/createLeaf';
import { deferredFocusFeature } from './tree/deferredFocus';
import { removalPrompt } from './tree/removeConfirm';
import { LeafDecorations } from './tree/leafDecorations';
import { indexTree, isWithin, ROOT_ID, type TreeIndex } from './treeModel';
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

const ROOT_ENTRY: TreeNode = { kind: 'folder', id: ROOT_ID, parentId: null, title: '', order: 0 };
const INDENT = 14;
const ROW_INSET = 4;
/** Disclosure slot, icon slot and the two gaps between them and the title. */
const TITLE_OFFSET = 16 + 6 + 16 + 6;

/** A new node to rename once it shows, and the element that had the focus when the user asked for the node. */
interface RenameRequest {
  readonly id: NodeId;
  readonly focus: Element | null;
}

interface TreePaneProps {
  /** The nodes from `useTreeNodes`. */
  readonly nodes: readonly TreeNode[];
  readonly loaded: boolean;
  /** Called with the node whose surface the window should show: on click, on `ui.focus_node` and for a new session. */
  readonly onOpen: (nodeId: NodeId) => void;
}

/** Task tree. Every change goes through the command registry; the tree on screen follows `tree.*` events. */
export function TreePane({ nodes, loaded, onOpen }: TreePaneProps) {
  const index = useMemo(() => indexTree(nodes), [nodes]);
  const indexRef = useRef<TreeIndex>(index);
  indexRef.current = index;

  const [surfaceTypes, setSurfaceTypes] = useState<SurfaceTypeInfo[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingRename = useRef<RenameRequest | null>(null);
  const { showFinished } = useAgentsView();

  useEffect(() => {
    void api()
      .invoke<{ surfaceTypes: SurfaceTypeInfo[] }>('ui_list_surface_types')
      .then((result) => result.ok && setSurfaceTypes(result.value.surfaceTypes));
  }, []);

  const run = useCallback(async <T,>(command: string, input: unknown): Promise<T | undefined> => {
    const result = await api().invoke<T>(command, input);
    if (result.ok) {
      setError(null);
      return result.value;
    }
    setError(result.error.message);
    return undefined;
  }, []);

  const tree = useTree<TreeNode>({
    rootItemId: ROOT_ID,
    getItemName: (item) => item.getItemData().title,
    isItemFolder: (item) => item.getItemData().kind === 'folder',
    indent: INDENT,
    canReorder: true,
    onPrimaryAction: (item) => onOpen(item.getId()),
    dataLoader: {
      getItem: (id) => (id === ROOT_ID ? ROOT_ENTRY : (indexRef.current.byId.get(id) ?? ROOT_ENTRY)),
      getChildren: (id) => [...(indexRef.current.childIds.get(id) ?? [])],
    },
    canDrop: (items, target) =>
      items.every((item) => !isWithin(indexRef.current, target.item.getId(), item.getId())),
    onDrop: async (items, target) => {
      const parentId = target.item.getId() === ROOT_ID ? null : target.item.getId();
      const start = 'insertionIndex' in target ? target.insertionIndex : undefined;
      let offset = 0;
      for (const item of items) {
        await run('ui_move_node', {
          nodeId: item.getId(),
          parentId,
          ...(start === undefined ? {} : { index: start + offset }),
        });
        offset += 1;
      }
      if (parentId !== null) target.item.expand();
    },
    canRename: () => true,
    onRename: (item, value) => {
      if (value.trim() && value.trim() !== item.getItemData().title) {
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

  useEffect(() => {
    tree.rebuildTree();
    const request = pendingRename.current;
    if (request && index.byId.has(request.id)) {
      pendingRename.current = null;
      startRenaming(request);
    }
  }, [tree, index, startRenaming]);

  useEffect(
    () =>
      api().subscribe((event) => {
        if (event.type !== 'ui.focus_node') return;
        // A node that is asked for shows: the folders above it open.
        for (let parent = indexRef.current.byId.get(event.nodeId)?.parentId; parent; parent = indexRef.current.byId.get(parent)?.parentId) tree.getItemInstance(parent).expand();
        const item = tree.getItemInstance(event.nodeId);
        item.setFocused();
        tree.setSelectedItems([event.nodeId]);
        onOpen(event.nodeId);
      }),
    [tree, onOpen],
  );

  const parentFor = (target: ItemInstance<TreeNode> | null): NodeId | null => {
    if (!target) return null;
    const node = target.getItemData();
    return node.kind === 'folder' ? node.id : node.parentId;
  };

  const create = useCallback(
    async (parentId: NodeId | null, kind: 'folder' | { surfaceType: string; label: string }) => {
      pendingRename.current = null;
      const focus = document.activeElement;
      if (parentId) tree.getItemInstance(parentId).expand();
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
    [run, tree, onOpen, renameWhenShown],
  );

  const remove = useCallback(
    async (item: ItemInstance<TreeNode>) => {
      const prompt = removalPrompt(indexRef.current, item.getId());
      if (prompt !== undefined && !window.confirm(prompt)) return;
      await run('ui_remove_node', { nodeId: item.getId() });
    },
    [run],
  );

  const openMenu = (event: MouseEvent, target: ItemInstance<TreeNode> | null) => {
    event.preventDefault();
    event.stopPropagation();
    const parentId = parentFor(target);
    const entries: MenuEntry[] = [
      { label: 'New folder', icon: ACTION_ICONS['new-folder'].icon, run: () => void create(parentId, 'folder') },
      { label: 'New task…', icon: ACTION_ICONS['new-task'].icon, run: () => openDialog({ kind: 'new-task', parentFolderId: parentId }) },
      { label: 'New swarm…', icon: ACTION_ICONS['new-swarm'].icon, run: () => openDialog({ kind: 'new-swarm', parentFolderId: parentId }) },
      { label: 'Import sessions…', icon: SURFACE_ICONS.session.icon, run: () => openDialog({ kind: 'import-sessions' }) },
      // A Claude session, a note and a mount belong to a folder: the session's MCP access and the note's and mount's agent scope are that folder.
      ...addMenuTypes(surfaceTypes, parentId).map((type) => ({
        label: type.id === SURFACE_CLAUDE_SESSION ? `New ${type.label}…` : `New ${type.label}`,
        icon: SURFACE_ICONS[type.id === SURFACE_CLAUDE_SESSION ? 'session' : type.id === SURFACE_BROWSER_TAB ? 'browser-tab' : type.id === SURFACE_MOUNT ? 'mount' : 'note'].icon,
        run: () => void create(parentId, { surfaceType: type.id, label: type.label }),
      })),
    ];
    if (target) {
      entries.push(
        ...swarmMenuEntries(target.getItemData()),
        ...summaryMenuEntries(target.getItemData()),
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
    if (event.target instanceof HTMLInputElement) return;
    const focused = tree.getItems().find((item) => item.isFocused());
    if (focused) {
      event.preventDefault();
      void remove(focused);
    }
  };

  return (
    <div className="tree-root" onContextMenu={(event) => openMenu(event, null)} onKeyDown={onKeyDown}>
      <div {...tree.getContainerProps('Task tree')} className="tree-items">
        {tree.getItems().map((item) => {
          const node = item.getItemData();
          const folder = node.kind === 'folder';
          const level = item.getItemMeta().level;
          const type = node.kind === 'leaf' ? typeLabel(surfaceTypes, node.surfaceType) : undefined;
          return (
            <Fragment key={item.getId()}>
              <div
                {...item.getProps()}
                className="tree-item"
                title={rowTooltip(node.title, type)}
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
                  <input {...item.getRenameInputProps()} className="tree-rename" aria-label="Rename" />
                ) : (
                  <span className="tree-title">{node.title}</span>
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

function toggle(item: ItemInstance<TreeNode>): void {
  if (item.isExpanded()) item.collapse();
  else item.expand();
}

function typeLabel(types: readonly SurfaceTypeInfo[], id: string): string {
  // A setup step is made by the app, so the catalog of the add menu does not list it.
  if (id === SURFACE_PROFILE_SETUP) return SURFACE_ICONS.setup.label;
  return types.find((type) => type.id === id)?.label ?? id;
}
