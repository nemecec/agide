// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayoutDocument } from '../../../core/blocks/layout';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { BUILTIN_VIEWS, type InboxView } from '../../../core/inbox/viewTypes';
import {
  completeOpenRequest,
  pickInboxInstance,
  registerInboxPane,
  requestOpenItem,
  useInbox,
  useInboxViews,
  useOpenInboxItem,
  useFolderInboxTitles,
  useOpenRequest,
  type InboxListQuery,
  type OpenRequest,
} from './useInbox';

const item = (id: string) => ({ id }) as ItemRow;
let unmount: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
});

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(50)));

const OPEN: InboxListQuery = { states: ['new', 'seen', 'snoozed'] };
const DONE: InboxListQuery = { states: ['done'] };

async function mount(query: InboxListQuery = OPEN) {
  const hook = await renderHook(useInbox, query);
  unmount = hook.unmount;
  return hook;
}

describe('useInbox', () => {
  it('lists the items of the query and reports the unread count', async () => {
    const fake = installFakeApi({ inbox_list: { items: [item('a')], unread: 2 } });
    const hook = await mount({ ...OPEN, kinds: ['failure'], minUrgency: 'high', sources: ['hook'], text: 'boom', folderId: 'f1' });
    expect(fake.invoke, 'every field of the query reaches inbox_list').toHaveBeenCalledWith('inbox_list', {
      states: ['new', 'seen', 'snoozed'],
      kinds: ['failure'],
      minUrgency: 'high',
      sources: ['hook'],
      text: 'boom',
      folderId: 'f1',
      limit: 200,
    });
    expect(hook.current(), 'loaded state').toMatchObject({ items: [item('a')], unread: 2, loaded: true, settled: true });
  });

  it('asks for every state when the query names none, so a view without a state filter shows done items too', async () => {
    const fake = installFakeApi({ inbox_list: { items: [], unread: 0 } });
    await mount({});
    expect(fake.invoke, 'all four states').toHaveBeenCalledWith('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'], limit: 200 });
  });

  it('reloads when the query changes and not when an equal query is passed again', async () => {
    const fake = installFakeApi({ inbox_list: { items: [], unread: 0 } });
    const hook = await mount(OPEN);
    await hook.rerender({ states: ['new', 'seen', 'snoozed'] });
    expect(fake.invoke, 'an equal query does not reload').toHaveBeenCalledTimes(1);
    await hook.rerender(DONE);
    expect(fake.invoke, 'the changed query loads').toHaveBeenLastCalledWith('inbox_list', { states: ['done'], limit: 200 });
  });

  it('is not settled while the answer to a changed query is outstanding', async () => {
    let release: (() => void) | undefined;
    installFakeApi({
      inbox_list: async (input: unknown) => {
        if ((input as { states: string[] }).states.includes('done')) await new Promise<void>((resolve) => (release = resolve));
        return { items: [], unread: 0 };
      },
    });
    const hook = await mount(OPEN);
    expect(hook.current().settled, 'settled for the first query').toBe(true);
    await hook.rerender(DONE);
    expect(hook.current().settled, 'the items are still those of the query before').toBe(false);
    release?.();
    await settle();
    expect(hook.current().settled, 'settled once the new answer is in').toBe(true);
  });

  it('shows the items of the newest query when an older response arrives last', async () => {
    let releaseOpen: (() => void) | undefined;
    const fake = installFakeApi({
      inbox_list: async (input: unknown) => {
        const states = (input as { states: string[] }).states;
        if (states.includes('new')) await new Promise<void>((resolve) => (releaseOpen = resolve));
        return { items: [item(states.includes('new') ? 'open-item' : 'done-item')], unread: 0 };
      },
    });
    const hook = await renderHook(useInbox, OPEN);
    unmount = hook.unmount;
    await hook.rerender(DONE);
    await settle();
    expect(hook.current().items, 'done items shown').toEqual([item('done-item')]);
    releaseOpen?.();
    await settle();
    expect(hook.current().items, 'the late open response is dropped').toEqual([item('done-item')]);
    expect(fake.invoke, 'both requests were made').toHaveBeenCalledTimes(2);
  });

  it('reloads once after a burst of item changes', async () => {
    const fake = installFakeApi({ inbox_list: { items: [], unread: 0 } });
    await mount();
    fake.invoke.mockClear();
    for (let i = 0; i < 5; i += 1) fake.emit({ type: 'inbox.item_changed' } as never);
    await settle();
    expect(fake.invoke, 'one reload for the burst').toHaveBeenCalledTimes(1);
  });

  it('takes the unread count from the unread event without a reload', async () => {
    const fake = installFakeApi({ inbox_list: { items: [], unread: 0 } });
    const hook = await mount();
    fake.invoke.mockClear();
    act(() => fake.emit({ type: 'inbox.unread_changed', count: 7 } as never));
    expect(hook.current().unread, 'unread from the event').toBe(7);
    expect(fake.invoke, 'no list call').not.toHaveBeenCalled();
  });

  it('keeps the previous items when the list fails', async () => {
    const fake = installFakeApi({ inbox_list: { items: [item('a')], unread: 1 } });
    const hook = await mount();
    fake.respond('inbox_list', { ok: false, error: { code: 'failed', message: 'x' } });
    fake.emit({ type: 'inbox.item_changed' } as never);
    await settle();
    expect(hook.current().items, 'items unchanged').toEqual([item('a')]);
  });

  it('stays unloaded with no items when the first list fails, and loads once a later list succeeds', async () => {
    const fake = installFakeApi({ inbox_list: { ok: false, error: { code: 'failed', message: 'x' } } });
    const hook = await mount();
    expect(hook.current(), 'nothing is claimed about a list that did not load').toMatchObject({ items: [], loaded: false, settled: false });
    fake.respond('inbox_list', { items: [item('a')], unread: 1 });
    fake.emit({ type: 'inbox.item_changed' } as never);
    await settle();
    expect(hook.current(), 'the next answer loads').toMatchObject({ items: [item('a')], loaded: true, settled: true });
  });

  it('stops reloading and unsubscribes on unmount', async () => {
    const fake = installFakeApi({ inbox_list: { items: [], unread: 0 } });
    const hook = await mount();
    fake.emit({ type: 'inbox.item_changed' } as never);
    fake.invoke.mockClear();
    await hook.unmount();
    unmount = undefined;
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.invoke, 'pending reload cancelled').not.toHaveBeenCalled();
    expect(fake.subscriberCount(), 'unsubscribed').toBe(0);
  });
});

