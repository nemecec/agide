import type { ScopeGuard } from '../commands/scope';
import { sealedFolderOf } from '../tree/sealed';
import type { NodeId, TreeService } from '../tree/types';
import type { AssistantRegistry } from './registry';
export function assistantScopeGuard(registry: AssistantRegistry): ScopeGuard {
  const closed = (tree: TreeService, nodeId: NodeId): boolean => sealedFolderOf(tree, nodeId) !== undefined ||
    registry.folderIds().some((folderId) => tree.isWithin(nodeId, folderId)) || registry.isAssistantLeaf(nodeId);
  return {
    outOfScope(tree, caller, nodeId) {
      return caller.toolSet !== 'assistant' && closed(tree, nodeId);
    },
  };
}
