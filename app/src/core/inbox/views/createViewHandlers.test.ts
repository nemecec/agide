import { beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../commands/CommandRegistry';
import type { Caller, CommandResult } from '../../commands/types';
import { createAppEventBus, type AppEvent } from '../../events/index';
import type { SessionService } from '../../session/index';
import { openStore } from '../../store/index';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { SqliteInboxService } from '../SqliteInboxService';
import { ViewTracker } from '../ViewTracker';
import { registerViewCommands } from '../viewCommands';
import { BUILTIN_VIEWS, type InboxView } from '../viewTypes';
import { createViewHandlers } from './createViewHandlers';

const ui: Caller = { kind: 'ui' };
let registry: CommandRegistry;
let tree: SqliteTreeService;
let inbox: SqliteInboxService;
let events: AppEvent[];

const call = async <T = unknown>(id: string, input: unknown, caller: Caller = ui): Promise<CommandResult<T>> => (await registry.invoke(id, input, caller)) as CommandResult<T>;
const ok = <T>(result: CommandResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
const codeOf = (result: CommandResult): string => (result.ok ? 'ok' : result.error.code);
const save = (id: string, extra: Record<string, unknown> = {}) =>
  call<InboxView>('inbox_view_save', { id, name: `View ${id}`, folderId: null, filter: {}, sort: 'urgency_then_time', position: 10, ...extra });

beforeEach(() => {
  const db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree);
  const bus = createAppEventBus();
  events = [];
  bus.onAny((event) => void events.push(event));
  registry = new CommandRegistry();
  registerViewCommands(registry, createViewHandlers({ db, events: bus, inbox, tree, sessions: {} as SessionService, tracker: new ViewTracker(inbox) }));
});

describe('inbox_views_list', () => {
  it('lists the built-in views first and the saved views after them by position', async () => {
    ok(await save('late', { position: 20, name: 'Late' }));
    ok(await save('early', { position: 4, name: 'Early' }));
    const views = ok(await call<InboxView[]>('inbox_views_list', {}));
    expect(views.map((view) => view.id), 'built-in views, then saved views by position').toEqual([...BUILTIN_VIEWS.map((view) => view.id), 'early', 'late']);
    expect(views.slice(0, BUILTIN_VIEWS.length).every((view) => view.builtin), 'the first views are built in').toBe(true);
    expect(views.slice(BUILTIN_VIEWS.length).some((view) => view.builtin), 'saved views are not built in').toBe(false);
  });

  it('is not an agent tool', async () => {
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: tree.createFolder({ titleSource: 'user', title: 'A' }).id };
    expect(codeOf(await call('inbox_views_list', {}, agent)), 'an agent cannot list views').toBe('not_found');
    expect(codeOf(await save('mine').then(() => call('inbox_view_delete', { id: 'mine' }, agent))), 'an agent cannot delete a view').toBe('not_found');
    expect(codeOf(await call('inbox_open_item', { itemId: 'x' }, agent)), 'an agent cannot move the user\'s screen').toBe('not_found');
  });
});

describe('inbox_view_save', () => {
  it('stores a view with its folder, filter and sort and returns it, and announces the change', async () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'Billing' });
    const filter = { kinds: ['failure', 'alert'], states: ['new'], minUrgency: 'normal', sources: ['app'], text: 'deploy' };
    const saved = ok(await save('v1', { folderId: folder.id, filter, sort: 'project' }));
    expect(saved, 'the stored view').toEqual({ id: 'v1', name: 'View v1', folderId: folder.id, filter, sort: 'project', position: 10, builtin: false });
    expect(events.filter((event) => event.type === 'inbox.views_changed'), 'one change announced').toHaveLength(1);
    const listed = ok(await call<InboxView[]>('inbox_views_list', {}));
    expect(listed.find((view) => view.id === 'v1'), 'the list returns what was saved').toEqual(saved);
  });

  it('replaces the view that has the same id', async () => {
    ok(await save('v1', { name: 'First' }));
    ok(await save('v1', { name: 'Second', sort: 'time' }));
    const own = ok(await call<InboxView[]>('inbox_views_list', {})).filter((view) => !view.builtin);
    expect(own.map((view) => [view.name, view.sort]), 'one view, the later one').toEqual([['Second', 'time']]);
  });

  it('refuses an id of a built-in view, a folder that does not exist and a leaf', async () => {
    expect(codeOf(await save('all')), 'a built-in id').toBe('invalid_input');
    expect(codeOf(await save('needs-me', { name: 'Mine' })), 'another built-in id').toBe('invalid_input');
    expect(codeOf(await save('v1', { folderId: 'no-such-folder' })), 'an unknown folder').toBe('invalid_input');
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Tab', parentId: tree.createFolder({ titleSource: 'user', title: 'Home' }).id, surfaceType: 'note', surfaceId: 'n1' });
    expect(codeOf(await save('v2', { folderId: leaf.id })), 'a leaf is not a folder').toBe('invalid_input');
    expect(ok(await call<InboxView[]>('inbox_views_list', {})).filter((view) => !view.builtin), 'nothing was stored').toEqual([]);
    expect(events.filter((event) => event.type === 'inbox.views_changed'), 'no change announced').toEqual([]);
  });

  it('refuses a name or a filter the schema does not allow', async () => {
    expect(codeOf(await save('v1', { name: '  ' })), 'a blank name').toBe('invalid_input');
    expect(codeOf(await save('v1', { name: 'x'.repeat(61) })), 'a name over the limit').toBe('invalid_input');
    expect(codeOf(await save('v1', { filter: { kinds: ['nonsense'] } })), 'an unknown kind').toBe('invalid_input');
    expect(codeOf(await save('v1', { filter: { owner: 'me' } })), 'an unknown filter key').toBe('invalid_input');
  });

  it('removes a saved view together with its folder', async () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'Gone soon' });
    ok(await save('scoped', { folderId: folder.id }));
    ok(await save('global'));
    tree.remove(folder.id);
    const own = ok(await call<InboxView[]>('inbox_views_list', {})).filter((view) => !view.builtin);
    expect(own.map((view) => view.id), 'only the view without that folder is left').toEqual(['global']);
  });
});