describe('useInboxViews', () => {
  const saved: InboxView = { id: 'v1', name: 'Mine', folderId: null, filter: {}, sort: 'time', position: 5, builtin: false };

  it('shows the built-in views before the answer arrives and the listed views after it', async () => {
    let release: (() => void) | undefined;
    installFakeApi({ inbox_views_list: async () => (await new Promise<void>((resolve) => (release = resolve)), [...BUILTIN_VIEWS, saved]) });
    const hook = await renderHook(useInboxViews);
    unmount = hook.unmount;
    expect(hook.current().views.map((view) => view.id), 'built-in views at once').toEqual(['all', 'needs-me', 'done']);
    expect(hook.current().loaded, 'not loaded yet').toBe(false);
    release?.();
    await settle();
    expect(hook.current().views.map((view) => view.id), 'listed views').toEqual(['all', 'needs-me', 'done', 'v1']);
    expect(hook.current().loaded, 'loaded').toBe(true);
  });

  it('reloads when a view is saved or deleted and when a folder is removed, and ignores other events', async () => {
    const fake = installFakeApi({ inbox_views_list: [...BUILTIN_VIEWS] });
    const hook = await renderHook(useInboxViews);
    unmount = hook.unmount;
    fake.invoke.mockClear();
    fake.emit({ type: 'inbox.views_changed' });
    fake.emit({ type: 'tree.subtree_removed' } as never);
    fake.emit({ type: 'inbox.item_changed' } as never);
    await settle();
    expect(fake.invoke, 'two reloads').toHaveBeenCalledTimes(2);
  });
});

