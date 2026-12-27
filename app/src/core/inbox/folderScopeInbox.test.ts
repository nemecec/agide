import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller, CommandResult } from '../commands/types';
import type { SessionInfo, SessionService } from '../session/types';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { registerInboxCommands } from './inboxCommands';
import { ItemContext } from './ItemContext';
import { SqliteInboxService } from './SqliteInboxService';
import type { NewItem } from './types';
import { ViewTracker } from './ViewTracker';
import type { ItemRow } from './viewTypes';

/** What an agent may see of the inbox of other folders. Every title and text of the other folders holds `SECRET`. */

const ui: Caller = { kind: 'ui' };
const MARK = 'SECRET';

type Listed = { items: ItemRow[]; unread: number };

let registry: CommandRegistry;
let tree: SqliteTreeService;
let inbox: SqliteInboxService;
let sessions: Map<string, SessionInfo>;
let context: ItemContext;
let above: string;
let mine: string;
let below: string;
let other: string;
let agent: Caller & { kind: 'mcp' };

const call = async <T = unknown>(id: string, input: unknown, caller: Caller = agent): Promise<CommandResult<T>> => (await registry.invoke(id, input, caller)) as CommandResult<T>;
const ok = <T>(result: CommandResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
/** Adds a session, or gives a known one another title and folder. */
const session = (id: string, title: string, folderId: string) => {
  const leaf = tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === id);
  if (leaf) tree.move(leaf.id, { parentId: folderId });
  else tree.createLeaf({ titleSource: 'user', title, parentId: folderId, surfaceType: 'claude-session', surfaceId: id });
  sessions.set(id, { id, title, folderId, status: 'idle' } as SessionInfo);
};
const post = (folderId: string | null, message: string, extra: Partial<NewItem> = {}) => inbox.post({ folderId, kind: 'status', source: 'app', origin: 'test', message, textAuthor: 'app', ...extra }).item;

beforeEach(() => {
  const db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree);
  sessions = new Map();
  context = new ItemContext(db, tree, { get: (id) => sessions.get(id) } as Pick<SessionService, 'get'>);
  registry = new CommandRegistry();
  registerInboxCommands(registry, { inbox, tree, context, views: new ViewTracker(inbox) });
  above = tree.createFolder({ titleSource: 'user', title: `${MARK} above` }).id;
  mine = tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: above }).id;
  below = tree.createFolder({ titleSource: 'user', title: 'Below', parentId: mine }).id;
  other = tree.createFolder({ titleSource: 'user', title: `${MARK} other`, parentId: above }).id;
  session('me', 'My session', mine);
  agent = { kind: 'mcp', sessionId: 'me', folderId: mine };
});

describe('inbox_list of an agent', () => {
  it('counts the unread items of its own folder and below only', async () => {
    post(mine, 'here');
    for (const message of ['below', 'also below']) post(below, message);
    post(mine, 'quiet', { urgency: 'low' });
    inbox.markSeen(post(mine, 'read').id);
    for (const folder of [above, other, null]) post(folder, `${MARK} item`);
    expect(ok<Listed>(await call('inbox_list', {})).unread, 'the new items of its folder with normal or high urgency').toBe(3);
    expect(ok<Listed>(await call('inbox_list', { folderId: below, limit: 1 })).unread, 'the new items of the folder that is listed, also those past the limit').toBe(2);
    expect(ok<Listed>(await call('inbox_list', { folderId: below }, ui)).unread, 'the user counts the displayed folder').toBe(2);
  });

  it('names its own folder as the project when the project folder lies above, and a project below by its name', async () => {
    context.setProjectSummary(above, `${MARK} summary`);
    post(mine, 'here');
    const names = async (caller: Caller) => ok<Listed>(await call('inbox_list', {}, caller)).items.map((item) => item.projectName);
    expect(await names(agent), 'the title of the folder above stays out').toEqual(['Mine']);
    expect(await names(ui), 'the user reads the marked project').toEqual([`${MARK} above`]);
    inbox.resolve(inbox.list()[0]!.id, 'dismissed');
    post(below, 'below');
    expect(ok<Listed>(await call('inbox_list', { folderId: below })).items.map((item) => item.projectName), 'the folder of the agent, also when it lists a folder below').toEqual(['Mine']);
    context.setProjectSummary(below, 'a project of its own');
    expect(await names(agent), 'a project below its folder').toEqual(['Below']);
  });

  it('withholds a done item session at the top level despite its retained folder', async () => {
    session('guest', 'Guest', mine);
    const item = post(mine, 'done here', { sessionId: 'guest' });
    inbox.resolve(item.id, 'acted');
    const leaf = tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 'guest')!;
    tree.move(leaf.id, { parentId: null });
    expect(context.forItem(item, mine).session).toBeUndefined();
  });

  it('leaves out the name of a session that left the folder, whose done item stays', async () => {
    session('guest', 'Guest', below);
    inbox.resolve(post(mine, 'done here', { sessionId: 'guest' }).id, 'acted');
    const names = async (caller: Caller) => ok<Listed>(await call('inbox_list', { states: ['done'] }, caller)).items.map((item) => item.sessionName);
    expect(await names(agent), 'a session below the folder').toEqual(['Guest']);
    session('guest', `${MARK} session`, other);
    expect(await names(agent), 'the title of a session elsewhere stays out').toEqual([undefined]);
    expect(await names(ui), 'the user reads it').toEqual([`${MARK} session`]);
  });

  it('shows nothing of the folders around it, whatever the filter', async () => {
    for (const folder of [above, other, null]) post(folder, `${MARK} item`, { kind: 'alert', urgency: 'high' });
    for (const input of [{}, { text: MARK }, { kinds: ['alert'] }, { minUrgency: 'high' }, { states: ['new', 'seen', 'snoozed', 'done'], limit: 200 }, { sources: ['app'] }]) {
      expect(ok<Listed>(await call('inbox_list', input)), `the answer to ${JSON.stringify(input)}`).toEqual({ items: [], unread: 0, waiting: 0, hasMore: false });
    }
  });

  it('refuses the folder above it and a node elsewhere', async () => {
    for (const folderId of [above, other]) expect(await call('inbox_list', { folderId }), 'a folder outside').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  });
});

