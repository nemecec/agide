import { describe, expect, it } from 'vitest';
import { createAppEventBus, type AppEvent } from '../events/index';
import { callTool } from '../mcp/tools';
import { openStore } from '../store/index';
import { InMemoryTreeService, SqliteTreeService, type TreeService } from '../tree/index';
import { CommandRegistry } from './CommandRegistry';
import { registerBuiltinCommands } from './builtinCommands';
import type { RemovalGuard } from './removalGuard';
import type { Caller } from './types';

/** Stands in every id and title of the other folder. */
const MARKER = 'billing';

/** Two sibling folders. The agent belongs to Mine, which holds a folder with a leaf; Billing holds the same. */
function world(removalGuard?: RemovalGuard, makeTree: (newId: () => string) => TreeService = (newId) => new InMemoryTreeService(newId)) {
  let prefix = 'own';
  let next = 0;
  const tree = makeTree(() => `${prefix}-${(next += 1)}`);
  const events = createAppEventBus();
  const seen: AppEvent[] = [];
  events.onAny((event) => seen.push(event));
  const registry = new CommandRegistry();
  registerBuiltinCommands(registry, { tree, events, ...(removalGuard === undefined ? {} : { removalGuard }) });
  const root = tree.createFolder({ titleSource: 'user', title: 'Root' }).id;
  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: root }).id;
  const inside = tree.createFolder({ titleSource: 'user', title: 'Inside', parentId: mine }).id;
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Leaf', parentId: inside, surfaceType: 'note', surfaceId: 'n1' }).id;
  prefix = MARKER;
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Billing', parentId: root }).id;
  const theirFolder = tree.createFolder({ titleSource: 'user', title: `Folder of ${MARKER}`, parentId: theirs }).id;
  const theirLeaf = tree.createLeaf({ titleSource: 'user', title: `Note of ${MARKER}`, parentId: theirFolder, surfaceType: 'note', surfaceId: `${MARKER}-note` }).id;
  prefix = 'new';
  const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: mine };
  if (removalGuard) tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: mine, surfaceType: 'claude-session', surfaceId: 's1' });
  const call = async (id: string, input: unknown) => {
    const result = await callTool(registry, id, input, agent);
    const [part] = result.content;
    const text = part?.type === 'text' ? part.text : '';
    return { code: result.isError === true ? text.split(':')[0] : 'ok', text };
  };
  return { tree, registry, seen, root, mine, inside, leaf, theirs, theirFolder, theirLeaf, agent, call };
}
type World = ReturnType<typeof world>;

