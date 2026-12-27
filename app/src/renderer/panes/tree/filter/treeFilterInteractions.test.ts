// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../../../core/tree/types';
import { installFakeApi } from '../../../testing/fakeApi';
import { render } from '../../../testing/render';
import { TreePane } from '../../TreePane';

vi.mock('../FolderDecorations', () => ({ FolderDecorations: () => null }));
vi.mock('../SwarmDecorations', () => ({ SwarmFolderDecorations: () => null }));
vi.mock('../leafDecorations', () => ({ LeafDecorations: () => null }));

const folder = (id: string, title: string, parentId: string | null = null): TreeNode =>
  ({ id, title, parentId, kind: 'folder', titleSource: 'unknown', order: 0 });
const leaf = (id: string, title: string, parentId: string | null = null, surfaceType = 'claude-session'): TreeNode =>
  ({ id, title, parentId, kind: 'leaf', titleSource: 'unknown', order: 0, surfaceType, surfaceId: 's-' + id });
const key = (element: HTMLElement, key: string) => act(async () => {
  element.focus();
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});
const type = (box: HTMLInputElement, value: string) => act(async () => {
  box.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, value);
  box.dispatchEvent(new Event('input', { bubbles: true }));
});
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });

async function show(nodes: TreeNode[], find: unknown = { leafIds: [] }, responders: Record<string, unknown> = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const api = installFakeApi({ ui_list_surface_types: { surfaceTypes: [] }, session_refs_find: find, ui_remove_node: {},
    agents_list: { agents: [], waitingSessions: [], settings: {} }, ...responders });
  const tree = (nodes: TreeNode[]) => createElement(TreePane, { nodes, loaded: true, onOpen: () => {} });
  const view = await render(tree(nodes));
  const rows = () => [...view.container.querySelectorAll<HTMLElement>('[role=treeitem]')];
  const row = (title: string) => rows().find(r => r.getAttribute('aria-label') === title)!;
  const titles = () => rows().map(r => r.getAttribute('aria-label'));
  const [text, ref] = view.container.querySelectorAll<HTMLInputElement>('.tree-filter-bar input');
  return { view, api, rows, row, titles, text: text!, ref: ref!, update: (next: TreeNode[]) => view.rerender(tree(next)) };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each(['Backspace', 'Delete'])('%s on filter controls or the Labels menu keeps the focused session', async keyName => {
  const t = await show([leaf('b', 'Blue')]);
  try {
    await act(async () => t.row('Blue').click());
    const controls = [...t.view.container.querySelectorAll<HTMLElement>('.tree-filter-bar input, .tree-filter-bar button')];
    expect(controls).toHaveLength(6);
    for (const control of controls) {
      await key(control, keyName);
      expect.soft(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node'), control.textContent || control.id).toEqual([]);
      t.api.invoke.mockClear();
    }
    await act(async () => { t.row('Blue').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
    const trigger = t.view.container.querySelector<HTMLElement>('[aria-haspopup="menu"]')!;
    await key(trigger, keyName);
    expect(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node'), 'dialog menu trigger').toEqual([]);
    const labels = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(item => item.textContent === 'Labels…')!;
    await key(labels, keyName);
    expect(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node'), 'Labels menu').toEqual([]);
    expect(t.titles()).toEqual(['Blue']);
  } finally { await t.view.unmount(); }
});

it.each(['input', 'textarea', 'select'])('leaves deletion keys in a row %s control', async tag => {
  const t = await show([leaf('b', 'Blue')]);
  try {
    await act(async () => t.row('Blue').click());
    const control = t.row('Blue').appendChild(document.createElement(tag));
    for (const name of ['Backspace', 'Delete']) await key(control, name);
    expect(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node')).toEqual([]);
  } finally { await t.view.unmount(); }
});

it.each(['Backspace', 'Delete'])('%s on Dismiss and Re-link keeps the selected session', async name => {
  const nodes = [leaf('slate', 'Slate'), leaf('pear', 'Pear'), leaf('files', 'Files', null, 'mount')];
  const agent = { sessionId: 's-pear', agentKey: 'indexer', origin: 'session-started', label: 'Indexer',
    state: 'failed', startedAt: '2025-01-01T00:00:00Z' };
  const t = await show(nodes, undefined, { agents_list: { agents: [agent], waitingSessions: [], settings: {} },
    mount_get: { mount: { id: 's-files', state: 'missing' } } });
  try {
    await act(async () => t.row('Slate').click());
    expect(t.row('Slate').getAttribute('aria-selected')).toBe('true');
    for (const selector of ['button[aria-label="Dismiss Indexer"]', 'button[data-testid="mount-relink"]']) {
      const button = t.view.container.querySelector<HTMLButtonElement>(selector)!;
      await key(button, name);
      expect(document.activeElement).toBe(button);
      expect.soft(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node'), selector).toEqual([]);
      t.api.invoke.mockClear();
    }
  } finally { await t.view.unmount(); }
});

it('removes the focused node on a deletion key at a tree row or at the tree container only', async () => {
  const t = await show([leaf('a', 'Amber'), leaf('b', 'Blue')]);
  try {
    const row = t.row('Blue');
    const tree = t.view.container.querySelector<HTMLElement>('[role=tree]')!;
    const removals = () => t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node').map(([, input]) => input);
    await act(async () => row.click());
    await key(row.querySelector<HTMLElement>('.tree-title')!, 'Delete');
    expect(removals(), 'a row decoration').toEqual([]);
    await key(tree, 'Delete');
    expect(removals(), 'the tree container').toEqual([{ nodeId: 'b' }]);
    t.api.invoke.mockClear();
    await key(row, 'Backspace');
    expect(removals(), 'a tree row').toEqual([{ nodeId: 'b' }]);
  } finally { await t.view.unmount(); }
});

const element = (tag: string, attributes: Record<string, string> = {}) => {
  const created = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) created.setAttribute(name, value);
  return created;
};
const controls: Record<string, () => HTMLElement> = {
  button: () => element('button'),
  'a[href]': () => element('a', { href: '#top' }),
  input: () => element('input'),
  textarea: () => element('textarea'),
  select: () => element('select'),
  '[contenteditable]': () => element('div', { contenteditable: 'true' }),
  '[role=button]': () => element('div', { role: 'button' }),
  '[role=menuitem]': () => element('div', { role: 'menuitem' }),
};

it.each(Object.keys(controls))('ignores deletion keys at a tree row inside %s', async selector => {
  const t = await show([leaf('b', 'Blue')]);
  const outer = controls[selector]!();
  try {
    expect(outer.matches(selector), 'the wrapper is the control it stands for').toBe(true);
    await act(async () => t.row('Blue').click());
    t.view.container.before(outer);
    outer.append(t.view.container);
    for (const name of ['Backspace', 'Delete']) await key(t.row('Blue'), name);
    expect(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node')).toEqual([]);
  } finally {
    await t.view.unmount();
    outer.remove();
  }
});

it('Backspace on a focused note row asks before removing it', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const t = await show([leaf('n', 'Plan', null, 'note')]);
  try {
    await act(async () => t.row('Plan').click());
    await key(t.row('Plan'), 'Backspace');
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('"Plan"'));
    expect(t.api.invoke.mock.calls.filter(([id]) => id === 'ui_remove_node')).toEqual([]);
  } finally { await t.view.unmount(); }
});

it('keeps a visible tab stop and the hidden selection while typing', async () => {
  const t = await show([leaf('b', 'Blue'), leaf('a', 'Amber')], { leafIds: ['a'] });
  try {
    await act(async () => t.row('Blue').click());
    expect(t.row('Blue').getAttribute('aria-selected')).toBe('true');
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    await type(t.text, 'Amber');
    await settle();
    expect(t.rows().filter(row => row.tabIndex === 0)).toEqual([t.row('Amber')]);
    expect(document.activeElement).toBe(t.text);
    expect(scroll).not.toHaveBeenCalled();
    expect(t.row('Amber').getAttribute('aria-selected')).toBe('false');
    await key(t.text, 'Escape');
    expect(t.row('Blue').getAttribute('aria-selected')).toBe('true');
    expect(t.rows().filter(row => row.tabIndex === 0)).toHaveLength(1);
    expect(document.activeElement).toBe(t.text);
  } finally { await t.view.unmount(); }
});

it('shows whole matching folder subtrees only for a settled text-only query', async () => {
  const t = await show([folder('outer', 'Outer'), folder('p', 'Project', 'outer'), folder('e', 'Empty', 'p'),
    folder('s', 'Other', 'outer'), folder('p2', 'Project two'), leaf('a', 'Amber', 'p')], { leafIds: ['a'] });
  try {
    const whole = ['Outer', 'Project', 'Empty', 'Amber', 'Project two'];
    await type(t.text, '  pRoJect ');
    await settle();
    expect(t.titles()).toEqual(whole);
    await type(t.ref, 'sample/repo#2');
    expect(t.titles(), 'the pending reference keeps the accepted folder matches').toEqual(whole);
    await settle();
    expect(t.titles()).toEqual(['Outer', 'Project', 'Amber']);
    await type(t.ref, '');
    await act(async () => [...t.view.container.querySelectorAll('button')].find(b => b.textContent === 'review')!.click());
    await settle();
    expect(t.titles()).toEqual(['Outer', 'Project', 'Amber']);
  } finally { await t.view.unmount(); }
});

it('keeps a manual collapse across tree and result refreshes for the same criteria', async () => {
  const nodes = [folder('f', 'Folder'), leaf('a', 'Amber', 'f'), folder('other', 'Other'), folder('fresh', 'Fresh')];
  const t = await show(nodes, { leafIds: ['a'] });
  const expanded = (title: string) => t.row(title).getAttribute('aria-expanded');
  const toggle = (title: string) => act(async () => { t.row(title).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  try {
    await toggle('Other');
    await toggle('Folder');
    await type(t.text, 'Amber');
    await settle();
    expect(expanded('Folder')).toBe('true');
    await toggle('Folder');
    expect(expanded('Folder')).toBe('false');
    await t.update([...nodes, leaf('b', 'Blue')]);
    expect(expanded('Folder'), 'tree refresh').toBe('false');
    await settle();
    expect(expanded('Folder'), 'result refresh').toBe('false');
    t.api.respond('session_refs_find', { leafIds: ['a', 'c'] });
    await t.update([...nodes, leaf('b', 'Blue'), leaf('c', 'Amber two', 'fresh')]);
    await settle();
    expect([expanded('Folder'), expanded('Fresh')], 'a new matching path opens beside the collapsed folder').toEqual(['false', 'true']);
    await type(t.text, 'Amb');
    await settle();
    expect(expanded('Folder'), 'new criteria expand the matching path').toBe('true');
    await key(t.text, 'Escape');
    expect([expanded('Folder'), expanded('Other')], 'F4 restores the user expansion').toEqual(['false', 'true']);
    await type(t.text, 'Amber');
    await settle();
    expect(expanded('Folder'), 'clearing releases the previous collapse').toBe('true');
  } finally { await t.view.unmount(); }
});

it('sends the search after the wait although the tree keeps changing during it', async () => {
  const nodes = [folder('f', 'Workspace'), leaf('o', 'Orchid', 'f')];
  const t = await show(nodes, { leafIds: ['o'] });
  try {
    await type(t.text, 'orchid');
    for (let step = 1; step <= 6; step++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(40); });
      await t.update([...nodes, leaf('x' + step, 'Extra ' + step)]);
    }
    expect(t.api.invoke.mock.calls.filter(([id]) => id === 'session_refs_find'), 'one request after 200 ms of changes').toHaveLength(1);
    await settle();
    expect(t.titles(), 'the follow-up search shows the match').toEqual(['Workspace', 'Orchid']);
  } finally { await t.view.unmount(); }
});

it('shows a reply although the tree keeps changing while the request is outstanding', async () => {
  const nodes = [folder('f', 'Workspace'), leaf('o', 'Orchid', 'f')];
  const t = await show(nodes, { leafIds: ['o'] });
  t.api.respond('session_refs_find', () => new Promise(resolve => { window.setTimeout(() => resolve({ leafIds: ['o'] }), 100); }));
  try {
    await type(t.text, 'orchid');
    for (let step = 1; step <= 25; step++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(40); });
      await t.update([...nodes, leaf('x' + step, 'Extra ' + step)]);
    }
    expect(t.titles(), 'the reply of an outstanding request is shown').toEqual(['Workspace', 'Orchid']);
  } finally { await t.view.unmount(); }
});

it('searches once for new criteria typed after a change that left the old result stale', async () => {
  const nodes = [folder('f', 'Workspace'), leaf('o', 'Orchid', 'f'), leaf('w', 'Willow', 'f')];
  const t = await show(nodes, { leafIds: ['o'] });
  t.api.respond('session_refs_find', () => new Promise(resolve => { window.setTimeout(() => resolve({ leafIds: ['w'] }), 100); }));
  const searches = () => t.api.invoke.mock.calls.filter(([id]) => id === 'session_refs_find').length;
  try {
    await type(t.text, 'orchid');
    await act(async () => { await vi.advanceTimersByTimeAsync(220); });
    expect(searches(), 'the first request is outstanding').toBe(1);
    await t.update([...nodes, leaf('x', 'Extra')]);
    await type(t.text, 'willow');
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(searches(), 'one request per set of criteria').toBe(2);
    expect(t.titles(), 'the reply of the new criteria is shown').toEqual(['Workspace', 'Willow']);
  } finally { await t.view.unmount(); }
});

it('releases a collapse when the filter is cleared and the same criteria are typed again', async () => {
  const nodes = [folder('f', 'Workspace'), leaf('o', 'Orchid', 'f')];
  const t = await show(nodes, { leafIds: ['o'] });
  try {
    await type(t.text, 'orchid');
    await settle();
    await act(async () => { t.row('Workspace').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(t.titles(), 'collapsed under the criteria').toEqual(['Workspace']);
    await key(t.text, 'Escape');
    await type(t.text, 'orchid');
    await settle();
    expect(t.titles(), 'the same criteria after clearing start from the matching path').toEqual(['Workspace', 'Orchid']);
  } finally { await t.view.unmount(); }
});

it('releases a collapse when an invalid reference replaces the criteria and the criteria return', async () => {
  const nodes = [folder('f', 'Workspace'), leaf('o', 'Orchid', 'f')];
  const t = await show(nodes, { leafIds: ['o'] });
  try {
    await type(t.text, 'orchid');
    await settle();
    await act(async () => { t.row('Workspace').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(t.titles(), 'collapsed under the criteria').toEqual(['Workspace']);
    await type(t.ref, 'not a reference');
    expect(t.titles(), 'an invalid reference shows nothing').toEqual([]);
    await type(t.ref, '');
    await settle();
    expect(t.titles(), 'the original criteria after the invalid view start from the matching path').toEqual(['Workspace', 'Orchid']);
  } finally { await t.view.unmount(); }
});

it('keeps the settled folder collapsed until a replacement search succeeds', async () => {
  const nodes = [folder('f', 'Workspace'), leaf('o', 'Orchid', 'f'), leaf('w', 'Willow', 'f')];
  const t = await show(nodes, { leafIds: ['o'] });
  try {
    await type(t.text, 'orchid');
    await settle();
    expect(t.titles()).toEqual(['Workspace', 'Orchid']);
    await act(async () => { t.row('Workspace').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(t.titles()).toEqual(['Workspace']);

    let reply!: (result: unknown) => void;
    t.api.respond('session_refs_find', () => new Promise(resolve => { reply = resolve; }));
    await type(t.text, 'willow');
    expect(t.titles(), 'debounce').toEqual(['Workspace']);
    await settle();
    expect(t.titles(), 'request in flight').toEqual(['Workspace']);
    const lateReply = reply;
    await type(t.text, 'will');
    await settle();
    await act(async () => lateReply({ leafIds: ['w'] }));
    expect(t.titles(), 'cancelled reply').toEqual(['Workspace']);
    await act(async () => reply({ ok: false, error: { message: 'Unavailable' } }));
    expect(t.view.container.textContent).toContain('The tree is unfiltered.');
    await type(t.text, 'orchid');
    await settle();
    await act(async () => reply({ leafIds: ['o'] }));
    expect(t.titles(), 'retry of the settled criteria after a failure').toEqual(['Workspace']);
    await type(t.text, 'willow');
    await settle();
    await act(async () => reply({ leafIds: ['w'] }));
    expect(t.titles(), 'accepted replacement').toEqual(['Workspace', 'Willow']);
  } finally { await t.view.unmount(); }
});

it('keeps a legacy chain usable after a deep focus request and a matching filter', async () => {
  const nodes = Array.from({ length: 20000 }, (_, i) => folder(String(i), `old ${i}`, i ? String(i - 1) : null));
  const t = await show(nodes);
  try {
    await act(async () => t.api.emit({ type: 'ui.focus_node', nodeId: '19999' }));
    expect(t.rows().length, 'focus reveals a bounded prefix without exhausting the renderer stack').toBe(129);
    await type(t.text, 'old');
    await settle();
    expect(t.rows().length, 'matching every folder keeps the expansion bounded').toBe(129);
  } finally { await t.view.unmount(); }
});
