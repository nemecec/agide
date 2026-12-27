import { CommandError } from '../commands/types';
import type { SessionId } from '../session/types';
import { SURFACE_CLAUDE_SESSION, SURFACE_PROFILE_SETUP } from '../surfaces/types';
import { HIDDEN } from '../summary/summaryText';
import { sealedFolderOf } from '../tree/sealed';
import { TreeError, type NodeId, type TreeService, type TreeNode } from '../tree/types';
import type { SqliteAuditStore } from './auditStore';
import { activityName, idText, titleText, type AuditSummary } from './auditText';
import { requireAssistant } from './caller';
import { assistantTitle } from './projection';
import type { AssistantRegistry } from './registry';
import { offersUndo, type ApplyOrganise, type AuditUndo, type NodeState, type OrganiseCode, type OrganiseResult } from './types';

/** Folders recorded by the services of the app. */
export interface AppFolders {
  swarm(folderId: NodeId): 'running' | 'ended' | undefined;
  task(folderId: NodeId): boolean;
  setup(): NodeId | undefined;
}
export function appOwnedFolder(tree: Pick<TreeService, 'get'>, folders: AppFolders, nodeId: NodeId): NodeId | undefined {
  const seen = new Set<NodeId>();
  let id: NodeId | null = nodeId;
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const node = tree.get(id);
    if (!node) return undefined;
    if (node.kind === 'folder' && (node.sealedBy || folders.swarm(id) || folders.task(id) || id === folders.setup())) return id;
    id = node.parentId;
  }
  return undefined;
}

export type { ApplyOrganise } from './types';

export interface Reach {
  readonly sessions: readonly { readonly id: SessionId; readonly folderId: NodeId }[];
  readonly grantFolders: readonly NodeId[];
}
export function reachOf(tree: Pick<TreeService, 'list'>, sessions: Reach['sessions'], grantFolders: readonly NodeId[]): Reach {
  const known = new Set(sessions.map(session => session.id));
  const result = [...sessions];
  for (const node of tree.list()) {
    if (node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.parentId !== null && !known.has(node.surfaceId)) {
      result.push({ id: node.surfaceId, folderId: node.parentId });
    }
  }
  return { sessions: result, grantFolders };
}
export function widensReach(tree: Pick<TreeService, 'isWithin'>, node: TreeNode, to: NodeId | null, reach: Reach): boolean {
  if (to === null) return false;
  const gainsGrant = (scope: NodeId): boolean => reach.grantFolders.some(grant => tree.isWithin(to, grant) && !tree.isWithin(scope, grant));
  return reach.sessions.some(session => {
    if (node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === session.id) {
      return !tree.isWithin(to, session.folderId) || gainsGrant(session.folderId);
    }
    if (tree.isWithin(session.folderId, node.id)) return gainsGrant(session.folderId);
    return tree.isWithin(to, session.folderId) && !tree.isWithin(node.id, session.folderId);
  });
}
export type UndoResult = { readonly status: 'undone' } | { readonly status: 'skipped'; readonly reason: string };
export interface OrganiserDeps {
  readonly registry: AssistantRegistry;
  readonly tree: TreeService;
  readonly folders: AppFolders;
  readonly reach: () => Reach;
  readonly audit: Pick<SqliteAuditStore, 'begin' | 'finish' | 'get' | 'claimUndo' | 'releaseUndo' | 'markUndone'>;
  readonly inUse: (folderId: NodeId) => boolean;
  readonly log: (message: string, error?: unknown) => void;
}
export interface Organiser { readonly apply: ApplyOrganise; undo(auditId: string): UndoResult }
export const ORGANISE_TEXT: Readonly<Record<OrganiseCode, string>> = {
  not_found: 'The tree has no such node.',
  protected: 'The app owns this place in the tree, and only the app changes it.',
  widens_reach: 'This move would let a session reach more than before. The user can make it by hand.',
  leaves_scope: 'A session leaf at the top level would lose its folder. The user can make this move by hand.',
  invalid_title: 'A title has 1 to 60 characters, and none of them is hidden.',
  cycle: 'A folder cannot go into itself or into a folder below it.',
  parent_not_folder: 'The parent is not a folder.',
  depth_limit: 'The tree would become too deep. Choose a folder closer to the top level.',
  invalid_reference: '$n names the folder that an earlier create_folder of this batch made.',
  failed: 'The app could not do this; the user finds the reason in the app log.',
};
export const UNDO_UNCERTAIN = 'An undo of this row began and the app did not record its end. Look at the tree; the app does not undo this row again.';
const stateOf = (node: TreeNode): NodeState => ({ parentId: node.parentId, index: node.order, title: node.title, titleSource: node.titleSource });
const validTitle = (title: string): boolean => [...title.trim()].length >= 1 && [...title.trim()].length <= 60 && !HIDDEN.test(title) && assistantTitle(title) !== null;