describe('pickInboxInstance', () => {
  const instances = {
    tree: { type: 'agide/tree', config: {} },
    scoped: { type: 'agide/inbox', config: { folderId: 'f1' } },
    main: { type: 'agide/inbox', config: {} },
    other: { type: 'agide/inbox', config: {} },
  };
  const handles = (holding: Record<string, string[]>): Map<string, { has(itemId: string): boolean }> =>
    new Map(Object.entries(holding).map(([id, held]) => [id, { has: (itemId: string) => held.includes(itemId) }]));

  it('takes the first inbox pane in layout order whose list holds the item', () => {
    expect(pickInboxInstance(instances, 'i1', handles({ scoped: ['i1'], main: ['i1'] })), 'the scoped pane comes first in the layout').toBe('scoped');
    expect(pickInboxInstance(instances, 'i2', handles({ scoped: ['i1'], other: ['i2'] })), 'only the other pane holds it').toBe('other');
  });

  it('falls back to the first pane that is not scoped to a folder', () => {
    expect(pickInboxInstance(instances, 'i3', handles({ scoped: ['i1'], main: [] })), 'no pane holds it').toBe('main');
  });

  it('picks no pane when only folder panes exist and none of them holds the item', () => {
    expect(pickInboxInstance({ scoped: instances.scoped }, 'i3', handles({ scoped: ['i1'] })), 'a folder pane cannot show an item of another folder').toBeUndefined();
    expect(pickInboxInstance({ scoped: instances.scoped }, 'i1', handles({ scoped: ['i1'] })), 'a folder pane that holds it is taken').toBe('scoped');
  });

  it('finds nothing in a layout without an inbox pane', () => {
    expect(pickInboxInstance({ tree: instances.tree }, 'i1', handles({})), 'no inbox').toBeUndefined();
  });
});

describe('open requests', () => {
  it('reach the pane of the instance only, until the pane completes them', async () => {
    const hook = await renderHook(() => ({ a: useOpenRequest('a'), b: useOpenRequest('b') }));
    unmount = hook.unmount;
    expect(hook.current(), 'nothing is waiting').toEqual({ a: undefined, b: undefined });
    act(() => requestOpenItem('a', 'item-1'));
    expect(hook.current().a?.itemId, 'pane a is asked').toBe('item-1');
    expect(hook.current().b, 'pane b is not').toBeUndefined();
    act(() => completeOpenRequest(hook.current().a as OpenRequest));
    expect(hook.current().a, 'completed').toBeUndefined();
  });

  it('keeps a newer request when an older one completes late', async () => {
    const hook = await renderHook(() => useOpenRequest('a'));
    unmount = hook.unmount;
    act(() => requestOpenItem('a', 'first'));
    const first = hook.current() as OpenRequest;
    act(() => requestOpenItem('a', 'second'));
    act(() => completeOpenRequest(first));
    expect(hook.current()?.itemId, 'the newer request stays').toBe('second');
    act(() => completeOpenRequest(hook.current() as OpenRequest));
  });

  it('registers a pane until it unregisters, and a newer registration of the same instance stays', () => {
    const first = { has: () => false };
    const second = { has: () => true };
    const offFirst = registerInboxPane('x', first);
    const offSecond = registerInboxPane('x', second);
    offFirst();
    const layout = { x: { type: 'agide/inbox', config: { folderId: 'f' } }, y: { type: 'agide/inbox', config: {} } };
    expect(pickInboxInstance(layout, 'i'), 'the newer registration of x stays and holds the item').toBe('x');
    offSecond();
    expect(pickInboxInstance(layout, 'i'), 'after the last unregistration the unscoped pane is taken').toBe('y');
  });
});

