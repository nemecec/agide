import { presentCaller } from './presentCaller';
import { subtree } from '../tree/traversal';
import { z } from 'zod';
import type { AppEventBus } from '../events/index';
import { TreeSealedError, TreeError, type NodeId, type TreeNode, type TreeService } from '../tree/types';
import type { CommandRegistry } from './CommandRegistry';
import { plainTitle } from '../tree/title';
import { callerTitleSource } from './titleSource';
import { AGENT_CREATABLE_SURFACE_TYPES } from '../tree/surfaceCatalog';
import type { RemovalGuard } from './removalGuard';
import { requireInScope } from './scope';
import { CommandError, type Caller } from './types';

export interface TreeCommandDeps {
  readonly tree: TreeService;
  readonly events: AppEventBus;
  /** Asked before an MCP caller's removal; the notes module fills it so that removing notes needs the user's decision (0044 section 4.4). */
  readonly removalGuard?: RemovalGuard;
}

const nodeId = z.string().min(1).describe('Id of a tree node, as returned by ui_list_tree');
const title = z.string().min(1).describe('Display name');
const index = z.number().int().min(0).optional().describe('Position among the siblings; appends when absent');

/** Runs a tree operation and reports a `TreeError` as the matching command error. */
function guarded<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof TreeSealedError) throw new CommandError('refused', error.message);
    if (!(error instanceof TreeError)) throw error;
    throw new CommandError(error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
  }
}

/** The parent a new node goes under: the given one, else the caller's folder (MCP) or the top level (UI). */
function parentFor(caller: Caller, parentId: NodeId | undefined): NodeId | null {
  return parentId ?? (caller.kind === 'mcp' ? caller.folderId : null);
}

const withIndex = (index: number | undefined): { index?: number } => (index === undefined ? {} : { index });

