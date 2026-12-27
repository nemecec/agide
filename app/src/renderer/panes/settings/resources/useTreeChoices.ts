import { useEffect, useMemo, useRef, useState } from 'react';
import type { TreeNode } from '../../../../core/tree/types';
import { SURFACE_CLAUDE_SESSION } from '../../../../core/surfaces/types';
import { useAssistant } from '../../assistant/assistantStore';
import { api } from '../../../api';
import { unwrapList } from '../../notes/commandCall';
import { treeChoiceLabel } from '../../treeChoiceLabel';
import type { SenderChoice } from './CoordSettingsDialog';
import type { FolderChoice } from './ResourceDialog';

/**
 * The folders a resource can be limited to and the session leaves a user can trust, from the tree; titles shown as plain text.
 * An answer without a list of nodes counts as an empty tree, so the settings panel opens in any state of the app.
 */
export function useTreeChoices(): { readonly folders: readonly FolderChoice[]; readonly senders: readonly SenderChoice[] } {
  const { view: assistant } = useAssistant();
  const [nodes, setNodes] = useState<readonly TreeNode[]>([]);
  const latest = useRef(0);
  useEffect(() => {
    let live = true;
    const refresh = async (): Promise<void> => {
      const ticket = ++latest.current;
      const result = await api().invoke('ui_list_tree');
      if (live && ticket === latest.current && result.ok) setNodes(unwrapList<TreeNode>(result.value, 'nodes'));
    };
    void refresh();
    const off = api().subscribe((event) => {
      if (event.type.startsWith('tree.')) void refresh();
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  return useMemo(
    () => ({
      folders: nodes.filter((node) => node.kind === 'folder').map((node) => ({ id: node.id, title: treeChoiceLabel(node, nodes) })),
      senders: nodes.filter((node) => node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.id !== assistant?.state.leafId && assistant?.unretired.includes(node.id) !== true).map((node) => ({ leafId: node.id, title: treeChoiceLabel(node, nodes) })),
    }),
    [nodes, assistant],
  );
}