describe('useOpenInboxItem', () => {
  const layout = (instances: Record<string, { type: string; config: Record<string, unknown> }>) => ({ instances }) as never;
  const panes = layout({ tree: { type: 'agide/tree', config: {} }, inbox: { type: 'agide/inbox', config: {} }, scoped: { type: 'agide/inbox', config: { folderId: 'f1' } } });

  async function mountOpen(documentLayout: ReturnType<typeof layout> | undefined) {
    const setActive = vi.fn();
    const getPanel = vi.fn((id: string) => ({ api: { setActive: () => setActive(id) } }));
    const dock = { current: { getPanel } as never };
    const hook = await renderHook(() => useOpenInboxItem(dock, documentLayout));
    unmount = hook.unmount;
    return { setActive, getPanel };
  }

  it('brings the tab of the chosen pane to the front and asks that pane to open the item', async () => {
    const fake = installFakeApi({});
    const { setActive } = await mountOpen(panes);
    const seen: OpenRequest[] = [];
    const watch = await renderHook(() => useOpenRequest('inbox'));
    await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'i1' }));
    seen.push(watch.current() as OpenRequest);
    await watch.unmount();
    expect(setActive, 'the unscoped pane is shown').toHaveBeenCalledWith('inbox');
    expect(seen[0], 'the request names the item and the pane').toEqual({ instanceId: 'inbox', itemId: 'i1' });
  });

  it('ignores other events', async () => {
    const fake = installFakeApi({});
    const first = await mountOpen(panes);
    await act(async () => fake.emit({ type: 'inbox.unread_changed', count: 1 } as never));
    expect(first.setActive, 'another event changes nothing').not.toHaveBeenCalled();
  });

  describe('in a layout without an inbox pane', () => {
    const bare = layout({ tree: { type: 'agide/tree', config: {} }, main: { type: 'agide/surface-host', config: {} } });
    const view = {
      layoutId: 'default',
      revision: 4,
      layout: {
        instances: { tree: { type: 'agide/tree', config: {} }, main: { type: 'agide/surface-host', config: {} } },
        arrangement: { split: 'row', children: [{ tabs: { panes: ['tree'] } }, { tabs: { panes: ['main'], active: 'main' } }] },
      },
    };

    it('adds an inbox pane on All and asks that pane to open the item', async () => {
      const fake = installFakeApi({ layout_get: view, layout_apply: {} });
      await mountOpen(bare);
      const watch = await renderHook(() => useOpenRequest('inbox-all'));
      await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'i1' }));
      const request = watch.current();
      await watch.unmount();
      expect(fake.invoke, 'the pane is added to the layout').toHaveBeenCalledWith(
        'layout_apply',
        expect.objectContaining({
          layoutId: 'default',
          expectedRevision: 4,
          patch: expect.arrayContaining([{ op: 'add', path: '/instances/inbox-all', value: { type: 'agide/inbox', version: '^1', configVersion: 1, config: {} } }]),
        }),
      );
      expect(request, 'the new pane is asked for the item').toEqual({ instanceId: 'inbox-all', itemId: 'i1' });
      completeOpenRequest(request as OpenRequest);
    });

    it('asks for nothing when the pane cannot be added', async () => {
      const fake = installFakeApi({ layout_get: view, layout_apply: { ok: false, error: { code: 'conflict', message: 'Stale' } } });
      await mountOpen(bare);
      const watch = await renderHook(() => useOpenRequest('inbox-all'));
      await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'i1' }));
      expect(watch.current(), 'no request for a pane that does not exist').toBeUndefined();
      await watch.unmount();
    });
  });

  describe('in a layout whose only inbox pane is scoped to a folder', () => {
    const onlyScoped = layout({ tree: { type: 'agide/tree', config: {} }, scoped: { type: 'agide/inbox', config: { folderId: 'f1' } } });
    const view = {
      layoutId: 'default',
      revision: 6,
      layout: {
        instances: { tree: { type: 'agide/tree', config: {} }, main: { type: 'agide/surface-host', config: {} }, scoped: { type: 'agide/inbox', config: { folderId: 'f1' } } },
        arrangement: { split: 'row', children: [{ tabs: { panes: ['tree'] } }, { tabs: { panes: ['main', 'scoped'], active: 'main' } }] },
      },
    };

    it('adds an inbox pane on All for an item that the folder pane does not hold, and leaves the folder pane alone', async () => {
      const fake = installFakeApi({ layout_get: view, layout_apply: {} });
      const { setActive } = await mountOpen(onlyScoped);
      const folderPane = await renderHook(() => useOpenRequest('scoped'));
      const allPane = await renderHook(() => useOpenRequest('inbox-all'));
      await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'i1' }));
      const asked = { folder: folderPane.current(), all: allPane.current() };
      await folderPane.unmount();
      await allPane.unmount();
      expect(fake.invoke, 'a pane on All is added').toHaveBeenCalledWith(
        'layout_apply',
        expect.objectContaining({ expectedRevision: 6, patch: expect.arrayContaining([expect.objectContaining({ op: 'add', path: '/instances/inbox-all' })]) }),
      );
      expect(asked.all, 'the new pane is asked for the item').toEqual({ instanceId: 'inbox-all', itemId: 'i1' });
      expect(asked.folder, 'the folder pane is not asked').toBeUndefined();
      expect(setActive, 'the folder tab is not brought to the front').not.toHaveBeenCalled();
      completeOpenRequest(asked.all as OpenRequest);
    });

    it('still uses the folder pane for an item that its list holds', async () => {
      const fake = installFakeApi({ layout_get: view, layout_apply: {} });
      const { setActive } = await mountOpen(onlyScoped);
      const off = registerInboxPane('scoped', { has: (id) => id === 'held' });
      const folderPane = await renderHook(() => useOpenRequest('scoped'));
      await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'held' }));
      const asked = folderPane.current();
      await folderPane.unmount();
      off();
      expect(asked, 'the folder pane is asked').toEqual({ instanceId: 'scoped', itemId: 'held' });
      expect(setActive, 'its tab comes to the front').toHaveBeenCalledWith('scoped');
      expect(fake.invoke, 'no pane is added').not.toHaveBeenCalledWith('layout_apply', expect.anything());
      completeOpenRequest(asked as OpenRequest);
    });
  });

  it('does not listen before the layout is known', async () => {
    const fake = installFakeApi({});
    const { setActive } = await mountOpen(undefined);
    await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'i1' }));
    expect(setActive, 'nothing to show yet').not.toHaveBeenCalled();
  });
});