/** `ui_*` commands over the task tree. MCP callers act inside their own folder only. */
export function registerTreeCommands(registry: CommandRegistry, { tree, events, removalGuard }: TreeCommandDeps): void {
  registry.register({
    id: 'ui_create_folder',
    title: 'New folder',
    description:
      'Create a folder in the task tree. Without parentId the folder goes inside your own folder. Returns the new node, including its id.',
    input: z.strictObject({
      title,
      parentId: z.string().min(1).optional().describe('Id of the parent folder'),
      index,
    }),
    ui: { menu: 'tree-background' },
    mcp: true,
    run: (input, { caller }) => {
      const parentId = parentFor(caller, input.parentId);
      if (caller.kind === 'mcp') requireInScope(tree, caller, parentId);
      return guarded(() => tree.createFolder({ title: input.title, titleSource: callerTitleSource(caller), parentId, ...withIndex(input.index) }));
    },
  });

  registry.register({
    id: 'ui_create_leaf',
    title: 'New leaf',
    description:
      'Create a leaf that points at a surface instance (surfaceType and surfaceId). This adds a tree entry only; it does not start the surface. Claude sessions are created by the app, so agents cannot create claude-session leaves. Returns the new node.',
    input: z.strictObject({
      title,
      surfaceType: z.string().min(1).describe('Surface type id, such as claude-session or browser-tab'),
      surfaceId: z.string().min(1).describe('Id of the surface instance'),
      parentId: z.string().min(1).optional().describe('Id of the parent folder; defaults to your own folder'),
      index,
    }),
    ui: false,
    mcp: true,
    run: (input, { caller }) => {
      const parentId = parentFor(caller, input.parentId);
      if (caller.kind === 'mcp') {
        requireInScope(tree, caller, parentId);
        if (!AGENT_CREATABLE_SURFACE_TYPES.includes(input.surfaceType)) {
          throw new CommandError(
            'invalid_input',
            `agents cannot create leaves of type ${input.surfaceType}; allowed: ${AGENT_CREATABLE_SURFACE_TYPES.join(', ')}`,
          );
        }
      }
      return guarded(() =>
        tree.createLeaf({
          title: input.title,
          titleSource: callerTitleSource(caller),
          parentId,
          surfaceType: input.surfaceType,
          surfaceId: input.surfaceId,
          ...withIndex(input.index),
        }),
      );
    },
  });

  registry.register({
    id: 'ui_move_node',
    title: 'Move',
    description:
      'Move a node, with everything below it, into another folder. parentId null means the top level, which only the user can use. Returns the moved node.',
    input: z.strictObject({
      nodeId,
      parentId: z.string().min(1).nullable().describe('Id of the destination folder, or null for the top level'),
      index,
    }),
    ui: { menu: 'tree-node' },
    mcp: true,
    run: (input, { caller }) => {
      requireInScope(tree, caller, input.nodeId);
      requireInScope(tree, caller, input.parentId);
      return guarded(() => tree.move(input.nodeId, { parentId: input.parentId, ...withIndex(input.index) }));
    },
  });

  registry.register({
    id: 'ui_rename_node',
    title: 'Rename',
    description: 'Rename a node. Returns the renamed node.',
    input: z.strictObject({ nodeId, title }),
    ui: { menu: 'tree-node', accelerator: 'F2' },
    mcp: true,
    run: (input, { caller }) => {
      requireInScope(tree, caller, input.nodeId);
      return guarded(() => tree.rename(input.nodeId, input.title, callerTitleSource(caller)));
    },
  });

  registry.register({
    id: 'ui_remove_node',
    title: 'Remove',
    description:
      'Remove a node and everything below it. Surfaces in removed leaves are closed. You cannot remove your own folder. Returns the ids of the removed nodes. A subtree that holds notes is removed only after the user allows it: the call then raises an access request and may wait for the user; it returns { access: "pending", requestId } when the user has not decided, and you read the decision with access_request_result.',
    input: z.strictObject({ nodeId }),
    ui: { menu: 'tree-node', accelerator: 'CmdOrCtrl+Backspace' },
    mcp: true,
    run: async (input, { caller, signal }) => {
      requireInScope(tree, caller, input.nodeId);
      if (caller.kind === 'mcp' && input.nodeId === caller.folderId) {
        throw new CommandError('out_of_scope', 'the folder of your own session cannot be removed by the session');
      }
      if (caller.kind === 'mcp' && removalGuard !== undefined) {
        const removedIds = subtree(tree.list(), input.nodeId).map((node) => node.id);
        const verdict = await removalGuard(removedIds, caller, signal ?? new AbortController().signal);
        if (verdict !== 'proceed') return 'removedIds' in verdict ? { removedIds: [...verdict.removedIds] } : verdict;
        // A guard may have waited; the node can lie elsewhere by then.
        const present = presentCaller(tree, caller);
        requireInScope(tree, present, input.nodeId);
        if (present.kind === 'mcp' && input.nodeId === present.folderId) {
          throw new CommandError('out_of_scope', 'the folder of your own session cannot be removed by the session');
        }
      }
      const removed = guarded(() => tree.remove(input.nodeId));
      return { removedIds: removed.map((node) => node.id) };
    },
  });

  registry.register({
    id: 'ui_list_tree',
    title: 'List tree',
    description:
      'List the nodes of the task tree, parents before children. You see your own folder and everything below it. Each node has id, parentId, kind (folder or leaf), title and order; titleSource says who chose the title, and sealedBy marks a folder that only the app changes. Leaves add surfaceType and surfaceId.',
    input: z.strictObject({}),
    ui: false,
    mcp: true,
    run: (_input, { caller }) => ({ nodes: nodesVisibleTo(tree, caller) }),
  });

  registry.register({
    id: 'ui_focus_node',
    title: 'Focus',
    description: 'Select a node in the tree and update the surface pane. An agent request leaves the active layout tab in front.',
    input: z.strictObject({ nodeId }),
    ui: { menu: 'tree-node' },
    mcp: true,
    run: (input, { caller }) => {
      requireInScope(tree, caller, input.nodeId);
      if (!tree.get(input.nodeId)) throw new CommandError('not_found', `no node ${input.nodeId}`);
      events.emit({ type: 'ui.focus_node', nodeId: input.nodeId });
      return { focused: input.nodeId };
    },
  });

  registry.register({
    id: 'ui_confirm_titles',
    title: 'Let the assistant read titles',
    description:
      'Marks the titles of the named nodes as the user\'s, so the personal assistant reads them. Each pair carries the title the user saw; a node whose title differs is skipped. Returns the number of confirmed nodes and the ids of the skipped ones.',
    input: z.strictObject({
      titles: z.array(z.strictObject({ nodeId, title: z.string().min(1).describe('The title the user saw, compared with the stored one') })).min(1).max(200),
    }),
    ui: {},
    mcp: false,
    mcpExempt: 'Only the user says which titles the assistant may read.',
    run: ({ titles }) => {
      const skipped: NodeId[] = [];
      let confirmed = 0;
      for (const pair of titles) {
        const node = tree.get(pair.nodeId);
        // The dialog showed hidden characters as escapes, and a title of the user is shown without them.
        const title = node === undefined || node.title !== pair.title ? '' : node.titleSource === 'user' ? node.title : plainTitle(node.title);
        if (node === undefined || title === '') {
          skipped.push(pair.nodeId);
          continue;
        }
        tree.rename(node.id, title, 'user');
        confirmed += 1;
      }
      return { confirmed, skipped };
    },
  });
}

export function nodesVisibleTo(tree: TreeService, caller: Caller): TreeNode[] {
  const all = tree.list();
  return caller.kind === 'ui' ? all : subtree(all, caller.folderId);
}
