import { checkPlacement } from '../../tree/limits';
import { TreeError, type NodeId, type TitleSource, type TreeService } from '../../tree/types';
import type { SwarmFolders } from './InMemorySwarmManager';

/** Swarm folders in the task tree: the swarm's agents are session leaves inside the folder. */
export class TreeFolders implements SwarmFolders {
  constructor(private readonly tree: TreeService) {}

  create(title: string, parentId: NodeId | null, titleSource: TitleSource): NodeId {
    checkPlacement(id => this.tree.get(id), parentId, [], 1);
    return this.tree.createFolder({ title, parentId, titleSource }).id;
  }

  isWithin(nodeId: NodeId, ancestorId: NodeId): boolean {
    return this.tree.isWithin(nodeId, ancestorId);
  }

  requireRoom(folderId: NodeId | null): void {
    if (folderId === null || this.tree.get(folderId) === undefined) throw new TreeError('not_found', 'The folder of the swarm is gone; start the swarm again in another folder.');
    checkPlacement(id => this.tree.get(id), folderId);
  }
}
