import { registerTreeCommands } from './treeCommands';
import { describe, expect, it } from 'vitest';
import { createAppEventBus, type AppEvent } from '../events/index';
import { InMemoryTreeService } from '../tree/index';
import { CommandRegistry } from './CommandRegistry';
import { registerBuiltinCommands } from './builtinCommands';
import { RemovalGuards, type RemovalGuard } from './removalGuard';
import type { Caller } from './types';

function setup() {
  const tree = new InMemoryTreeService();
  const events = createAppEventBus();
  const seen: AppEvent[] = [];
  events.onAny((e) => seen.push(e));
  const registry = new CommandRegistry();
  registerBuiltinCommands(registry, { tree, events });
  return { tree, registry, seen };
}
const ui: Caller = { kind: 'ui' };

describe('tree commands for the UI caller', () => {
  it('creates, renames, moves and removes nodes anywhere in the tree', async () => {
    const { tree, registry } = setup();
    const a = await registry.invoke('ui_create_folder', { title: 'A' }, ui);
    const b = await registry.invoke('ui_create_folder', { title: 'B' }, ui);
    if (!a.ok || !b.ok) throw new Error('folders were not created');
    const aId = (a.value as { id: string }).id;
    const bId = (b.value as { id: string }).id;
    await registry.invoke('ui_rename_node', { nodeId: aId, title: 'A2' }, ui);
    await registry.invoke('ui_move_node', { nodeId: bId, parentId: aId }, ui);
    expect(tree.get(bId)?.parentId, 'B moved under A').toBe(aId);
    expect(tree.get(aId)?.title, 'A renamed').toBe('A2');
    const removed = await registry.invoke('ui_remove_node', { nodeId: aId }, ui);
    expect(removed, 'removal lists the subtree').toEqual({ ok: true, value: { removedIds: [aId, bId] } });
    expect(tree.list(), 'tree is empty').toEqual([]);
  });

  it('maps tree errors to command error codes', async () => {
    const { registry } = setup();
    expect(await registry.invoke('ui_rename_node', { nodeId: 'zzz', title: 'x' }, ui), 'unknown node').toMatchObject({ error: { code: 'not_found' } });
    const f = await registry.invoke('ui_create_folder', { title: 'F' }, ui);
    const id = f.ok ? (f.value as { id: string }).id : '';
    expect(await registry.invoke('ui_move_node', { nodeId: id, parentId: id }, ui), 'cycle').toMatchObject({ error: { code: 'invalid_input' } });
  });

  it('gives every UI-bound command an MCP tool or a stated exemption', () => {
    const { registry } = setup();
    const missing = registry.list().filter((c) => c.ui !== false && !c.mcp && !c.mcpExempt).map((c) => c.id);
    expect(missing, 'UI-bound commands without a tool and without a reason').toEqual([]);
  });

  it('takes 1 to 200 pairs of a node and its title for ui_confirm_titles, from the user alone', async () => {
    const { registry } = setup();
    const pair = { nodeId: 'n1', title: ' A ' };
    const codeOf = async (input: unknown, caller: Caller = ui) => {
      const result = await registry.invoke('ui_confirm_titles', input, caller);
      return result.ok ? 'ok' : result.error.code;
    };
    expect(await codeOf({ titles: [] }), 'an empty list').toBe('invalid_input');
    expect(await codeOf({ titles: Array.from({ length: 201 }, () => pair) }), '201 pairs').toBe('invalid_input');
    expect(await codeOf({ titles: [{ ...pair, extra: 1 }] }), 'an extra key in a pair').toBe('invalid_input');
    expect(await codeOf({ titles: [pair], extra: 1 }), 'an extra key beside the list').toBe('invalid_input');
    expect(await codeOf({ titles: [{ nodeId: 'n1', title: '' }] }), 'an empty title').toBe('invalid_input');
    expect(await codeOf({ titles: Array.from({ length: 200 }, () => pair) }), '200 valid pairs').toBe('ok');
    expect(await codeOf({ titles: [pair] }, { kind: 'mcp', sessionId: 's1', folderId: 'f1' }), 'an agent').toBe('not_found');
  });
});