describe('useFolderInboxTitles', () => {
  const stored = {
    instances: {
      'inbox-f1': { type: 'agide/inbox', config: { folderId: 'f1', title: 'Inbox: Billing' } },
      'inbox-f2': { type: 'agide/inbox', config: { folderId: 'f2', title: 'Inbox: Ops' } },
    },
    arrangement: { tabs: { panes: ['inbox-f1', 'inbox-f2'] } },
  } as never as LayoutDocument;
  const tree = { nodes: [{ kind: 'folder', id: 'f1', title: 'Invoices' }, { kind: 'leaf', id: 'f2', title: 'A leaf with the id of a folder' }] };
  const titles = (layout: LayoutDocument | undefined) =>
    Object.fromEntries(Object.entries(layout?.instances ?? {}).map(([id, instance]) => [id, instance.config['title']]));

  it('shows the name that the tree has now, not the stored title', async () => {
    const fake = installFakeApi({ ui_list_tree: tree });
    const hook = await renderHook(useFolderInboxTitles, stored);
    unmount = hook.unmount;
    await settle();
    expect(titles(hook.current()), 'the folder renamed while the app was closed shows its name; a leaf is not a folder').toEqual({ 'inbox-f1': 'Inbox: Invoices', 'inbox-f2': 'Inbox: Ops' });
    expect(fake.invoke, 'the layout is not written').not.toHaveBeenCalledWith('layout_apply', expect.anything());
  });

  it('follows a folder rename without writing the layout, so an agent rename adds no layout revision', async () => {
    const fake = installFakeApi({ ui_list_tree: { nodes: [] } });
    const hook = await renderHook(useFolderInboxTitles, stored);
    unmount = hook.unmount;
    await settle();
    await act(async () => fake.emit({ type: 'tree.node_renamed', node: { kind: 'leaf', id: 'f1', title: 'Leaf' }, previousTitle: 'x' } as never));
    expect(titles(hook.current()), 'the rename of a leaf changes no title').toEqual({ 'inbox-f1': 'Inbox: Billing', 'inbox-f2': 'Inbox: Ops' });
    await act(async () => fake.emit({ type: 'tree.node_renamed', node: { kind: 'folder', id: 'f2', title: 'Operations' }, previousTitle: 'Ops' } as never));
    expect(titles(hook.current()), 'the folder rename reaches its pane title only').toEqual({ 'inbox-f1': 'Inbox: Billing', 'inbox-f2': 'Inbox: Operations' });
    expect(fake.invoke, 'no layout read or write for a rename').not.toHaveBeenCalledWith('layout_apply', expect.anything());
    expect(fake.invoke, 'no layout read for a rename').not.toHaveBeenCalledWith('layout_get');
  });

  it('keeps a rename that arrives before the first tree answer', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const fake = installFakeApi({ ui_list_tree: () => new Promise((resolve) => (answer = resolve)) });
    const hook = await renderHook(useFolderInboxTitles, stored);
    unmount = hook.unmount;
    await act(async () => fake.emit({ type: 'tree.node_renamed', node: { kind: 'folder', id: 'f1', title: 'Newest' }, previousTitle: 'x' } as never));
    await act(async () => answer({ nodes: [{ kind: 'folder', id: 'f1', title: 'Older' }] }));
    expect(titles(hook.current())['inbox-f1'], 'the event wins over the older answer').toBe('Inbox: Newest');
  });

  it('returns nothing before the layout is known', async () => {
    installFakeApi({ ui_list_tree: { nodes: [] } });
    const hook = await renderHook(useFolderInboxTitles, undefined);
    unmount = hook.unmount;
    await settle();
    expect(hook.current(), 'no layout').toBeUndefined();
  });
});

