// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../core/tree/types';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { TreeBlock } from './TreeBlock';

vi.mock('./tree/leafDecorations', () => ({ LeafDecorations: () => null }));

const leaf = (id: string, title: string, order: number): TreeNode => ({ kind: 'leaf', id, parentId: null, title, titleSource: 'unknown', order, surfaceType: 'note', surfaceId: `s-${id}` });

let view: Rendered;
let fake: FakeApi;
/** The nodes of all focus requests, and the ones whose event has not come back. */
let requested: string[];
let waiting: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  requested = [];
  waiting = [];
  fake = installFakeApi({
    ui_list_surface_types: { surfaceTypes: [] },
    ui_list_tree: { nodes: [leaf('a', 'Blue', 0), leaf('b', 'Green', 1), leaf('c', 'Red', 2)] },
    session_refs_find: { leafIds: ['a'] },
    ui_focus_node: ({ nodeId }: { nodeId: string }) => {
      requested.push(nodeId);
      waiting.push(nodeId);
      return { focused: nodeId };
    },
  });
  view = await render(createElement(TreeBlock, { instanceId: 'tree', config: {}, inputs: {} }));
});
afterEach(async () => {
  await view.unmount();
  vi.useRealTimers();
});

const rows = () => [...view.container.querySelectorAll<HTMLElement>('[role=treeitem]')];
const titles = () => rows().map(row => row.getAttribute('aria-label'));
const selected = () => rows().filter(row => row.dataset['selected'] === 'true').map(row => row.getAttribute('aria-label'));
const click = (title: string) => act(async () => rows().find(row => row.getAttribute('aria-label') === title)!.click());
const focusEvent = (nodeId: string) => act(async () => fake.emit({ type: 'ui.focus_node', nodeId }));
/** Brings the waiting focus events in the order of the requests, also those of requests that an event causes. */
async function deliver(most = 10) {
  for (let sent = 0; sent < most && waiting.length > 0; sent += 1) await focusEvent(waiting.shift()!);
}

it('settles on the second node when two clicks are sent before the first focus event comes back', async () => {
  await click('Blue');
  await click('Green');
  await deliver();
  expect(requested, 'one request for each click').toEqual(['a', 'b']);
  expect(selected(), 'the node of the last click is selected').toEqual(['Green']);
});

it('settles on the clicked node when the focus event of another sender comes before the event of the click', async () => {
  await click('Blue');
  await focusEvent('c');
  await deliver();
  expect(requested, 'the event of the other sender causes no request').toEqual(['a']);
  expect(selected(), 'the clicked node is selected').toEqual(['Blue']);
});

it('asks for a clicked node again after another node had the focus', async () => {
  await click('Blue');
  await deliver();
  await focusEvent('b');
  await click('Blue');
  await deliver();
  expect(requested, 'the second click on the node sends a request').toEqual(['a', 'a']);
  expect(selected(), 'the clicked node is selected').toEqual(['Blue']);
});

it('keeps a title filter that hides the selected node after two clicks that crossed', async () => {
  await click('Blue');
  await click('Green');
  await deliver();
  const text = view.container.querySelector<HTMLInputElement>('.tree-filter-bar input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(text, 'blue');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  await deliver();
  expect(text.value, 'the filter text stays').toBe('blue');
  expect(titles(), 'only the matching row shows').toEqual(['Blue']);
});

it('keeps a title that is typed before the focus event of a click comes back', async () => {
  await click('Green');
  const text = view.container.querySelector<HTMLInputElement>('.tree-filter-bar input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(text, 'blue');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await deliver();
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(text.value, 'the filter text stays').toBe('blue');
  expect(titles(), 'only the matching row shows').toEqual(['Blue']);
});

it('opens a folder without revealing the surface', async () => {
  const { onShowSurface } = await import('../layout/showSurface');
  await view.unmount();
  fake.respond('swarm_list', { swarms: [] }); fake.respond('agents_list', { agents: [] });
  fake.respond('ui_list_tree', { nodes: [{ kind: 'folder', id: 'folder', title: 'Folder', parentId: null, order: 0 }] });
  view = await render(createElement(TreeBlock, { instanceId: 'tree', config: {}, inputs: {} }));
  const shown = vi.fn(); const stop = onShowSurface(shown);
  try { await click('Folder'); expect(requested).toEqual(['folder']); expect(shown).not.toHaveBeenCalled(); } finally { stop(); }
});
