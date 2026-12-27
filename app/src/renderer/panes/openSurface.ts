import type { ContextValues } from '../../core/blocks/context';
import { api } from '../api';
import type { TreeNode, NodeId } from '../../core/tree/types';
import { showSurface } from '../layout/showSurface';
import { currentOpening, keyboardAtClick, nodeRevealed, openNode, type Keyboard } from './openNode';

export async function revealNode(nodeId: NodeId, keyboard: Keyboard, ticket: number): Promise<void> {
  const tree = await api().invoke<{ nodes: TreeNode[] }>('ui_list_tree');
  const context = await api().invoke<Partial<ContextValues>>('ui_get_context');
  if (context.ok && context.value?.['node.current'] === nodeId && ticket === currentOpening() && tree.ok && tree.value?.nodes.some(node => node.id === nodeId && node.kind === 'leaf')) { showSurface(); nodeRevealed(nodeId, keyboard); }
}

/** A user opening a leaf reveals its pane after focus succeeds. */
export async function openSurface(nodeId: NodeId) {
  const keyboard = keyboardAtClick();
  const pending = openNode(nodeId);
  const ticket = currentOpening();
  const result = await pending;
  if (result.ok) await revealNode(nodeId, keyboard, ticket);
  return result;
}