export function createOrganiser({ registry, tree, folders, reach, audit, inUse, log }: OrganiserDeps): Organiser {
  const finish: SqliteAuditStore['finish'] = (...args) => { try { audit.finish(...args); } catch (error) { log('Could not finish assistant activity', error); } };
  const runningSwarm = (nodeId: NodeId): boolean => {
    const seen = new Set<NodeId>();
    let node = tree.get(nodeId);
    while (node && !seen.has(node.id)) {
      seen.add(node.id);
      if (node.kind === 'folder' && folders.swarm(node.id) === 'running') return true;
      node = node.parentId === null ? undefined : tree.get(node.parentId);
    }
    return false;
  };
  const apply: ApplyOrganise = (ops, caller, titleSource = 'assistant') => {
    requireAssistant(caller, registry);
    const results: Extract<OrganiseResult, { status: 'done' }>['results'][number][] = [];
    const created = new Map<number, NodeId>();
    for (const [at, op] of ops.entries()) {
      let code: OrganiseCode | undefined;
      const resolve = (ref: string | null): NodeId | null => {
        if (ref === null || !ref.startsWith('$')) return ref;
        const number = /^\$(0|[1-9]\d?)$/.test(ref) ? Number(ref.slice(1)) : -1;
        const id = number < at ? created.get(number) : undefined;
        if (id === undefined) { code = 'invalid_reference'; return ref; }
        return id;
      };
      const nodeId = op.op === 'create_folder' ? null : resolve(op.nodeId);
      const parentId = op.op === 'rename' ? null : resolve(op.parentId);
      const node = nodeId === null ? undefined : tree.get(nodeId);
      const parent = parentId === null ? undefined : tree.get(parentId);
      const title = op.op === 'move' ? '' : op.title.trim();
      if (!code) {
        if ((op.op !== 'create_folder' && !node) || (parentId !== null && !parent)) code = 'not_found';
        else if (parent?.kind === 'leaf') code = 'parent_not_folder';
        else if (op.op === 'create_folder') {
          if (parentId !== null && appOwnedFolder(tree, folders, parentId)) code = 'protected';
          else if (!validTitle(op.title)) code = 'invalid_title';
        } else if (node && op.op === 'rename') {
          if (sealedFolderOf(tree, node.id)) code = 'protected';
          else if (!validTitle(op.title)) code = 'invalid_title';
        } else if (node && op.op === 'move') {
          const sessionLeaf = node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION;
          if (parentId !== null && tree.isWithin(parentId, node.id)) code = 'cycle';
          else if (sealedFolderOf(tree, node.id) || (node.kind === 'leaf' && node.surfaceType === SURFACE_PROFILE_SETUP) || node.id === folders.setup() || runningSwarm(node.id) || (parentId !== null && appOwnedFolder(tree, folders, parentId))) code = 'protected';
          else if (sessionLeaf && parentId === null) code = 'leaves_scope';
          else if (sessionLeaf && node.parentId === null) code = 'widens_reach';
          else if (widensReach(tree, node, parentId, reach())) code = 'widens_reach';
        }
      }
      const place = parentId === null ? 'the top level' : activityName(parent, parentId);
      const placeId = parentId === null ? 'the top level' : idText(parentId);
      const name = activityName(node, nodeId);
      const namedTitle = code === 'invalid_title' ? 'a title that is not allowed' : titleText(title);
      let summary: AuditSummary;
      if (op.op === 'create_folder') summary = { activity: titleSource === 'external' ? `Make a folder in ${place}, title from a reader` : `Make the folder ${namedTitle} in ${place}`, handover: `make a folder in ${placeId}` };
      else if (op.op === 'rename') summary = { activity: titleSource === 'external' ? `Rename ${name}, title from a reader` : `Rename ${name} to ${namedTitle}`, handover: `rename ${idText(nodeId)}` };
      else summary = { activity: `Move ${name} to ${place}`, handover: `move ${idText(nodeId)} to ${placeId}` };
      let undo: AuditUndo | undefined;
      if (!code) {
        if (op.op === 'create_folder') undo = { op: op.op, after: { parentId, index: Math.min(op.index ?? tree.children(parentId).length, tree.children(parentId).length), title, titleSource } };
        else if (node) {
          const before = stateOf(node);
          const count = tree.children(parentId).filter(child => child.id !== node.id).length;
          undo = { op: op.op, nodeId: node.id, before, after: op.op === 'rename' ? { ...before, title, titleSource } : { ...before, parentId, index: Math.min(op.index ?? count, count) } };
        }
      }
      let auditId: string;
      try { auditId = audit.begin({ sessionId: caller.sessionId, command: 'assistant_organise', summary, ...(undo ? { undo } : {}) }); }
      catch (error) { log('Could not begin assistant activity', error); return { status: 'stopped', results, at, code: 'failed', message: ORGANISE_TEXT.failed }; }
      if (code) { finish(auditId, 'refused', code); return { status: 'stopped', results, at, code, message: ORGANISE_TEXT[code] }; }
      try {
        let changed: TreeNode;
        if (op.op === 'create_folder') changed = tree.createFolder({ title, titleSource, parentId, ...(op.index === undefined ? {} : { index: op.index }) });
        else if (op.op === 'move') changed = tree.move(node!.id, { parentId, ...(op.index === undefined ? {} : { index: op.index }) });
        else changed = tree.rename(node!.id, title, titleSource);
        if (op.op === 'create_folder') created.set(at, changed.id);
        finish(auditId, 'ok', undefined, { ...undo!, nodeId: changed.id, after: stateOf(changed) });
        results.push({ op: at, nodeId: changed.id, auditId });
      } catch (error) {
        code = error instanceof TreeError ? (error.code === 'sealed' ? 'protected' : error.code) : 'failed';
        if (code === 'failed') log('Could not organise the tree', error);
        finish(auditId, code === 'failed' ? 'failed' : 'refused', code);
        return { status: 'stopped', results, at, code, message: ORGANISE_TEXT[code] };
      }
    }
    return { status: 'done', results };
  };
  function undo(auditId: string): UndoResult {
    const skip = (reason: string): UndoResult => ({ status: 'skipped', reason });
    const row = audit.get(auditId);
    if (!row) throw new CommandError('not_found', 'The app has no such row');
    if (row.undoneAt !== undefined) return skip('This is undone already.');
    if (row.undoClaimedAt !== undefined) return skip(UNDO_UNCERTAIN);
    if (!offersUndo(row)) return skip('This row has nothing to undo.');
    const change = row.undo!;
    const node = tree.get(change.nodeId!);
    if (!node) return skip('The node is not in the tree.');
    if (change.op === 'move') {
      if (node.parentId !== change.after.parentId) return skip('The node has moved since.');
      if (change.before.parentId !== null && tree.get(change.before.parentId)?.kind !== 'folder') return skip('The earlier folder is gone.');
      if (widensReach(tree, node, change.before.parentId, reach())) return skip('Undoing this would let a session reach more than before. Move it by hand.');
    } else if (change.op === 'rename') {
      if (node.title !== change.after.title || node.titleSource !== change.after.titleSource) return skip('The title has changed since.');
    } else {
      if (node.parentId !== change.after.parentId || node.title !== change.after.title || node.titleSource !== change.after.titleSource) return skip('The folder has changed since.');
      if (tree.children(node.id).length || inUse(node.id)) return skip('The folder is in use');
    }
    try { if (!audit.claimUndo(auditId)) return skip(UNDO_UNCERTAIN); }
    catch (error) { log('Could not claim assistant undo', error); throw new CommandError('failed', ORGANISE_TEXT.failed); }
    try {
      if (change.op === 'move') tree.move(node.id, { parentId: change.before.parentId, index: change.before.index });
      else if (change.op === 'rename') tree.rename(node.id, change.before.title, change.before.titleSource);
      else tree.remove(node.id);
    } catch (error) {
      if (error instanceof TreeError) {
        try { audit.releaseUndo(auditId); } catch (releaseError) { log('Could not release assistant undo', releaseError); }
        return skip('The tree does not allow this.');
      }
      log('Could not undo assistant activity', error);
      throw new CommandError('failed', ORGANISE_TEXT.failed);
    }
    try { audit.markUndone(auditId); } catch (error) { log('Could not finish assistant undo', error); }
    return { status: 'undone' };
  }
  return { apply, undo };
}
