import type { Database } from '../store/index';
import type { NodeId } from '../tree/types';

/** Rows outside the tree that keep a folder in use (0054 section 3.12). */
export function folderInUse(db: Database, folderId: NodeId): boolean {
  const row = db.prepare(`SELECT
    EXISTS(SELECT 1 FROM tree_nodes WHERE id = ? AND (is_project = 1 OR description IS NOT NULL)) OR
    EXISTS(SELECT 1 FROM tasks WHERE folder_id = ? OR link_node_id = ?) OR
    EXISTS(SELECT 1 FROM schedules WHERE folder_id = ? OR link_node_id = ?) OR
    EXISTS(SELECT 1 FROM inbox_views WHERE folder_id = ?) OR
    EXISTS(SELECT 1 FROM coord_resources WHERE folder_id = ?) OR
    EXISTS(SELECT 1 FROM janitor_rules WHERE folder_id = ?) AS used`).get(folderId, folderId, folderId, folderId, folderId, folderId, folderId, folderId) as { used: number };
  return row.used === 1;
}
