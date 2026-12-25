// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TreeNode } from '../../../../core/tree/types';
import { installFakeApi } from '../../../testing/fakeApi';
import { render } from '../../../testing/render';
import { TreePane } from '../../TreePane';
import { randomFor, seedChunks } from '../../../testing/sessionLabelSeeds';

vi.mock('../FolderDecorations', () => ({ FolderDecorations: () => null }));
vi.mock('../SwarmDecorations', () => ({ SwarmFolderDecorations: () => null }));
vi.mock('../leafDecorations', () => ({ LeafDecorations: () => null }));
vi.mock('../AgentRows', () => ({ AgentRows: () => null }));

const choices = [
  'type text', 'type pull request', 'type invalid reference', 'type Jira', 'choose relation', 'escape',
  'toggle folder', 'rename leaf', 'add or remove leaf', 'change labels', 'advance clock', 'answer',
  'fail', 'focus hidden node', 'select node', 'create node', 'remount',
] as const;

type Query = { text?: string; ref?: string; relation?: string };
type Call = { id: string; finish: (fail: boolean) => void; done: boolean };
const jira = 'DEMO-' + 7;
const pr = 'sample/project#4';
const leaf = (id: string, title: string, parentId: string | null): TreeNode =>
  ({ id, title, parentId, kind: 'leaf', titleSource: 'unknown', order: 0, surfaceType: 'claude-session', surfaceId: 's-' + id });
afterEach(() => vi.useRealTimers());