describe.each([
  ['in memory', (newId: () => string): TreeService => new InMemoryTreeService(newId)],
  ['in SQLite', (newId: () => string): TreeService => new SqliteTreeService(openStore(':memory:'), newId)],
])('the tree tools of an agent, with the tree %s', (_name, makeTree) => {
  /** Every call that names a node outside the folder: once the target, once the place it goes to. */
  const foreign: [string, (w: World) => [string, Record<string, unknown>]][] = [
    ['a folder created in another folder', (w) => ['ui_create_folder', { title: 'X', parentId: w.theirs }]],
    ['a folder created in the parent of its own folder', (w) => ['ui_create_folder', { title: 'X', parentId: w.root }]],
    ['a leaf created in another folder', (w) => ['ui_create_leaf', { title: 'X', surfaceType: 'browser-tab', surfaceId: 't', parentId: w.theirFolder }]],
    ['a node of another folder moved into its own', (w) => ['ui_move_node', { nodeId: w.theirLeaf, parentId: w.mine }]],
    ['a node of its own moved into another folder', (w) => ['ui_move_node', { nodeId: w.inside, parentId: w.theirs }]],
    ['a node of its own moved beside its folder', (w) => ['ui_move_node', { nodeId: w.inside, parentId: w.root }]],
    ['a node of its own moved to the top level', (w) => ['ui_move_node', { nodeId: w.inside, parentId: null }]],
    ['its own folder moved into another folder', (w) => ['ui_move_node', { nodeId: w.mine, parentId: w.theirs }]],
    ['a node of another folder renamed', (w) => ['ui_rename_node', { nodeId: w.theirFolder, title: 'X' }]],
    ['the parent of its own folder renamed', (w) => ['ui_rename_node', { nodeId: w.root, title: 'X' }]],
    ['a node of another folder removed', (w) => ['ui_remove_node', { nodeId: w.theirLeaf }]],
    ['the parent of its own folder removed', (w) => ['ui_remove_node', { nodeId: w.root }]],
    ['a node of another folder focused', (w) => ['ui_focus_node', { nodeId: w.theirLeaf }]],
  ];

  it.each(foreign)('refuse %s', async (_what, input) => {
    const w = world(undefined, makeTree);
    const [before, events] = [w.tree.list(), w.seen.length];
    const reply = await w.call(...input(w));
    expect(reply.code, 'the code of the refusal').toBe('out_of_scope');
    expect(reply.text, 'the refusal does not give the title of the node').not.toMatch(/Billing|of billing|Root/);
    expect(w.tree.list(), 'the tree is unchanged').toEqual(before);
    expect(w.seen.length, 'nothing is announced').toBe(events);
  });

  it('refuse an unknown id as not found, as the target and as the place', async () => {
    const w = world(undefined, makeTree);
    const inputs: [string, Record<string, unknown>][] = [
      ['ui_create_folder', { title: 'X', parentId: 'gone' }],
      ['ui_create_leaf', { title: 'X', surfaceType: 'browser-tab', surfaceId: 't', parentId: 'gone' }],
      ['ui_move_node', { nodeId: 'gone', parentId: w.mine }],
      ['ui_move_node', { nodeId: w.inside, parentId: 'gone' }],
      ['ui_rename_node', { nodeId: 'gone', title: 'X' }],
      ['ui_remove_node', { nodeId: 'gone' }],
      ['ui_focus_node', { nodeId: 'gone' }],
    ];
    for (const [id, input] of inputs) expect((await w.call(id, input)).code, `${id} with ${JSON.stringify(input)}`).toBe('not_found');
  });

  it('list the own folder and what lies below it, as nodes and as surfaces', async () => {
    const w = world(undefined, makeTree);
    const nodes = await w.call('ui_list_tree', {});
    expect((JSON.parse(nodes.text) as { nodes: { id: string }[] }).nodes.map((node) => node.id), 'the nodes').toEqual([w.mine, w.inside, w.leaf]);
    const surfaces = await w.call('surfaces_list', {});
    expect((JSON.parse(surfaces.text) as { surfaces: { nodeId: string }[] }).surfaces.map((surface) => surface.nodeId), 'the surfaces').toEqual([w.leaf]);
    expect(nodes.text + surfaces.text, 'nothing of the other folder').not.toContain(MARKER);
  });

  it('follow a node that the user moves into the folder and out of it', async () => {
    const w = world(undefined, makeTree);
    w.tree.move(w.theirFolder, { parentId: w.inside });
    expect((await w.call('ui_rename_node', { nodeId: w.theirLeaf, title: 'X' })).code, 'a leaf two levels below a moved folder is in the folder').toBe('ok');
    w.tree.move(w.inside, { parentId: w.theirs });
    expect((await w.call('ui_rename_node', { nodeId: w.leaf, title: 'X' })).code, 'the leaf went out with its folder').toBe('out_of_scope');
    expect((await w.call('ui_rename_node', { nodeId: w.theirLeaf, title: 'X' })).code, 'the other leaf went out with it').toBe('out_of_scope');
  });

  it('reach nothing once the folder of the session is gone', async () => {
    const w = world(undefined, makeTree);
    w.tree.remove(w.mine);
    expect(w.tree.isWithin(w.mine, w.mine), 'a removed folder does not contain itself').toBe(false);
    expect(await w.call('ui_list_tree', {}), 'the list is empty').toEqual({ code: 'ok', text: '{"nodes":[]}' });
    expect((await w.call('ui_create_folder', { title: 'X' })).code, 'a folder without a place').toBe('not_found');
    expect((await w.call('ui_rename_node', { nodeId: w.theirs, title: 'X' })).code, 'a node that exists').toBe('out_of_scope');
  });

  it('keep the folder of the session: it is neither removed nor moved', async () => {
    const w = world(undefined, makeTree);
    expect((await w.call('ui_remove_node', { nodeId: w.mine })).code, 'removed').toBe('out_of_scope');
    expect((await w.call('ui_move_node', { nodeId: w.mine, parentId: w.inside })).code, 'moved below itself').toBe('invalid_input');
    expect(w.tree.get(w.mine)?.parentId, 'the folder stays').toBe(w.root);
  });
});

describe('a leaf that an agent creates', () => {
  it.each(['claude-session', 'note', 'mount', 'profile-setup', 'swarm'])('cannot have the type %s, which a module creates with its surface', async (surfaceType) => {
    const w = world();
    const before = w.tree.list();
    const reply = await w.call('ui_create_leaf', { title: 'X', surfaceType, surfaceId: `${MARKER}-note` });
    expect(reply.code, 'the refusal').toBe('invalid_input');
    expect(w.tree.list(), 'no leaf is added').toEqual(before);
  });
});

describe('ui_remove_node after a guard that waited', () => {
  it('refuses a node that left the folder meanwhile, and removes nothing', async () => {
    let move = (): void => undefined;
    const w = world(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      move();
      return 'proceed';
    });
    move = () => void w.tree.move(w.inside, { parentId: w.theirs });
    expect((await w.call('ui_remove_node', { nodeId: w.inside })).code, 'the node lies in the other folder').toBe('out_of_scope');
    expect(w.tree.get(w.leaf)?.id, 'the subtree stays').toBe(w.leaf);
  });

  it('answers not found for a node that is gone meanwhile', async () => {
    let remove = (): void => undefined;
    const w = world(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      remove();
      return 'proceed';
    });
    remove = () => void w.tree.remove(w.inside);
    expect((await w.call('ui_remove_node', { nodeId: w.inside })).code, 'the node is gone').toBe('not_found');
  });
});

it('refuses removal when the caller moves while the guard waits', async () => {
  let leave = () => {};
  const w = world(async () => { leave(); return 'proceed'; });
  leave = () => { w.tree.move(w.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 's1')!.id, { parentId: null }); };
  expect((await w.call('ui_remove_node', { nodeId: w.inside })).code).toBe('out_of_scope');
  expect(w.tree.get(w.inside)).toBeDefined();
});
