// @vitest-environment jsdom
import { createTree, syncDataLoaderFeature, type ItemInstance } from '@headless-tree/core';
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../core/tree/types';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { flush, render, renderHook, type Rendered } from '../testing/render';
import { DEFAULT_ASSISTANT_SETTINGS } from '../../core/assistant/types';
import { closeDialog, currentDialog } from '../dialogs/dialogStore';
import { MOVE_WAIT_MS, TreePane } from './TreePane';
import { deferredFocusFeature } from './tree/deferredFocus';

const folder = (id: string, title: string, parentId: string | null = null): TreeNode => ({ kind: 'folder', id, parentId, title, titleSource: 'unknown', order: 0 });
const leaf = (id: string, title: string, parentId: string | null, surfaceType = 'note'): TreeNode => ({ kind: 'leaf', id, parentId, title, titleSource: 'unknown', order: 0, surfaceType, surfaceId: `s-${id}` });

let rendered: Rendered | undefined;
let fake: FakeApi;
let confirm: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  confirm = vi.spyOn(window, 'confirm');
});
afterEach(async () => {
  closeDialog();
  confirm.mockRestore();
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

async function show(nodes: TreeNode[], responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi({ ui_list_surface_types: { surfaceTypes: [] }, ui_remove_node: {}, swarm_list: { swarms: [] }, agents_list: { agents: [], waitingSessions: [], settings: {} }, ...responders });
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

describe('TreePane: a node that the app focuses', () => {
  const focusNode = (nodeId: string): Promise<void> => act(async () => fake.emit({ type: 'ui.focus_node', nodeId }));
  const showNodes = (nodes: TreeNode[]): Promise<void> => rendered!.rerender(createElement(TreePane, { nodes, loaded: true, onOpen: () => undefined }));
  const shown = (): (string | null)[] => [...rendered!.container.querySelectorAll('[role=treeitem]')].map((item) => item.getAttribute('aria-label'));

  it('opens the folders above a node whose focus event comes before the node', async () => {
    const before = [folder('o', 'Other')];
    const between = [...before, folder('f', 'Setup')];
    const after = [...between, folder('g', 'Steps', 'f'), leaf('n', 'Sign in', 'g')];
    await show(before);
    await focusNode('n');
    await showNodes(between);
    expect(shown(), 'the tree shows a change that does not bring the node').toEqual(['Other', 'Setup']);
    await showNodes(after);
    expect(shown(), 'both folders above the node are open').toEqual(['Other', 'Setup', 'Steps', 'Sign in']);
    expect(row('Sign in').dataset['selected'], 'the node is selected').toBe('true');
    expect(row('Sign in').dataset['focused'], 'the node has the focus of the tree').toBe('true');
    await act(async () => row('Setup').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    await showNodes([...after, folder('p', 'Later')]);
    expect(shown(), 'a folder that the user closes afterwards stays closed').toEqual(['Other', 'Setup', 'Later']);
  });

  it('opens the new folder of a node whose focus event comes before its move', async () => {
    const folders = [folder('o', 'Other'), folder('g', 'Steps')];
    await show([...folders, leaf('m', 'Plan', 'o')]);
    await focusNode('m');
    expect(shown(), 'the folder that holds the node at the event is open').toEqual(['Other', 'Plan', 'Steps']);
    await showNodes([...folders, leaf('m', 'Plan', 'g')]);
    expect(shown(), 'the folder that the node moved to is open').toEqual(['Other', 'Steps', 'Plan']);
    expect(row('Plan').dataset['focused'], 'the node has the focus of the tree').toBe('true');
  });

  it('leaves a folder closed that the user closes after the focus event of a node in it', async () => {
    const before = [folder('o', 'Other'), leaf('m', 'Plan', 'o')];
    await show(before);
    await focusNode('m');
    await act(async () => row('Other').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    await showNodes([...before, folder('p', 'Later')]);
    expect(shown(), 'a change elsewhere in the tree does not open the folder').toEqual(['Other', 'Later']);
  });

  it('leaves the new folder of a node closed when the node moves after another change of the tree', async () => {
    const folders = [folder('o', 'Other'), folder('g', 'Steps')];
    await show([...folders, leaf('m', 'Plan', 'o')]);
    await focusNode('m');
    await showNodes([...folders, leaf('m', 'Plan', 'o'), folder('p', 'Later')]);
    await showNodes([...folders, leaf('m', 'Plan', 'g'), folder('p', 'Later')]);
    expect(shown(), 'the first change ended the wait').toEqual(['Other', 'Steps', 'Later']);
  });

  it.each([
    ['one millisecond before the limit', MOVE_WAIT_MS - 1, ['Other', 'Steps', 'Plan']],
    ['at the limit', MOVE_WAIT_MS, ['Other', 'Steps']],
  ])('looks at the time between the focus event of a node and its move: %s', async (_label, wait, rows) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const folders = [folder('o', 'Other'), folder('g', 'Steps')];
      await show([...folders, leaf('m', 'Plan', 'o')]);
      await focusNode('m');
      vi.setSystemTime(Date.now() + wait);
      await showNodes([...folders, leaf('m', 'Plan', 'g')]);
      expect(shown(), 'the rows after the move').toEqual(rows);
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows the later event when the node of an earlier one comes last', async () => {
    const before = [folder('o', 'Other'), leaf('m', 'Plan', 'o')];
    await show(before);
    await focusNode('n');
    await focusNode('m');
    await showNodes([...before, folder('f', 'Setup'), leaf('n', 'Sign in', 'f')]);
    expect(shown(), 'the folder of the earlier node stays closed').toEqual(['Other', 'Plan', 'Setup']);
    expect(row('Plan').dataset['focused'], 'the node of the later event keeps the focus of the tree').toBe('true');
  });
});

describe('TreePane: renaming', () => {
  const renameBox = (): HTMLInputElement | null => rendered!.container.querySelector<HTMLInputElement>('input[aria-label="Rename"]');
  const renames = (): unknown[] => fake.invoke.mock.calls.filter(([id]) => id === 'ui_rename_node').map(([, input]) => input);
  const rowOf = (box: Element | null): string | null | undefined => box?.closest('[role="treeitem"]')?.getAttribute('aria-label');
  const menuEntry = async (title: string, label: string): Promise<void> => {
    await act(async () => void row(title).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
    const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((candidate) => candidate.textContent === label);
    if (entry === undefined) throw new Error(`no menu entry ${label}`);
    await act(async () => entry.click());
  };
  const key = async (target: Element, name: string): Promise<void> => {
    await act(async () => void target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keyup', { key: name, bubbles: true })));
  };
  const useFakeTimers = (): void => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const runTimers = (): Promise<void> => act(async () => void vi.advanceTimersByTime(1_000));
  const type = async (box: HTMLInputElement, text: string): Promise<void> => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  /** The tree of `nodes` with a `note_create` whose answer the test gives with the function it returns. */
  const showWithNoteCommand = async (nodes: TreeNode[], responders: Record<string, unknown> = {}): Promise<(node: TreeNode) => Promise<void>> => {
    let answer: (value: unknown) => void = () => undefined;
    fake = installFakeApi({
      ui_list_surface_types: { surfaceTypes: [{ id: 'note', label: 'Note' }] },
      note_create: () => new Promise((resolve) => (answer = resolve)),
      ui_rename_node: {},
      swarm_list: { swarms: [] },
      agents_list: { agents: [], waitingSessions: [], settings: {} },
      ...responders,
    });
    rendered = await render(createElement(TreePane, { nodes, loaded: true, onOpen: () => undefined }));
    await flush();
    return async (node) => {
      await act(async () => answer({ node }));
      await flush();
    };
  };
  const showNodes = (nodes: TreeNode[]): Promise<void> => rendered!.rerender(createElement(TreePane, { nodes, loaded: true, onOpen: () => undefined }));

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not overwrite an agent rename when Enter accepts an unedited box', async () => {
    await show([folder('f', 'Before')]);
    await key(row('Before'), 'F2');
    await showNodes([{ ...folder('f', 'Agent title'), titleSource: 'agent' }]);
    await key(renameBox()!, 'Enter');
    expect(renames(), 'unchanged box sends nothing after external rename').toEqual([]);
  });

  it('edits the stored title without persisting display escapes', async () => {
    await show([folder('f', 'Infra ❤️')]);
    await menuEntry('Infra', 'Rename');
    await type(renameBox()!, renameBox()!.value + ' next');
    await key(renameBox()!, 'Enter');
    expect(fake.invoke, 'renaming preserves the emoji').toHaveBeenCalledWith('ui_rename_node', { nodeId: 'f', title: 'Infra ❤️ next' });
  });

  it('keeps the original title when the escaped rename field is accepted without edits', async () => {
    await show([folder('f', 'Sample\u202e')]);
    await menuEntry('Sample', 'Rename');
    expect(renameBox()!.closest<HTMLElement>('[role=treeitem]')!.draggable, 'the rename box disables dragging').toBe(false);
    expect(renameBox()!.value).toBe('Sample\u202e');
    await key(renameBox()!, 'Enter');
    expect(renames(), 'the escaped title is not sent').toEqual([]);
  });

  it.each([
    ['unknown', true], ['external', true], ['agent', true], ['user', false], ['app', false], ['assistant', false],
  ] as const)('sends the unchanged title of the source %s on F2 and Enter: %s', async (titleSource, sent) => {
    await show([{ ...folder('f', 'Billing'), titleSource }]);
    await act(async () => row('Billing').focus());
    await key(row('Billing'), 'F2');
    await key(renameBox()!, 'Enter');
    expect(renames(), 'the renames').toEqual(sent ? [{ nodeId: 'f', title: 'Billing' }] : []);
    expect(renameBox(), 'Enter ends the rename').toBeNull();
  });

  it('sends nothing when the user leaves the unchanged title with Escape', async () => {
    await show([folder('f', 'Billing')]);
    await menuEntry('Billing', 'Rename');
    await key(renameBox()!, 'Escape');
    expect(renames(), 'the renames').toEqual([]);
  });

  it.each([
    ['escapes', 'Billing\u202E'],
    ['cuts', `Billing ${'x'.repeat(4_096)}`],
    ['shows without its hidden character', `Billing${String.fromCodePoint(0xe0080)}`],
    ['shows on one line', 'Billing\nof May'],
  ])('sends nothing on Enter for an unchanged title of an agent that the tree %s, and the text that the user types', async (_label, title) => {
    await show([{ ...folder('f', title), titleSource: 'agent' }]);
    await menuEntry('Billing', 'Rename');
    await key(renameBox()!, 'Enter');
    expect(renames(), 'the user has not seen the stored title').toEqual([]);
    await menuEntry('Billing', 'Rename');
    await type(renameBox()!, 'Billing');
    await key(renameBox()!, 'Enter');
    expect(renames(), 'the edited title').toEqual([{ nodeId: 'f', title: 'Billing' }]);
  });

  it('sends nothing on Enter for an unchanged title that is wider than the rename box', async () => {
    await show([{ ...folder('f', 'Billing of the year'), titleSource: 'agent' }]);
    const enterAt = async (scrollWidth: number): Promise<void> => {
      await menuEntry('Billing', 'Rename');
      Object.defineProperties(renameBox()!, { clientWidth: { value: 80 }, scrollWidth: { value: scrollWidth } });
      await key(renameBox()!, 'Enter');
    };
    await enterAt(81);
    expect(renames(), 'the box shows a part of the title').toEqual([]);
    await enterAt(80);
    expect(renames(), 'the box shows the whole title').toEqual([{ nodeId: 'f', title: 'Billing of the year' }]);
  });

  it('opens the path to a new child after clearing a filter that expanded its ancestors', async () => {
    const nodes = [folder('top', 'Top'), folder('inside', 'Inside', 'top'), leaf('match', 'Match', 'inside')];
    const answer = await showWithNoteCommand(nodes, { session_refs_find: { leafIds: ['match'] } });
    useFakeTimers();
    await type(rendered!.container.querySelector('input')!, 'Match');
    await runTimers();
    await menuEntry('Inside', 'New Note');
    const fresh = leaf('fresh', 'New note', 'inside');
    await showNodes([...nodes, fresh]);
    await answer(fresh);
    expect(rowOf(renameBox()), 'the new child is visible and starts renaming').toBe('New note');
  });

  it('keeps a typed rename when its row unmounts and returns', async () => {
    const nodes = [folder('a', 'Work'), folder('b', 'Home')];
    await show(nodes); await menuEntry('Work', 'Rename'); await type(renameBox()!, 'My new title');
    const moved = [{ ...nodes[0]!, parentId: 'b' }, nodes[1]!];
    await showNodes(moved);
    expect(renameBox(), 'closed parent hides rename row').toBeNull();
    await act(async () => row('Home').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(renameBox()?.value, 'typed title survives remount').toBe('My new title');
    await key(renameBox()!, 'Enter');
    expect(fake.invoke, 'typed title is submitted').toHaveBeenCalledWith('ui_rename_node', { nodeId: 'a', title: 'My new title' });
  });

  it('keeps a rename box that opens while the tree still moves the focus after the rename before it', async () => {
    await show([folder('a', 'Work'), folder('b', 'Home')]);
    useFakeTimers();
    await menuEntry('Work', 'Rename');
    const first = renameBox();
    expect(first, 'the first rename box is open').not.toBeNull();
    await act(async () => void first!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(renameBox(), 'Enter ends the first rename').toBeNull();

    await menuEntry('Home', 'Rename');
    await runTimers();
    const second = renameBox();
    expect(second, 'the second rename box stays open after the tree moved its focus').not.toBeNull();
    expect(rowOf(second), 'it is the box of the row the user renames').toBe('Home');
    expect(document.activeElement, 'and it keeps the focus').toBe(second);
  });

  it('moves the focus to the row below on the down arrow, and back to the row when a rename ends', async () => {
    await show([folder('a', 'Work'), folder('b', 'Home')]);
    useFakeTimers();
    await act(async () => row('Work').focus());
    await key(row('Work'), 'ArrowDown');
    await runTimers();
    expect(document.activeElement, 'the down arrow moves the focus to Home').toBe(row('Home'));

    await menuEntry('Home', 'Rename');
    await runTimers();
    expect(document.activeElement, 'the rename box has the focus once the menu has closed').toBe(renameBox());
    await key(renameBox()!, 'Escape');
    await runTimers();
    expect(renameBox(), 'Escape ends the rename').toBeNull();
    expect(document.activeElement, 'the focus is back on the row').toBe(row('Home'));
  });

  it('gives the focus back to the row after F2 and Enter, so that the down arrow moves it on', async () => {
    await show([folder('a', 'Work'), folder('b', 'Home')]);
    useFakeTimers();
    await act(async () => row('Work').focus());
    await key(row('Work'), 'F2');
    expect(document.activeElement, 'F2 opens a rename box with the focus').toBe(renameBox());
    await key(renameBox()!, 'Enter');
    await runTimers();
    expect(renameBox(), 'Enter ends the rename').toBeNull();
    expect(document.activeElement, 'the focus is back on the row').toBe(row('Work'));
    await key(row('Work'), 'ArrowDown');
    await runTimers();
    expect(document.activeElement, 'the down arrow moves the focus to Home').toBe(row('Home'));
  });

  it('gives the focus to the row when Escape closes a menu opened on its rename box', async () => {
    await show([folder('a', 'Work'), folder('b', 'Home')]);
    useFakeTimers();
    await act(async () => row('Work').focus());
    await key(row('Work'), 'F2');
    await act(async () => void renameBox()!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
    await runTimers();
    const menu = document.querySelector('[role="menu"]');
    expect(menu?.contains(document.activeElement), 'the menu has the focus').toBe(true);
    await key(document.activeElement!, 'Escape');
    await runTimers();
    expect(document.querySelector('[role="menu"]'), 'Escape closes the menu').toBeNull();
    expect(document.activeElement, 'the focus is on the row').toBe(row('Work'));
    await key(row('Work'), 'ArrowDown');
    await runTimers();
    expect(document.activeElement, 'the down arrow moves the focus to Home').toBe(row('Home'));
  });

  it('starts renaming a new note at once when the tree showed its leaf before the answer of the command', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work')]);
    await menuEntry('Work', 'New Note');
    await showNodes([folder('f', 'Work'), fresh]);
    expect(renameBox(), 'no rename box before the answer').toBeNull();
    await answer(fresh);
    expect(renameBox(), 'the answer opens the rename box of the leaf the tree shows').not.toBeNull();
    expect(rowOf(renameBox()), 'in the row of the new leaf').toBe('Untitled note');
  });

  it('keeps the name the user types in the rename box of a new leaf when the answer of the command comes later', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work')]);
    await menuEntry('Work', 'New Note');
    await showNodes([folder('f', 'Work'), fresh]);
    await menuEntry('Untitled note', 'Rename');
    await type(renameBox()!, 'Plan');
    await answer(fresh);
    expect(renameBox()?.value, 'the rename box still holds what the user typed').toBe('Plan');
  });

  it('keeps the rename of another node when the answer of the command comes during it', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work'), folder('g', 'Home')]);
    await menuEntry('Work', 'New Note');
    await showNodes([folder('f', 'Work'), folder('g', 'Home'), fresh]);
    await menuEntry('Home', 'Rename');
    await answer(fresh);
    expect(rowOf(renameBox()), 'the rename box stays on the node the user renames').toBe('Home');
  });

  it('leaves the focus on an element outside the tree that the user went to before the answer of the command', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work')]);
    const editor = document.body.appendChild(document.createElement('textarea'));
    await menuEntry('Work', 'New Note');
    await showNodes([folder('f', 'Work'), fresh]);
    await act(async () => editor.focus());
    await answer(fresh);
    expect(renameBox(), 'no rename box opens').toBeNull();
    expect(document.activeElement, 'the focus stays where the user put it').toBe(editor);
  });

  it('starts renaming a new leaf when the focus is still outside the tree where it was when the user asked for the leaf', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work')]);
    const editor = document.body.appendChild(document.createElement('textarea'));
    await act(async () => editor.focus());
    await menuEntry('Work', 'New Note');
    await showNodes([folder('f', 'Work'), fresh]);
    expect(document.activeElement, 'the menu gave the focus back to the editor').toBe(editor);
    await answer(fresh);
    expect(rowOf(renameBox()), 'the rename box opens on the new leaf').toBe('Untitled note');
  });

  it('starts renaming a new leaf when the focus moved to another row of the tree before the answer of the command', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work'), folder('g', 'Home')]);
    await menuEntry('Work', 'New Note');
    await showNodes([folder('f', 'Work'), folder('g', 'Home'), fresh]);
    await act(async () => row('Home').focus());
    await answer(fresh);
    expect(rowOf(renameBox()), 'the rename box opens on the new leaf').toBe('Untitled note');
  });

  it('forgets the rename of a new leaf that never showed once the user creates another node', async () => {
    const fresh = leaf('n', 'Untitled note', 'f');
    const answer = await showWithNoteCommand([folder('f', 'Work')], { ui_create_folder: { ok: false, error: { code: 'failed', message: 'No folder' } } });
    await menuEntry('Work', 'New Note');
    await answer(fresh);
    await menuEntry('Work', 'New folder');
    await flush();
    await showNodes([folder('f', 'Work'), fresh]);
    await flush();
    expect(renameBox(), 'the leaf that shows late does not start renaming').toBeNull();
  });
});

describe('TreePane: the focus move of the tree', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the list to scroll to the focused row before it moves the focus there, as headless-tree does', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const scrollToItem = vi.fn();
    const tree = createTree<string>({
      rootItemId: 'root',
      getItemName: (item) => item.getItemData(),
      isItemFolder: () => false,
      dataLoader: { getItem: (id) => id, getChildren: (id) => (id === 'root' ? ['a', 'b'] : []) },
      features: [syncDataLoaderFeature, deferredFocusFeature],
      scrollToItem,
    });
    tree.setMounted(true);
    tree.rebuildTree();
    tree.getItemInstance('b').setFocused();
    tree.updateDomFocus();
    vi.advanceTimersByTime(1_000);
    expect(scrollToItem.mock.calls.map(([item]) => (item as ItemInstance<string>).getId()), 'one scroll to the focused row').toEqual(['b']);
  });

  it('does not scroll when the move is dropped because the focus went to another element', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const scrollToItem = vi.fn();
    const tree = createTree<string>({
      rootItemId: 'root',
      getItemName: (item) => item.getItemData(),
      isItemFolder: () => false,
      dataLoader: { getItem: (id) => id, getChildren: (id) => (id === 'root' ? ['a', 'b'] : []) },
      features: [syncDataLoaderFeature, deferredFocusFeature],
      scrollToItem,
    });
    tree.setMounted(true);
    tree.rebuildTree();
    const editor = document.body.appendChild(document.createElement('textarea'));
    tree.getItemInstance('b').setFocused();
    tree.updateDomFocus();
    editor.focus();
    vi.advanceTimersByTime(1_000);
    expect(scrollToItem, 'no scroll for a dropped move').not.toHaveBeenCalled();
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

  it('opens the tasks pane of the folder from the entry beside the inbox entry', async () => {
    await show([folder('f', 'Work')]);
    fake.respond('layout_get', {
      layoutId: 'default',
      revision: 1,
      layout: { instances: { main: { type: 'agide/surface-host', config: {} } }, arrangement: { tabs: { panes: ['main'] } } },
    });
    fake.respond('layout_apply', {});
    await openMenuEntry('Work', 'Open tasks for this folder');
    await flush();
    const applied = fake.invoke.mock.calls.filter(([id]) => id === 'layout_apply').map(([, input]) => input as { patch: { op: string; value?: { type?: string; config?: unknown } }[] });
    expect(applied.map((input) => input.patch[0]?.value), 'the patch adds a tasks pane scoped to the folder').toEqual([expect.objectContaining({ type: 'agide/tasks', config: { folderId: 'f' } })]);
    expect(rendered!.container.querySelector('.tree-error'), 'no failure is shown').toBeNull();
  });
});