describe('the removal guard of ui_remove_node', () => {
  function guarded(guard: RemovalGuard) {
    const tree = new InMemoryTreeService();
    const events = createAppEventBus();
    const registry = new CommandRegistry();
    registerBuiltinCommands(registry, { tree, events, removalGuard: guard });
    const home = tree.createFolder({ titleSource: 'user', title: 'Home' });
    const sub = tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: home.id });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: sub.id, surfaceType: 'note', surfaceId: 'n1' });
    const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
    tree.createLeaf({ titleSource: 'user', title: 'Agent', parentId: home.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: home.id };
    return { tree, registry, home, sub, leaf, other, agent };
  }

  it('asks the guard with the ids of the whole subtree, the caller and the call\'s signal, and removes after proceed', async () => {
    const seen: { ids: readonly string[]; caller: Caller; signal: AbortSignal }[] = [];
    const { tree, registry, sub, leaf, agent } = guarded((ids, caller, signal) => {
      seen.push({ ids, caller, signal });
      return Promise.resolve('proceed');
    });
    const controller = new AbortController();
    const removed = await registry.invoke('ui_remove_node', { nodeId: sub.id }, agent, controller.signal);
    expect(removed, 'the subtree is removed after proceed').toEqual({ ok: true, value: { removedIds: [sub.id, leaf.id] } });
    expect(seen[0]?.ids, 'the guard got the node and everything below it').toEqual([sub.id, leaf.id]);
    expect(seen[0]?.caller, 'the guard got the caller').toEqual(agent);
    expect(seen[0]?.signal, 'the guard got the signal of the call').toBe(controller.signal);
    expect(tree.get(leaf.id), 'the note leaf is gone').toBeUndefined();
  });

  it('removes nothing and returns the access result while a request is pending or denied', async () => {
    const pending = { access: 'pending' as const, requestId: 'r1', note: 'wait' };
    const { tree, registry, sub, leaf, agent } = guarded(() => Promise.resolve(pending));
    expect(await registry.invoke('ui_remove_node', { nodeId: sub.id }, agent), 'the tool returns the pending result').toEqual({ ok: true, value: pending });
    expect(tree.get(leaf.id)?.id, 'the note leaf stays').toBe(leaf.id);
    expect(tree.get(sub.id)?.id, 'the folder stays').toBe(sub.id);
    const denied = { access: 'denied' as const, requestId: 'r2', reason: 'user' as const, message: 'No' };
    const second = guarded(() => Promise.resolve(denied));
    expect(await second.registry.invoke('ui_remove_node', { nodeId: second.sub.id }, second.agent), 'the tool returns the denial with the message').toEqual({ ok: true, value: denied });
    expect(second.tree.get(second.leaf.id)?.id, 'nothing is removed after a denial').toBe(second.leaf.id);
  });

  it('returns the ids that the guard\'s own removal took, and does not remove again', async () => {
    let calls = 0;
    const { registry, sub, leaf, agent, tree } = guarded(() => {
      calls += 1;
      return Promise.resolve({ removedIds: ['x1', 'x2'] });
    });
    const removed = await registry.invoke('ui_remove_node', { nodeId: sub.id }, agent);
    expect(removed, 'the ids come from the guard').toEqual({ ok: true, value: { removedIds: ['x1', 'x2'] } });
    expect(calls, 'the guard ran once').toBe(1);
    expect(tree.get(leaf.id)?.id, 'the command removed nothing itself').toBe(leaf.id);
  });

  it('does not ask the guard for the user, for a node outside the folder or for the session\'s own folder', async () => {
    let calls = 0;
    const { tree, registry, sub, home, other, agent } = guarded(() => {
      calls += 1;
      return Promise.resolve({ access: 'pending', requestId: 'r', note: 'wait' });
    });
    expect(await registry.invoke('ui_remove_node', { nodeId: sub.id }, ui), 'the user removes at once').toMatchObject({ ok: true, value: { removedIds: [sub.id, expect.any(String)] } });
    expect(await registry.invoke('ui_remove_node', { nodeId: other.id }, agent), 'a node of another folder').toMatchObject({ error: { code: 'out_of_scope' } });
    expect(await registry.invoke('ui_remove_node', { nodeId: home.id }, agent), 'the session\'s own folder').toMatchObject({ error: { code: 'out_of_scope' } });
    expect(calls, 'the guard was not asked').toBe(0);
    expect(tree.get(home.id)?.id, 'the folder is still there').toBe(home.id);
  });

  it('runs a command without a guard as before', async () => {
    const { tree, registry } = setup();
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const sub = tree.createFolder({ titleSource: 'user', title: 'S', parentId: folder.id });
    expect(await registry.invoke('ui_remove_node', { nodeId: sub.id }, { kind: 'mcp', sessionId: 's', folderId: folder.id }), 'an MCP removal without a guard').toEqual({ ok: true, value: { removedIds: [sub.id] } });
  });
});