describe('inbox_view_delete', () => {
  it('deletes a saved view and announces the change', async () => {
    ok(await save('v1'));
    events.length = 0;
    ok(await call('inbox_view_delete', { id: 'v1' }));
    expect(ok(await call<InboxView[]>('inbox_views_list', {})).some((view) => view.id === 'v1'), 'the view is gone').toBe(false);
    expect(events.map((event) => event.type), 'the change is announced').toEqual(['inbox.views_changed']);
  });

  it('keeps the built-in views and says when a view does not exist', async () => {
    expect(codeOf(await call('inbox_view_delete', { id: 'done' })), 'a built-in view').toBe('invalid_input');
    expect(codeOf(await call('inbox_view_delete', { id: 'nope' })), 'an unknown view').toBe('not_found');
    expect(ok(await call<InboxView[]>('inbox_views_list', {})).map((view) => view.id), 'the built-in views stay').toEqual(BUILTIN_VIEWS.map((view) => view.id));
  });
});

describe('inbox_open_item', () => {
  const post = (extra: Record<string, unknown> = {}) =>
    inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'mcp:inbox_post', message: 'm', textAuthor: 'agent', ...extra }).item;

  it('asks the layout to open the inbox on the item', async () => {
    const item = post();
    expect(ok(await call('inbox_open_item', { itemId: item.id })), 'the result names the item').toEqual({ opened: item.id });
    expect(events.filter((event) => event.type.startsWith('ui.')), 'one UI event').toEqual([{ type: 'ui.inbox_open_item', itemId: item.id }]);
  });

  it('says when the item does not exist and announces nothing', async () => {
    expect(codeOf(await call('inbox_open_item', { itemId: 'gone' })), 'unknown item').toBe('not_found');
    expect(events.filter((event) => event.type.startsWith('ui.')), 'no UI event').toEqual([]);
  });

  it('focuses the linked node of a reminder that a terminal dialog waits, and opens no inbox', async () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Claude session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const item = post({ folderId: folder.id, kind: 'input', source: 'app', origin: 'hooks:terminal_dialog', linkNodeId: leaf.id, payload: { focusLink: true } });
    expect(ok(await call('inbox_open_item', { itemId: item.id })), 'the result names the node').toEqual({ opened: item.id, focused: leaf.id });
    expect(events.filter((event) => event.type.startsWith('ui.')), 'the node comes to the front').toEqual([{ type: 'ui.focus_node', nodeId: leaf.id, userRequested: true }]);
  });

  it('opens the inbox when the tree no longer has the node that the item still names', async () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Claude session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const stale = post({ linkNodeId: leaf.id, payload: { focusLink: true } });
    const lagging = new CommandRegistry();
    const forgetful = Object.create(tree, { get: { value: () => undefined } }) as SqliteTreeService;
    registerViewCommands(lagging, createViewHandlers({ db: openStore(':memory:'), events: createAppEventBus(), inbox, tree: forgetful, sessions: {} as SessionService, tracker: new ViewTracker(inbox) }));
    const result = await lagging.invoke('inbox_open_item', { itemId: stale.id }, ui);
    expect(result, 'the item opens in the inbox').toEqual({ ok: true, value: { opened: stale.id } });
  });

  it('opens the inbox when the linked node of a focus link is gone, and for a payload that only looks like one', async () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Claude session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const orphan = post({ linkNodeId: leaf.id, payload: { focusLink: true } });
    tree.remove(leaf.id);
    const lookalike = post({ message: 'other', linkNodeId: folder.id, payload: { focusLink: 'true' } });
    await call('inbox_open_item', { itemId: orphan.id });
    await call('inbox_open_item', { itemId: lookalike.id });
    expect(events.filter((event) => event.type.startsWith('ui.')), 'both open the inbox').toEqual([
      { type: 'ui.inbox_open_item', itemId: orphan.id },
      { type: 'ui.inbox_open_item', itemId: lookalike.id },
    ]);
  });
});