describe('inbox_resolve of an agent', () => {
  it('answers an item of another folder with its own id only, and leaves the item open', async () => {
    for (const folder of [above, other, null]) {
      const item = post(folder, `${MARK} item`, { sessionId: agent.sessionId, origin: 'mcp:inbox_post' });
      const result = await call('inbox_resolve', { itemId: item.id });
      expect(result, 'refused as outside, with a text that names no folder but its own').toEqual({ ok: false, error: { code: 'out_of_scope', message: `inbox item ${item.id} is not in your folder ${mine}` } });
      expect(inbox.get(item.id)?.state, 'the item is unchanged').toBe('new');
    }
  });

  it('answers its own item with the names that inbox_list gives', async () => {
    context.setProjectSummary(above, `${MARK} summary`);
    const { itemId } = ok<{ itemId: string }>(await call('inbox_post', { message: 'm' }));
    const row = ok<ItemRow>(await call('inbox_resolve', { itemId }));
    expect([row.projectName, row.sessionName, row.state], 'names inside the folder').toEqual(['Mine', 'My session', 'done']);
  });
});

describe('inbox_post of an agent', () => {
  it('stores nothing when the link names a node outside or an unknown node', async () => {
    const foreign = tree.createLeaf({ titleSource: 'user', title: `${MARK} tab`, parentId: other, surfaceType: 'browser-tab', surfaceId: 'tab' }).id;
    for (const [nodeId, code] of [[foreign, 'out_of_scope'], [other, 'out_of_scope'], [above, 'out_of_scope'], ['no-such-node', 'not_found']] as const) {
      const result = await call('inbox_post', { message: 'm', link: { nodeId } });
      expect(result, `link to ${nodeId}`).toMatchObject({ ok: false, error: { code } });
      expect(JSON.stringify(result), 'no title in the answer').not.toContain(MARK);
    }
    expect(inbox.list(), 'nothing posted').toEqual([]);
  });

  it('keeps the update beyond the post limit in the folder and the session of the caller', async () => {
    let last = '';
    for (let index = 0; index < 30; index += 1) last = ok<{ itemId: string }>(await call('inbox_post', { message: `update ${index}` })).itemId;
    expect(inbox.get(last), 'the collected item').toMatchObject({ message: 'More updates from this session', folderId: mine, sessionId: agent.sessionId });
  });

  it('collects the updates beyond the post limit per session, so none lands in the item of another folder', async () => {
    const stranger: Caller = { kind: 'mcp', sessionId: 'stranger', folderId: other };
    const last = { mine: '', stranger: '' };
    for (let index = 0; index < 30; index += 1) {
      last.mine = ok<{ itemId: string }>(await call('inbox_post', { message: `update ${index}` })).itemId;
      last.stranger = ok<{ itemId: string }>(await call('inbox_post', { message: `${MARK} ${index}` }, stranger)).itemId;
    }
    expect(inbox.get(last.mine)?.details, 'the text the first session collected').toBe('update 29');
    expect(inbox.get(last.stranger), 'the item of the other session').toMatchObject({ folderId: other, sessionId: 'stranger', details: `${MARK} 29` });
  });
});

it('looks up session leaves once per agent list and never for the user', async () => {
  for (let i = 0; i < 20; i++) post(mine, `item ${i}`, { sessionId: 'me' });
  const list = vi.spyOn(tree, 'list');
  expect(ok<Listed>(await call('inbox_list', {}, ui)).items).toHaveLength(20);
  expect(list).not.toHaveBeenCalled();
  expect(ok<Listed>(await call('inbox_list', {})).items.every((item) => item.sessionName === 'My session')).toBe(true);
  expect(list).toHaveBeenCalledTimes(1);
  list.mockRestore();
});