it('loads more rows without repeating answers and resets pages when the view changes', async () => {
  const fake = installFakeApi({ inbox_list: (input: { offset?: number }) => ({ items: [item('answer'), item(input.offset ? 'later' : 'first')], unread: 450, hasMore: !input.offset }) });
  const hook = await mount();
  expect(hook.current().hasMore).toBe(true);
  await act(async () => hook.current().loadMore());
  expect(hook.current().items.map(row => row.id)).toEqual(['answer', 'first', 'later']);
  expect(hook.current().hasMore).toBe(false);
  await hook.rerender(DONE);
  expect(fake.invoke).toHaveBeenLastCalledWith('inbox_list', { states: ['done'], limit: 200 });
  expect(hook.current().items.map(row => row.id)).toEqual(['answer', 'first']);
  await hook.rerender(OPEN);
  expect(hook.current().items.map(row => row.id)).toEqual(['answer', 'first']);
});

it('refreshes a folder count without replacing it with the profile event count', async () => {
  const fake = installFakeApi({ inbox_list: { items: [], unread: 3 } });
  const hook = await mount({ folderId: 'folder' });
  await act(async () => fake.emit({ type: 'inbox.unread_changed', count: 99 }));
  expect(hook.current().unread).toBe(3);
  await settle();
  expect(hook.current().unread).toBe(3);
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'inbox_list')).toHaveLength(2);
});

it('starts equal-filter views at their first page', async () => {
  const fake = installFakeApi({ inbox_list: (input: { offset?: number }) => ({ items: [item(input.offset ? 'later' : 'first')], unread: 450, hasMore: !input.offset }) });
  const hook = await renderHook((viewId: string) => useInbox(OPEN, viewId), 'all');
  unmount = hook.unmount;
  await act(async () => hook.current().loadMore());
  expect(hook.current().items.map(row => row.id)).toEqual(['first', 'later']);
  await hook.rerender('saved');
  expect(hook.current().items.map(row => row.id)).toEqual(['first']);
  expect(fake.invoke).toHaveBeenLastCalledWith('inbox_list', { states: OPEN.states, limit: 200 });
  await hook.rerender('all');
  expect(hook.current().items.map(row => row.id)).toEqual(['first']);
});

it('loads more entries on request and keeps them through refresh', async () => {
  let suffix = '';
  const fake = installFakeApi({ inbox_list: (input: unknown) => {
    const offset = (input as { offset?: number }).offset ?? 0;
    return { items: offset === 0 ? [item('first' + suffix)] : [item('last' + suffix)], unread: 2, hasMore: offset === 0 };
  } });
  const hook = await mount();
  expect(hook.current().hasMore, 'overflow is exposed to the pane').toBe(true);
  await act(async () => hook.current().loadMore());
  expect(hook.current().items.map(i => i.id), 'the next page is accessible').toEqual(['first', 'last']);
  expect(hook.current().hasMore, 'the last page removes the control').toBe(false);
  suffix = '-updated';
  fake.invoke.mockClear();
  hook.current().refresh();
  await settle();
  expect(hook.current().items.map(i => i.id), 'refresh replaces both loaded pages').toEqual(['first-updated', 'last-updated']);
  expect(fake.invoke.mock.calls.map(call => (call[1] as {offset?: number}).offset ?? 0), 'refresh requests both offsets').toEqual([0, 200]);
});

it('invalidates an in-flight collection before a moved target can be declared absent', async () => {
  let release: (() => void) | undefined;
  let moved = false;
  const fake = installFakeApi({ inbox_list: async (input: unknown) => {
    const offset = (input as { offset?: number }).offset ?? 0;
    if (offset && !moved) await new Promise<void>(resolve => { release = resolve; });
    return { items: offset ? [item('duplicate')] : moved ? [item('target')] : [item('duplicate')], unread: 0, hasMore: !offset };
  } });
  const hook = await mount();
  await act(async () => hook.current().loadMore());
  await act(async () => {
    moved = true;
    fake.emit({ type: 'inbox.item_changed', itemId: 'target' } as never);
    release?.();
  });
  expect(hook.current().settled, 'the mixed collection cannot conclude absence').toBe(false);
  await settle();
  expect(hook.current().items.map(i => i.id), 'refresh finds the target on its new page').toContain('target');
});

it('exposes an additional-page failure and retries the requested range', async () => {
  let fail = true;
  installFakeApi({ inbox_list: (input: unknown) => {
    const offset = (input as {offset?: number}).offset ?? 0;
    if (offset && fail) return { ok: false, error: { code: 'failed', message: 'offline' } };
    return { items: [item(offset ? 'last' : 'first')], unread: 0, hasMore: !offset };
  } });
  const hook = await mount();
  await act(async () => hook.current().loadMore());
  expect(hook.current().error, 'failure offers retry instead of an indefinite loading state').toBe(true);
  fail = false;
  await act(async () => hook.current().refresh());
  await settle();
  expect(hook.current().items.map(i => i.id), 'retry recovers the failed page').toEqual(['first', 'last']);
  expect(hook.current().settled, 'successful retry settles the query').toBe(true);
});