describe('TreePane: a new mount', () => {
  it('shows a failed creation and no error when the user closes the folder dialog', async () => {
    fake = installFakeApi({
      ui_list_surface_types: { surfaceTypes: [{ id: 'mount', label: 'Mount' }] },
      mount_create: { ok: false, error: { code: 'failed', message: 'No folder access' } },
      swarm_list: { swarms: [] },
      agents_list: { agents: [], waitingSessions: [], settings: {} },
    });
    rendered = await render(createElement(TreePane, { nodes: [folder('f', 'Work')], loaded: true, onOpen: () => undefined }));
    await flush();
    const newMount = async (): Promise<void> => {
      await act(async () => void row('Work').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
      const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((candidate) => candidate.textContent === 'New Mount');
      if (entry === undefined) throw new Error('no menu entry New Mount');
      await act(async () => entry.click());
      await flush();
    };
    await newMount();
    expect(rendered!.container.querySelector('.tree-error')?.textContent, 'a failed creation is shown').toContain('No folder access');
    fake.respond('mount_create', { cancelled: true });
    await newMount();
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'mount_create'), 'the dialog was asked for twice').toHaveLength(2);
    expect(rendered!.container.querySelector('.tree-error'), 'a closed dialog is no failure').toBeNull();
  });
});

describe('TreePane: showing a node that is asked for', () => {
  it('opens the folders above a node that ui.focus_node names, and selects it', async () => {
    await show([folder('f', 'Set up'), leaf('n', 'Sign in', 'f', 'profile-setup')]);
    expect([...rendered!.container.querySelectorAll('.tree-item')].map((item) => item.textContent), 'the folder starts closed').toEqual(['Set up']);
    await act(async () => fake.emit({ type: 'ui.focus_node', nodeId: 'n' }));
    expect(row('Sign in').getAttribute('aria-selected'), 'the leaf shows and is selected').toBe('true');
    expect(row('Set up').getAttribute('aria-expanded'), 'its folder is open').toBe('true');
  });
});