describe('RemovalGuards', () => {
  const caller: Caller & { kind: 'mcp' } = { kind: 'mcp', sessionId: 's', folderId: 'f' };
  const signal = new AbortController().signal;

  it('proceeds when no guard is registered or every guard says proceed', async () => {
    const guards = new RemovalGuards();
    expect(await guards.run(['a'], caller, signal), 'no guard').toBe('proceed');
    guards.add(() => Promise.resolve('proceed'));
    expect(await guards.run(['a'], caller, signal), 'a guard that proceeds').toBe('proceed');
  });

  it('returns the first verdict that is not proceed and does not ask the later guards', async () => {
    const guards = new RemovalGuards();
    const asked: string[] = [];
    guards.add(() => Promise.resolve('proceed'));
    guards.add(() => {
      asked.push('second');
      return Promise.resolve({ access: 'pending', requestId: 'r', note: 'n' });
    });
    guards.add(() => {
      asked.push('third');
      return Promise.resolve('proceed');
    });
    expect(await guards.run(['a'], caller, signal), 'the second guard decides').toMatchObject({ access: 'pending' });
    expect(asked, 'the third guard is not asked').toEqual(['second']);
  });

  it('forgets a guard that was removed', async () => {
    const guards = new RemovalGuards();
    const off = guards.add(() => Promise.resolve({ access: 'denied', requestId: 'r', reason: 'user' }));
    off();
    expect(await guards.run(['a'], caller, signal), 'no guard left').toBe('proceed');
  });
});