describe('useInbox while the inbox changes', () => {
  const change = (fake: ReturnType<typeof installFakeApi>) => act(async () => fake.emit({ type: 'inbox.item_changed', itemId: 'a' } as never));
  const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const offsets = (fake: ReturnType<typeof installFakeApi>) => fake.invoke.mock.calls.map((call) => (call[1] as { offset?: number }).offset ?? 0);
  const idsOf = (hook: { current: () => { items: ItemRow[] } }) => hook.current().items.map((row) => row.id);

  /** `inbox_list` over `rows`, 200 to a page, with an answer that is computed at once and arrives after `ms`. */
  function slowInbox(rows: ItemRow[], ms: number) {
    const state = { rows, running: 0, most: 0 };
    const fake = installFakeApi({
      inbox_list: async (input: unknown) => {
        const offset = (input as { offset?: number }).offset ?? 0;
        const answer = { items: state.rows.slice(offset, offset + 200), unread: 0, hasMore: offset + 200 < state.rows.length };
        state.most = Math.max(state.most, (state.running += 1));
        await new Promise((resolve) => setTimeout(resolve, ms));
        state.running -= 1;
        return answer;
      },
    });
    return { fake, state };
  }

  it('loads for each event of a quiet time after a burst in which every reload was overtaken', async () => {
    const { fake, state } = slowInbox([item('a')], 20);
    const hook = await mount();
    await wait(100);
    for (let i = 0; i < 12; i += 1) {
      await change(fake);
      await wait(40);
    }
    await wait(5_000);
    expect(hook.current(), 'the burst ends with a settled list and no retry button').toMatchObject({ settled: true, error: false });
    for (let i = 0; i < 5; i += 1) {
      fake.invoke.mockClear();
      state.rows = [item('a'), item(`approval-${i}`)];
      await change(fake);
      await wait(60_000);
      expect(fake.invoke, `event ${i} of the quiet time loads once`).toHaveBeenCalledTimes(1);
      expect(idsOf(hook), `the item of event ${i} shows`).toEqual(['a', `approval-${i}`]);
    }
  });

  it.each([5, 40, 70])('runs one load at a time under events every %i ms, follows them, and loads again after the last one', async (every) => {
    const { fake, state } = slowInbox([item('a')], 100);
    const hook = await mount();
    for (let at = 0; at < 2_000; at += every) {
      state.rows = [item(`at-${at}`)];
      await change(fake);
      await wait(every);
    }
    expect(state.most, 'no load starts while another one runs').toBe(1);
    expect(fake.invoke.mock.calls.length, 'the loads follow one after the other during the stream').toBeGreaterThan(10);
    expect(Number(idsOf(hook)[0]?.slice(3)), 'the list shows a state of the last moments, not the one before the stream').toBeGreaterThan(1_500);
    expect(hook.current().settled, 'a list that a change overtook cannot establish absence').toBe(false);
    state.rows = [item('last')];
    await change(fake);
    await wait(300);
    expect(hook.current(), 'the last event gets a load that began after it').toMatchObject({ items: [item('last')], settled: true });
    fake.invoke.mockClear();
    await wait(5_000);
    expect(fake.invoke, 'the loads end with the events').not.toHaveBeenCalled();
  });

  it('loads at the next event after failures, whatever their number, and offers the retry button until a load succeeds', async () => {
    const fake = installFakeApi({ inbox_list: () => Promise.reject(new Error('reply was never sent')) });
    const hook = await mount();
    expect(hook.current().error, 'a call that is rejected counts as a failed load').toBe(true);
    fake.respond('inbox_list', { ok: false, error: { code: 'failed', message: 'x' } });
    for (let i = 0; i < 6; i += 1) {
      fake.invoke.mockClear();
      await change(fake);
      await settle();
      expect(fake.invoke, `event ${i} loads`).toHaveBeenCalledTimes(1);
      expect(hook.current().error, `the retry button stays after failure ${i}`).toBe(true);
    }
    fake.respond('inbox_list', { items: [item('a')], unread: 0 });
    await change(fake);
    await settle();
    expect(hook.current(), 'the load that succeeds takes the button away').toMatchObject({ items: [item('a')], error: false, settled: true });
  });

  it('does not show the failure of the query before', async () => {
    const fake = installFakeApi({ inbox_list: { ok: false, error: { code: 'failed', message: 'x' } } });
    const hook = await mount(OPEN);
    expect(hook.current().error, 'the first query failed').toBe(true);
    fake.respond('inbox_list', () => new Promise(() => undefined));
    await hook.rerender(DONE);
    expect(hook.current().error, 'the next query has not failed').toBe(false);
  });

  it('keeps a shown row that moves between two pages while they are read, and drops it when a whole load does not find it', async () => {
    const first = Array.from({ length: 200 }, (_, i) => item(`row-${i}`));
    const { fake, state } = slowInbox([...first, item('moving')], 100);
    const hook = await mount();
    await wait(100);
    await act(async () => hook.current().loadMore());
    await wait(100);
    expect(idsOf(hook), 'the second page shows').toContain('moving');
    await change(fake);
    await wait(50);
    state.rows = [item('moving'), ...first];
    await change(fake);
    await wait(180);
    expect(hook.current().settled, 'the pages are from before and after the move').toBe(false);
    expect(idsOf(hook), 'the row that neither page held stays').toContain('moving');
    state.rows = first;
    await change(fake);
    await wait(1_000);
    expect(idsOf(hook), 'a load that no change overtook gives the exact list').toEqual(first.map((row) => row.id));
  });

  it('drops a row that left a list of one page also when a change overtook the load', async () => {
    const { fake, state } = slowInbox([item('a'), item('resolved')], 100);
    const hook = await mount();
    await wait(100);
    state.rows = [item('a')];
    await change(fake);
    await wait(50);
    await change(fake);
    await wait(80);
    expect(hook.current().settled, 'the load was overtaken').toBe(false);
    expect(idsOf(hook), 'one page is a whole state of the list').toEqual(['a']);
  });

  it('does not mix rows of another query into pages that a change overtook', async () => {
    const first = Array.from({ length: 200 }, (_, i) => item(`row-${i}`));
    const { fake, state } = slowInbox([...first, item('last')], 100);
    const hook = await mount(OPEN);
    await wait(100);
    await act(async () => hook.current().loadMore());
    await wait(100);
    state.rows = [item('done-item')];
    await hook.rerender(DONE);
    await wait(100);
    expect(idsOf(hook), 'the other query shows its item').toEqual(['done-item']);
    state.rows = [...first, item('last')];
    await hook.rerender(OPEN);
    await act(async () => hook.current().loadMore());
    await change(fake);
    await wait(200);
    expect(hook.current().settled, 'the load of both pages was overtaken').toBe(false);
    expect(idsOf(hook), 'the rows are those of the query').toEqual([...first.map((row) => row.id), 'last']);
  });

  it('reads each page once while nothing changes, and all of them after a change', async () => {
    const rows = Array.from({ length: 1_900 }, (_, i) => item(`row-${i}`));
    const { fake, state } = slowInbox(rows, 5);
    const hook = await mount();
    await wait(100);
    for (let page = 2; page <= 10; page += 1) {
      await act(async () => hook.current().loadMore());
      await wait(100);
    }
    expect(hook.current().hasMore, 'the tenth page is the last one').toBe(false);
    const pages = Array.from({ length: 10 }, (_, i) => i * 200);
    expect(offsets(fake), 'one request for each page').toEqual(pages);
    expect(idsOf(hook), 'all rows show once').toEqual(rows.map((row) => row.id));
    expect(hook.current().settled, 'the pages together answer the query').toBe(true);
    fake.invoke.mockClear();
    state.rows = [item('new'), ...rows];
    await change(fake);
    await wait(500);
    expect(offsets(fake), 'a change makes every page old').toEqual(pages);
    expect(idsOf(hook), 'the new item and all others show').toEqual(['new', ...rows.map((row) => row.id)]);
  });

  it.each(['tree.node_moved', 'tree.subtree_removed'] as const)('loads again after %s, which changes the items of a folder', async (type) => {
    const { fake, state } = slowInbox([item('a'), item('elsewhere')], 5);
    const hook = await mount({ ...OPEN, folderId: 'f1' });
    await wait(5);
    state.rows = [item('a')];
    await act(async () => fake.emit({ type } as never));
    await settle();
    expect(idsOf(hook), 'the item of the subtree that went is not in the list').toEqual(['a']);
  });
});
