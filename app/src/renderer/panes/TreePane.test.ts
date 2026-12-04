// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../core/tree/types';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { flush, render, type Rendered } from '../testing/render';
import { TreePane } from './TreePane';

const folder = (id: string, title: string, parentId: string | null = null): TreeNode => ({ kind: 'folder', id, parentId, title, order: 0 });
const leaf = (id: string, title: string, parentId: string | null, surfaceType = 'note'): TreeNode => ({ kind: 'leaf', id, parentId, title, order: 0, surfaceType, surfaceId: `s-${id}` });

let rendered: Rendered | undefined;
let fake: FakeApi;
let confirm: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  confirm = vi.spyOn(window, 'confirm');
});
afterEach(async () => {
  confirm.mockRestore();
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

async function show(nodes: TreeNode[]): Promise<void> {
  fake = installFakeApi({ ui_list_surface_types: { surfaceTypes: [] }, ui_remove_node: {}, swarm_list: { swarms: [] }, agents_list: { agents: [], waitingSessions: [], settings: {} } });
  rendered = await render(createElement(TreePane, { nodes, loaded: true, onOpen: () => undefined }));
  await flush();
}
const row = (title: string): HTMLElement => {
  const found = [...rendered!.container.querySelectorAll<HTMLElement>('.tree-item')].find((candidate) => candidate.textContent?.includes(title));
  if (found === undefined) throw new Error(`no row ${title}`);
  return found;
};
const removed = (): unknown[] => fake.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node').map(([, input]) => input);
const pressDelete = async (title: string): Promise<void> => {
  await act(async () => row(title).click());
  await act(async () => void row(title).dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
};

describe('TreePane: removing a node', () => {
  it('asks before the user removes a note, naming it, and removes nothing when the user declines', async () => {
    confirm.mockReturnValue(false);
    await show([folder('f', 'Work'), leaf('n', 'Plan', 'f')]);
    await act(async () => row('Work').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    await pressDelete('Plan');
    expect(confirm, 'the question is asked once').toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]?.[0]), 'the question names the note and says it cannot be brought back').toMatch(/"Plan".*cannot be brought back/u);
    expect(removed(), 'a declined question removes nothing').toEqual([]);
  });

  it('removes the note when the user confirms', async () => {
    confirm.mockReturnValue(true);
    await show([folder('f', 'Work'), leaf('n', 'Plan', 'f')]);
    await act(async () => row('Work').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    await pressDelete('Plan');
    expect(removed(), 'the confirmed removal goes through the command').toEqual([{ nodeId: 'n' }]);
  });

  it('removes a leaf that is no note without asking', async () => {
    await show([leaf('t', 'Shell', null, 'terminal')]);
    await pressDelete('Shell');
    expect(confirm, 'no question for a leaf that is no note').not.toHaveBeenCalled();
    expect(removed(), 'removed at once').toEqual([{ nodeId: 't' }]);
  });
});

describe('TreePane: the inbox entry of the folder menu', () => {
  const openMenuEntry = async (folderTitle: string, label: string): Promise<void> => {
    await act(async () => void row(folderTitle).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
    const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((candidate) => candidate.textContent === label);
    if (entry === undefined) throw new Error(`no menu entry ${label}`);
    await act(async () => entry.click());
  };

  it('shows the message when the pane cannot be opened, and clears it once it opens', async () => {
    await show([folder('f', 'Work')]);
    fake.respond('layout_get', { ok: false, error: { code: 'failed', message: 'No layout' } });
    await openMenuEntry('Work', 'Open inbox for this folder');
    await flush();
    expect(rendered!.container.querySelector('.tree-error')?.textContent, 'the failure is shown in the tree').toContain('No layout');
    fake.respond('layout_get', {
      layoutId: 'default',
      revision: 1,
      layout: { instances: { main: { type: 'agide/surface-host', config: {} } }, arrangement: { tabs: { panes: ['main'] } } },
    });
    fake.respond('layout_apply', {});
    await openMenuEntry('Work', 'Open inbox for this folder');
    await flush();
    expect(rendered!.container.querySelector('.tree-error'), 'the message goes away when the pane opens').toBeNull();
  });
});