it('checks the Labels command before opening the dialog for a session leaf', async () => {
  const { currentDialog, closeDialog } = await import('../dialogs/dialogStore');
  await show([leaf('n', 'Sample\u202e', null, 'claude-session')], { session_summary_get: null, session_labels_get: { labels: [] }, note_backlinks: { notes: [] } });
  const open = async () => {
    await act(async () => { row('Sample').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
    const entry = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(e => e.textContent === 'Labels…');
    expect(entry, 'the session menu offers Labels').toBeDefined();
    await act(async () => entry!.click());
  };
  try {
    expect(row('Sample').textContent).toContain('Sample\\u{202E}');
    fake.respond('session_labels_open', { ok: false, error: { message: 'Session missing' } });
    await open();
    expect(currentDialog()).toBeNull();
    expect(rendered!.container.querySelector('.tree-error')?.textContent).toContain('Session missing');
    fake.respond('session_labels_open', () => Promise.reject(new Error('Connection closed')));
    await open();
    expect(currentDialog()).toBeNull();
    expect(rendered!.container.querySelector('.tree-error')?.textContent).toContain('Connection closed');
    fake.respond('session_labels_open', { opened: true });
    await open();
    expect(fake.invoke).toHaveBeenCalledWith('session_labels_open', { nodeId: 'n' });
    expect(currentDialog()).toEqual({ kind: 'session-labels', sessionId: 's-n', title: 'Sample\u202e' });
  } finally { closeDialog(); }
});


describe('TreePane: assistant actions', () => {
  const assistant = { offered: true, status: 'ready', unreadable: false, unretired: [], state: { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS } };
  const nodes: TreeNode[] = [{ ...folder('a', 'Assistant'), sealedBy: 'assistant' } as TreeNode, leaf('prefs', 'Preferences', 'a'), folder('work', 'Work')];
  const menu = async (title: string) => {
    await act(async () => void row(title).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  const choose = async (title: string, label: string) => {
    const entry = (await menu(title)).find(e => e.textContent === label)!;
    await act(async () => entry.click());
  };
  it('offers assistant entries on the sealed folder and its leaf only', async () => {
    await show(nodes, { assistant_state: assistant });
    expect((await menu('Assistant')).map(e => e.textContent), 'sealed folder actions').toEqual(expect.arrayContaining(['Start fresh', 'Turn off', 'Turn off and remove…']));
    await act(async () => row('Assistant').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect((await menu('Preferences')).map(e => e.textContent), 'sealed leaf actions').toEqual(expect.arrayContaining(['Start fresh', 'Turn off', 'Turn off and remove…']));
    expect((await menu('Work')).map(e => e.textContent), 'other folder excludes assistant actions').not.toContain('Start fresh');
  });
  it('opens Activity from the Assistant folder and reports a layout refusal', async () => {
    const layout = { schemaVersion: 1, revision: 1, id: 'default', title: 'Default', instances: { main: { type: 'agide/surface-host', version: '^1', configVersion: 1, config: {} } }, arrangement: { tabs: { panes: ['main'], active: 'main' } } };
    await show(nodes, { assistant_state: assistant, layout_get: { layout, layoutId: 'default', revision: 1 }, layout_apply: {} });
    expect((await menu('Work')).map(entry => entry.textContent), 'ordinary folder has no Activity').not.toContain('Activity');
    await choose('Assistant', 'Activity');
    expect(fake.invoke, 'Activity opens').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ expectedRevision: 1 }));
    fake.respond('layout_apply', { ok: false, error: { code: 'failed', message: 'Layout changed' } });
    await choose('Assistant', 'Activity');
    expect(rendered!.container.querySelector('.tree-error')?.textContent, 'layout failure visible').toContain('Layout changed');
  });
  it('opens the fresh leaf and shows command refusals', async () => {
    await show(nodes, { assistant_state: assistant, assistant_restart_fresh: { leafId: 'fresh' }, assistant_disable: { ok: false, error: { code: 'refused', message: 'Cannot stop' } } });
    const onOpen = vi.fn();
    await rendered!.rerender(createElement(TreePane, { nodes, loaded: true, onOpen }));
    await choose('Assistant', 'Start fresh');
    expect(onOpen, 'fresh leaf opened').toHaveBeenCalledWith('fresh');
    await choose('Assistant', 'Turn off');
    expect(rendered!.container.querySelector('.tree-error')?.textContent, 'command refusal visible').toBe('Cannot stop');
  });
  it('opens removal confirmation without sending a command and turns on only on a click', async () => {
    await show(nodes, { assistant_state: { ...assistant, state: { ...assistant.state, enabled: false }, status: 'off' } });
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'assistant_enable'), 'no automatic enable').toEqual([]);
    fake.respond('assistant_enable', { ...assistant, state: { ...assistant.state, leafId: 'enabled-leaf' } });
    const onOpen = vi.fn();
    await rendered!.rerender(createElement(TreePane, { nodes, loaded: true, onOpen }));
    await choose('Assistant', 'Turn on');
    expect(onOpen, 'Turn on opens new leaf').toHaveBeenCalledWith('enabled-leaf');
    expect(fake.invoke, 'turn on command').toHaveBeenCalledWith('assistant_enable', {});
    fake.invoke.mockClear();
    await choose('Assistant', 'Turn off and remove…');
    expect(currentDialog(), 'remove dialog opened').toEqual({ kind: 'assistant-remove' });
    expect(fake.invoke.mock.calls.filter(([id]) => id.startsWith('assistant_') || id === 'ui_remove_node'), 'opening removal sends no assistant or removal command').toEqual([]);
  });
  it('does not ask before the seal refuses note deletion', async () => {
    await show(nodes, { ui_remove_node: { ok: false, error: { code: 'refused', message: 'Use the assistant settings to remove this folder' } } });
    await act(async () => row('Assistant').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    await pressDelete('Preferences');
    expect(confirm, 'sealed deletion asks no question').not.toHaveBeenCalled();
    expect(removed(), 'sealed deletion reaches command').toEqual([{ nodeId: 'prefs' }]);
    expect(rendered!.container.querySelector('.tree-error')?.textContent, 'seal refusal visible').toContain('assistant settings');
  });
});

it('stops a multiple-node keyboard drop at the first refusal', async () => {
  let moves = 0;
  await show([folder('one', 'One'), folder('two', 'Two'), { ...folder('a', 'Assistant'), sealedBy: 'assistant' } as TreeNode], {
    ui_move_node: () => ++moves === 1 ? { ok: false, error: { code: 'refused', message: 'Assistant folder is sealed' } } : {},
  });
  const first = row('One');
  await act(async () => { first.focus(); first.click(); });
  await act(async () => row('Two').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, metaKey: true })));
  expect(rendered!.container.querySelectorAll('[aria-selected="true"]'), 'two nodes selected for drag').toHaveLength(2);
  const send = async (target: EventTarget, type: string, code: string) => act(async () => {
    target.dispatchEvent(new KeyboardEvent(type, { code, key: code, bubbles: true, cancelable: true }));
  });
  for (const code of ['ControlLeft', 'ShiftLeft', 'KeyD']) await send(row('Two'), 'keydown', code);
  for (const code of ['KeyD', 'ShiftLeft', 'ControlLeft']) await send(document, 'keyup', code);
  for (const code of ['ArrowDown', 'Enter']) {
    await send(row('Two'), 'keydown', code);
    await send(document, 'keyup', code);
  }
  await flush();
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'ui_move_node'), 'first refusal stops the move batch').toHaveLength(1);
  expect(rendered!.container.querySelector('.tree-error')?.textContent, 'refusal retained').toBe('Assistant folder is sealed');
});

it('keeps modifier-click selection without opening a node', async () => {
  const nodes = [folder('a', 'Alpha'), folder('b', 'Beta'), folder('c', 'Gamma')];
  await show(nodes);
  const opened = vi.fn();
  await rendered!.rerender(createElement(TreePane, { nodes, loaded: true, onOpen: opened }));
  await act(async () => row('Alpha').click());
  opened.mockClear();
  await act(async () => { row('Beta').dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })); });
  expect(opened, 'a modifier click selects without opening').not.toHaveBeenCalled();
  expect([row('Alpha'), row('Beta')].map((element) => element.dataset['selected']), 'both rows stay selected').toEqual(['true', 'true']);
});

it('uses the displayed title as the accessible row name', async () => {
  await show([folder('f', 'Title\u202ehidden')]);
  const item = rendered!.container.querySelector('.tree-item')!;
  expect(item.getAttribute('aria-label'), 'the accessible name matches the escaped title').toBe(item.querySelector('.tree-title')!.textContent);
  expect(item.getAttribute('aria-label'), 'the accessible name contains no direction override').not.toContain('\u202e');
});
