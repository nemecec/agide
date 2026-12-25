import type { TreeNode } from '../../../../core/tree/types';
import { installFakeApi, type FakeApi } from '../../../testing/fakeApi';
import { createFakeCoord, FAKE_COORD_COMMANDS, type FakeCoord, type FakeCoordInitial } from './fakeCoordBackend';

export interface InstalledCoord {
  readonly coord: FakeCoord;
  readonly api: FakeApi;
}

/** Installs `window.api` with the fake coordination handlers and a tree of the given nodes, for the jsdom tests of the views. */
export function installCoord(initial: FakeCoordInitial = {}, nodes: readonly TreeNode[] = []): InstalledCoord {
  const coord = createFakeCoord(initial);
  const responders: Record<string, (input: unknown) => unknown> = { ui_list_tree: () => ({ nodes }) };
  for (const command of FAKE_COORD_COMMANDS) responders[command] = (input) => coord.invoke(command, input);
  return { coord, api: installFakeApi(responders) };
}

/** A session leaf of the tree. */
export const sessionLeaf = (id: string, sessionId: string, title: string, parentId: string | null = null): TreeNode => ({ id, parentId, title, titleSource: 'unknown', order: 0, kind: 'leaf', surfaceType: 'claude-session', surfaceId: sessionId });
export const folderNode = (id: string, title: string): TreeNode => ({ id, parentId: null, title, titleSource: 'unknown', order: 0, kind: 'folder' });
