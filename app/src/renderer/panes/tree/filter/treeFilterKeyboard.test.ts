// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../../../core/tree/types';
import { installFakeApi, type FakeApi } from '../../../testing/fakeApi';
import { flush, render, type Rendered } from '../../../testing/render';

vi.mock('../FolderDecorations', () => ({ FolderDecorations: () => null }));
vi.mock('../SwarmDecorations', () => ({ SwarmFolderDecorations: () => null }));
vi.mock('../leafDecorations', () => ({ LeafDecorations: () => null }));
vi.mock('../AgentRows', () => ({ AgentRows: () => null }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
/** A terminal with a text area that takes the keyboard and hands on what is typed, as xterm has. */
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    parser = { registerCsiHandler() {} };
    private readonly area = document.createElement('textarea');
    loadAddon() {}
    write() {}
    open(host: HTMLElement) { host.append(this.area); }
    focus() { this.area.focus(); }
    dispose() { this.area.remove(); }
    onData(listener: (data: string) => void) {
      this.area.addEventListener('input', () => listener(this.area.value));
      return { dispose() {} };
    }
    onResize() { return { dispose() {} }; }
  },
}));

const { watchKeyboard } = await import('../../openNode');
const { SurfacePane } = await import('../../SurfacePane');
const { TreeBlock } = await import('../../TreeBlock');

const session = (id: string, title: string, order: number): TreeNode =>
  ({ kind: 'leaf', id, parentId: null, title, titleSource: 'user', order, surfaceType: 'claude-session', surfaceId: 's-' + id });

let view: Rendered;
let api: FakeApi;
let answerOutput: () => void;
let answerClick: () => void;
let stop: () => void;

const screen = (node?: TreeNode) => createElement('div', null,
  createElement(TreeBlock, { instanceId: 'tree', config: {}, inputs: {} }), createElement(SurfacePane, { node }));
const rows = () => [...view.container.querySelectorAll<HTMLElement>('[role=treeitem]')];
const titles = () => rows().map(row => row.getAttribute('aria-label'));
const field = () => view.container.querySelector<HTMLInputElement>('.tree-filter-bar input')!;
/** Enters text into the element that has the keyboard. */
const typeText = (value: string) => act(async () => {
  const target = document.activeElement as HTMLInputElement | HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target) as object, 'value')!.set!.call(target, value);
  target.dispatchEvent(new Event('input', { bubbles: true }));
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  api = installFakeApi({
    ui_list_surface_types: { surfaceTypes: [] },
    ui_list_tree: { nodes: [session('a', 'Fix login', 0), session('b', 'Review upload', 1)] },
    session_refs_find: { leafIds: ['b'] },
    ui_focus_node: () => new Promise<void>(resolve => { answerClick = resolve; }),
    session_read_output: () => new Promise(resolve => { answerOutput = () => resolve({ session: { id: 's-a', status: 'idle' }, data: '' }); }),
  });
  stop = watchKeyboard();
  view = await render(screen());
});
afterEach(async () => {
  stop();
  await view.unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const clicked = session('a', 'Fix login', 0);
/** What follows a click on a session row, in this order. The filter can get the keyboard before each of them. */
const steps = {
  'the app answers the click': () => act(async () => {
    api.emit({ type: 'ui.focus_node', nodeId: clicked.id });
    answerClick();
  }),
  'the terminal opens': () => view.rerender(screen(clicked)),
  'its output comes': () => act(async () => answerOutput()),
};
it.each(Object.keys(steps))('filters by a title when the filter gets the keyboard after a click on a session, before %s', async (moment) => {
  await act(async () => {
    rows()[0]!.focus();
    rows()[0]!.click();
  });
  for (const [name, step] of Object.entries(steps)) {
    if (name === moment) await act(async () => field().focus());
    await step();
  }
  await flush();
  await typeText('upload');
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(field().value, 'the filter holds the text').toBe('upload');
  expect(api.invoke.mock.calls.filter(([id]) => id === 'session_write'), 'the session gets no input').toEqual([]);
  expect(titles(), 'only the matching row shows').toEqual(['Review upload']);
});

it('gives the keyboard to the terminal of the clicked session when the filter had it before the click', async () => {
  await act(async () => {
    field().focus();
    rows()[0]!.focus();
    rows()[0]!.click();
  });
  for (const step of Object.values(steps)) await step();
  await flush();
  expect(document.activeElement?.closest('[data-testid=terminal-host]'), 'the terminal has the keyboard').not.toBeNull();
});