async function sequence(seed: number) {
  const pick = randomFor(seed);
  const folder = (id: string, title: string, parentId: string | null): TreeNode =>
    ({ id, title, parentId, kind: 'folder', titleSource: 'unknown', order: 0 });
  let nodes: TreeNode[] = [folder('f', 'Folder', null), leaf('a', 'Amber', 'f'), leaf('b', 'Blue', null),
    folder('project', 'Project', pick(2) ? 'f' : null), folder('nested', 'Project nested', 'project'),
    folder('empty', 'Empty', pick(2) ? 'nested' : 'project'), folder('other', 'Other', null)];
  const labels = new Map([['a', { key: jira, relation: 'mentioned' }], ['b', { key: pr, relation: 'review' }]]);
  function path(node: TreeNode) {
    const branch = [node];
    while (node.parentId !== null) {
      node = nodes.find(parent => parent.id === node.parentId)!;
      branch.push(node);
    }
    return branch;
  }
  const contains = (value: string, text = '') => value.toLowerCase().includes(text.trim().toLowerCase());
  const leafMatches = (q: Query) => nodes.filter(n => n.kind === 'leaf' &&
    (path(n).some(parent => contains(parent.title, q.text)) || contains('/work/' + n.id, q.text)) &&
    (!q.ref || labels.get(n.id)?.key === q.ref) && (!q.relation || labels.get(n.id)?.relation === q.relation)).map(n => n.id);
  function expectedTitles(q: Query) {
    const ids = new Set(leafMatches(q));
    const visible = new Set<TreeNode>();
    for (const node of nodes) {
      const branch = path(node);
      const showFolder = node.kind === 'folder' && q.text && !q.ref && !q.relation &&
        branch.some(parent => contains(parent.title, q.text));
      if (ids.has(node.id) || showFolder) for (const parent of branch) visible.add(parent);
    }
    return [...visible].map(n => n.title).sort();
  }
  const calls: Call[] = [];
  const fake = installFakeApi({ ui_list_surface_types: { surfaceTypes: [] }, ui_create_folder: { ok: false, error: { message: 'Unavailable' } } });
  fake.respond('session_refs_find', (q: Query) => new Promise(resolve => {
    const leafIds = leafMatches(q);
    calls.push({ id: fake.invoke.mock.calls.at(-1)![2], done: false,
      finish: fail => resolve(fail ? { ok: false, error: { message: 'Find failed' } } : { leafIds }) });
  }));
  const live = () => calls.filter(c => !c.done && !vi.mocked(window.api.cancel).mock.calls.some(([id]) => id === c.id));
  const component = () => createElement(TreePane, { nodes, loaded: true, onOpen: () => {} });
  let view = await render(component());
  const rows = () => [...view.container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  const titles = () => rows().map(r => r.getAttribute('aria-label')).sort();
  const expandedFolders = () => rows().filter(row => row.getAttribute('aria-expanded') === 'true')
    .map(row => row.getAttribute('aria-label')).sort();
  let settledExpansion = expandedFolders();
  function checkExpansion() {
    const shown = expandedFolders();
    if (view.container.querySelector('.tree-filter-bar [role=status]')?.textContent === 'Filtering…') {
      expect(shown, 'F11 pending search keeps the settled folder expansion').toEqual(settledExpansion);
    } else settledExpansion = shown;
  }
  async function toggleFolder(row: HTMLElement) {
    await act(async () => { row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    settledExpansion = expandedFolders();
  }
  const inputs = () => [...view.container.querySelectorAll<HTMLInputElement>('.ui-field input')];
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent === label)!;
  let text = '', ref = '', relation = 'any', expanded = false, selected = '', failed = false;
  const reset = () => { text = ''; ref = ''; relation = 'any'; failed = false; };
  const type = async (index: number, value: string) => {
    const box = inputs()[index]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, value);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    checkExpansion();
  };
  const tick = async () => {
    await act(async () => { vi.advanceTimersByTime(200); });
    checkExpansion();
  };
  const finish = async (call: Call, fail: boolean) => {
    const current = live().includes(call);
    const before = titles();
    call.done = true;
    await act(async () => call.finish(fail));
    if (current && !fail) settledExpansion = expandedFolders();
    else checkExpansion();
    if (!current) expect(titles(), 'F1 late reply leaves the rows alone').toEqual(before);
    else failed = fail;
  };
  const unfiltered = () => nodes.filter(n => n.parentId === null || (expanded && n.parentId === 'f')).map(n => n.title).sort();
  const filtering = () => view.container.querySelector('.tree-filter-bar [role=status]')?.textContent === 'Filtering…';
  const settle = async () => {
    for (let round = 0; round < 6; round++) {
      await tick();
      for (const call of live()) await finish(call, false);
      if (!filtering()) break;
    }
    expect(filtering(), 'F12 a change during a request ends in a settled search').toBe(false);
  };
  const checkSettled = async (q: Query, action: string) => {
    await settle();
    expect(titles(), 'F3 settled rows after ' + action).toEqual(expectedTitles(q));
  };
  try {
    await type(0, 'Amber');
    await checkSettled({ text: 'Amber' }, 'typing a leaf title');
    nodes = nodes.map(n => n.id === 'a' ? { ...n, title: 'Gold' } : n);
    await view.rerender(component());
    await checkSettled({ text: 'Amber' }, 'renaming a matching leaf');
    nodes = [...nodes, leaf('first', 'Amber one', null), leaf('second', 'Amber two', null)];
    await view.rerender(component());
    await checkSettled({ text: 'Amber' }, 'adding matching leaves');

    const first = rows().find(r => r.getAttribute('aria-label') === 'Amber one')!;
    await act(async () => { first.focus(); first.click(); });
    const send = (target: EventTarget, type: string, code: string) => act(async () => {
      target.dispatchEvent(new KeyboardEvent(type, { code, key: code, bubbles: true, cancelable: true }));
    });
    for (const code of ['ControlLeft', 'ShiftLeft', 'KeyD']) await send(first, 'keydown', code);
    for (const code of ['KeyD', 'ShiftLeft', 'ControlLeft']) await send(document, 'keyup', code);
    for (const code of ['ArrowDown', 'Enter']) {
      await send(first, 'keydown', code);
      await send(document, 'keyup', code);
    }
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'ui_move_node'), 'F7 keyboard drag sends no move').toEqual([]);

    await type(0, '');
    await type(1, pr);
    await checkSettled({ ref: pr }, 'typing a reference');
    labels.set('a', { key: pr, relation: 'review' });
    await act(async () => fake.emit({ type: 'sessionrefs.changed', sessionId: 's-a' }));
    await checkSettled({ ref: pr }, 'changing a label');
    await type(1, '');
    await type(1, pr);
    await tick();
    expect(live(), 'F12 the request is outstanding').toHaveLength(1);
    labels.set('b', { key: jira, relation: 'mentioned' });
    labels.set('a', { key: pr, relation: 'review' });
    await act(async () => fake.emit({ type: 'sessionrefs.changed', sessionId: 's-a' }));
    expect(live(), 'F12 a label change does not abort the request').toHaveLength(1);
    await checkSettled({ ref: pr }, 'changing labels during a request');
    await type(1, '');
    await type(0, 'Amber');
    await tick();
    expect(live(), 'F12 the request is outstanding').toHaveLength(1);
    nodes = [...nodes, leaf('late', 'Amber late', null)];
    await view.rerender(component());
    expect(live(), 'F12 a tree change does not abort the request').toHaveLength(1);
    await checkSettled({ text: 'Amber' }, 'adding a matching leaf during a request');
    await type(0, '');
    await type(0, 'project');
    await checkSettled({ text: 'project' }, 'matching nested and empty folders');
    await toggleFolder(rows().find(row => row.getAttribute('aria-label') === 'Project')!);
    await type(0, 'Amber');
    await checkSettled({ text: 'Amber' }, 'replacing the collapsed folder result');
    await type(0, '');

    const actions = [
      'type text', 'advance clock', 'type pull request', 'advance clock', 'answer', 'fail', 'type invalid reference',
      'advance clock', 'choose relation', 'escape', 'toggle folder', 'select node', 'type Jira', 'advance clock',
      'answer', 'focus hidden node', 'create node', ...Array.from({ length: 28 }, () => choices[pick(choices.length)]),
    ];
    for (const [step, action] of actions.entries()) {
      const before = calls.length;
      const active = () => !!(text || ref || relation !== 'any');
      if (action === 'type text') { text = ['Amber', 'folder', 'project', '/work/b'][pick(4)]!; await type(0, text); }
      if (action === 'type pull request' || action === 'type invalid reference' || action === 'type Jira') {
        ref = action === 'type pull request' ? pr : action === 'type invalid reference' ? 'invalid' : jira;
        await type(1, ref);
        if (ref === jira && relation === 'review') relation = 'any';
      }
      if (action === 'choose relation') {
        const word = ['any', 'created', 'mentioned', 'review'][pick(4)]!;
        if (!button(word).disabled) relation = word;
        await act(async () => button(word).click());
      }
      if (action === 'escape') {
        const box = pick(2);
        await act(async () => { inputs()[box]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
        if (box === 0) text = ''; else ref = '';
        failed = false;
      }
      if (action === 'toggle folder') {
        const folder = rows().find(r => r.getAttribute('aria-label') === 'Folder');
        if (folder) {
          expanded = folder.dataset.expanded !== 'true';
          await toggleFolder(folder);
          if (active()) {
            await type(0, '');
            await type(1, '');
            await act(async () => button('any').click());
            reset();
          }
        }
      }
      if (action === 'rename leaf' || action === 'add or remove leaf') {
        nodes = action === 'rename leaf' ? nodes.map(n => n.id === 'a' ? { ...n, title: 'Amber' + step } : n)
          : nodes.some(n => n.id === 'c') ? nodes.filter(n => n.id !== 'c') : [...nodes, leaf('c', 'Green', 'f')];
        await view.rerender(component());
      }
      if (action === 'change labels') {
        labels.set('a', labels.get('a')!.key === jira ? { key: pr, relation: 'review' } : { key: jira, relation: 'mentioned' });
        await act(async () => fake.emit({ type: 'sessionrefs.changed', sessionId: 's-a' }));
      }
      if (action === 'advance clock') await tick();
      if (action === 'answer' || action === 'fail') {
        const pending = calls.filter(c => !c.done);
        if (pending.length) await finish(pending[pick(pending.length)]!, action === 'fail');
      }
      if (action === 'focus hidden node' && !titles().includes('Blue')) {
        await act(async () => fake.emit({ type: 'ui.focus_node', nodeId: 'b' }));
        expect(inputs()[1]?.value, 'F8 hidden focus clears the reference').toBe('');
        reset(); selected = 'b';
      }
      if (action === 'select node') {
        const row = rows().find(r => r.getAttribute('aria-label') === 'Blue');
        if (row) { await act(async () => row.click()); selected = 'b'; }
      }
      if (action === 'create node') {
        await act(async () => { view.container.querySelector('.tree-root')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
        await act(async () => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(e => e.textContent === 'New folder')!.click());
        expect(inputs().map(b => b.value), 'F8 create clears the filter').toEqual(['', '']);
        reset();
      }
      if (action === 'remount') {
        await view.unmount();
        expect(fake.subscriberCount(), 'F9 all listeners released').toBe(0);
        expect(live(), 'F9 all requests cancelled on unmount').toEqual([]);
        const sent = calls.length;
        await tick();
        expect(calls.length, 'F9 no request after unmount').toBe(sent);
        for (const c of calls.filter(c => !c.done)) await finish(c, false);
        view = await render(component()); reset(); expanded = false; selected = '';
      }
      expect(live().length, 'F10 only one live request').toBeLessThanOrEqual(1);
      checkExpansion();
      expect(button('review').disabled, 'F5 review disabled for Jira').toBe(ref === jira);
      expect(button(relation).getAttribute('aria-pressed'), 'F5 selected relation').toBe('true');
      if (!active()) {
        expect(live(), 'F2 no request pending').toHaveLength(0);
        expect(calls.length, 'F2 no new request').toBe(before);
        expect(titles(), 'F2 whole tree with F4 original expansion').toEqual(unfiltered());
      }
      if (selected && titles().includes('Blue')) expect(rows().find(r => r.getAttribute('aria-label') === 'Blue')?.dataset.selected, 'F4 selection survives filtering').toBe('true');
      if (ref === 'invalid') {
        expect(calls.length, 'F6 invalid input sends nothing').toBe(before);
        expect(titles(), 'F6 invalid input hides leaves').toEqual([]);
        expect(inputs()[1]?.getAttribute('aria-invalid'), 'F6 invalid reference is marked').toBe('true');
      }
      if (active()) expect(rows().every(r => !r.draggable), 'F7 drag disabled').toBe(true);
      if (active() && ref !== 'invalid' && !view.container.textContent?.includes('Filtering…')) {
        if (failed) {
          expect(view.container.textContent, 'F3 failed query identifies the unfiltered tree').toMatch(/unfiltered/i);
          expect(titles(), 'F3 a failure restores unfiltered rows').toEqual(unfiltered());
        }
        else {
          expect(titles(), 'F3 settled matches and ancestors').toEqual(expectedTitles({ text, ref, ...(relation === 'any' ? {} : { relation }) }));
        }
      }
    }
    await settle();
    for (const call of calls.filter(c => !c.done)) await finish(call, false);
    if ((text || ref || relation !== 'any') && ref !== 'invalid' && !failed) {
      expect(titles(), 'F3 final settled rows').toEqual(expectedTitles({ text, ref, ...(relation === 'any' ? {} : { relation }) }));
    }
  } finally { await view.unmount(); }
}

for (const seeds of seedChunks(3)) it('filter actions F1–F12, seeds ' + seeds[0] + '–' + seeds.at(-1), async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  for (const seed of seeds) await sequence(seed);
});