describe('title writers and the sealed folder', () => {
  it.each(['user', 'agent', 'assistant'] as const)('records %s for creates and renames', async (source) => {
    const { tree, registry } = setup();
    const root = tree.createFolder({ titleSource: 'user', title: 'root' });
    const caller: Caller = source === 'user' ? ui : { kind: 'mcp', sessionId: 's', folderId: root.id, ...(source === 'assistant' ? { toolSet: 'assistant' as const } : {}) };
    await registry.invoke('ui_create_folder', { title: 'folder', parentId: root.id }, caller);
    await registry.invoke('ui_create_leaf', { title: 'leaf', parentId: root.id, surfaceType: 'browser-tab', surfaceId: 'n' }, caller);
    expect(tree.children(root.id).map((node) => node.titleSource), 'both create commands record caller').toEqual([source, source]);
    await registry.invoke('ui_rename_node', { nodeId: root.id, title: 'renamed' }, caller);
    expect(tree.get(root.id)?.titleSource, 'rename records caller').toBe(source);
  });

  it('confirms exact pairs in a sealed folder and skips stale or missing titles', async () => {
    const { tree, registry } = setup();
    const root = tree.createFolder({ title: 'root', titleSource: 'external' });
    const stale = tree.createFolder({ title: 'changed', titleSource: 'agent', parentId: root.id });
    tree.seal(root.id, 'assistant');
    const result = await registry.invoke('ui_confirm_titles', { titles: [
      { nodeId: root.id, title: 'root' }, { nodeId: stale.id, title: 'old' },
      { nodeId: stale.id, title: 'changed ' }, { nodeId: 'missing', title: 'missing' },
    ] }, ui);
    expect(result, 'exact pair confirmed and other pairs skipped').toEqual({ ok: true, value: { confirmed: 1, skipped: [stale.id, stale.id, 'missing'] } });
    expect(tree.get(root.id)?.titleSource, 'matching title becomes user text').toBe('user');
    expect(tree.get(stale.id)?.titleSource, 'stale title retains its source').toBe('agent');
  });

  it('takes hidden characters out of a title that the user confirms and did not type', async () => {
    const { tree, registry } = setup();
    const confirm = async (title: string, titleSource: 'external' | 'user') => {
      const { id } = tree.createFolder({ title, titleSource });
      const result = await registry.invoke('ui_confirm_titles', { titles: [{ nodeId: id, title }] }, ui);
      return [result.ok && (result.value as { confirmed: number }).confirmed, tree.get(id)?.title, tree.get(id)?.titleSource];
    };
    expect(await confirm('in\u202Evo\u200Bice', 'external'), 'the title of a page').toEqual([1, 'invoice', 'user']);
    expect(await confirm('\u200B\u3164', 'external'), 'nothing is left to confirm').toEqual([0, '\u200B\u3164', 'external']);
    expect(await confirm('in\u200Bvoice', 'user'), 'typed by the user').toEqual([1, 'in\u200Bvoice', 'user']);
  });

  it.each(['ui', 'mcp'] as const)('maps sealed changes to refused for %s', async (kind) => {
    const { tree, registry } = setup();
    const root = tree.createFolder({ titleSource: 'user', title: 'root' });
    const child = tree.createFolder({ titleSource: 'user', title: 'child', parentId: root.id });
    tree.seal(root.id, 'assistant');
    const before = tree.list();
    const caller: Caller = kind === 'ui' ? ui : { kind, sessionId: 's', folderId: root.id };
    for (const [command, input] of [
      ['ui_create_folder', { title: 'x', parentId: root.id }],
      ['ui_create_leaf', { title: 'x', parentId: root.id, surfaceType: 'browser-tab', surfaceId: 'n' }],
      ['ui_move_node', { nodeId: child.id, parentId: root.id }],
      ['ui_remove_node', { nodeId: child.id }],
    ] as const) {
      expect(await registry.invoke(command, input, caller), 'sealed command refusal').toMatchObject({ ok: false, error: { code: 'refused', message: "The Assistant folder belongs to the assistant; turn it off or remove it in the assistant's settings" } });
      expect(tree.list(), 'command leaves the tree unchanged').toEqual(before);
    }
  });
});

it('refuses removal of the callers folder after the removal guard waits', async () => {
  const tree = new InMemoryTreeService();
  const home = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const target = tree.createFolder({ titleSource: 'user', title: 'Child', parentId: home.id });
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: home.id, surfaceType: 'claude-session', surfaceId: 's1' });
  const registry = new CommandRegistry();
  registerTreeCommands(registry, { tree, events: createAppEventBus(), removalGuard: async () => {
    tree.move(leaf.id, { parentId: target.id });
    return 'proceed';
  } });
  expect(await registry.invoke('ui_remove_node', { nodeId: target.id }, { kind: 'mcp', sessionId: 's1', folderId: home.id })).toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  expect(tree.get(leaf.id)).toBeDefined();
});
