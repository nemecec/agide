import { MAX_TREE_TITLE_LENGTH } from '../../core/tree/limits';
import type { TreeService } from '../../core/tree/types';

export function followPageTitle(tree: Pick<TreeService, 'get' | 'rename'>, leafId: string, pageTitle: string, previousTitle?: string): void {
  const title = pageTitle.trim().slice(0, MAX_TREE_TITLE_LENGTH);
  const node = tree.get(leafId);
  if (title === '' || node === undefined || node.title === title) return;
  const legacyPage = node.titleSource === 'app' && node.title === previousTitle;
  if (node.titleSource !== 'external' && !legacyPage) return;
  tree.rename(leafId, title, 'external');
}
