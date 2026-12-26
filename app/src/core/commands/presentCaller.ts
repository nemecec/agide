import type { TreeService, TreeNode } from '../tree/types';
import { CommandError, type Caller } from './types';

const leaves = new WeakMap<TreeService, (sessionId: string) => TreeNode | undefined>();

export function trackSessionLeaves(tree: TreeService, leafOf: (sessionId: string) => TreeNode | undefined): void {
  leaves.set(tree, leafOf);
}

function presentLeaf(tree: TreeService, sessionId: string): TreeNode | undefined {
  const tracked = leaves.get(tree);
  return tracked ? tracked(sessionId) : tree.list().find((node) => node.kind === 'leaf' && node.surfaceType === 'claude-session' && node.surfaceId === sessionId);
}

/** A session belongs to the folder containing its present leaf. */
export function folderOf(tree: TreeService, sessionId: string, leaf: TreeNode | undefined = presentLeaf(tree, sessionId)): string | undefined {
  const parent = leaf?.parentId;
  return parent != null && tree.get(parent)?.kind === 'folder' ? parent : undefined;
}

/** The folder in which an allowed request runs. A closed session has no leaf, and a decision on its open request still applies (0043): its request keeps its folder. */
export function requestFolderOf(tree: TreeService, sessionId: string, requestFolderId: string): string | undefined {
  const leaf = presentLeaf(tree, sessionId);
  return leaf === undefined ? requestFolderId : folderOf(tree, sessionId, leaf);
}

/** Re-read the caller's folder after a wait. */
export function presentCaller(tree: TreeService, caller: Caller): Caller {
  if (caller.kind === 'ui') return caller;
  const folderId = folderOf(tree, caller.sessionId);
  if (folderId === undefined) throw new CommandError('out_of_scope', 'the calling session is outside a folder');
  return { ...caller, folderId };
}
