import { SqliteAuditStore } from './auditStore';
import { inputJsonSchema } from '../commands/jsonSchema';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../commands/CommandRegistry';
import { notBuiltHandlers } from '../commands/commandTable';
import type { ToolSet } from '../commands/types';
import { toolsFrom } from '../mcp/tools';
import { ASSISTANT_COMMANDS, registerAssistantCommands } from './commands';

let registry: CommandRegistry;
let unregister: () => void;
beforeEach(() => {
  registry = new CommandRegistry();
  registry.register({ id: 'test_default', title: 'Default', description: 'A command that names no tool set.', input: z.strictObject({}), ui: false, mcp: true, run: () => null });
  unregister = registerAssistantCommands(registry, notBuiltHandlers(ASSISTANT_COMMANDS));
});

const listed = (set: ToolSet): string[] => toolsFrom(registry, 'app', set).map((tool) => tool.name).sort();

describe('the commands of the assistant', () => {
  it('gives the assistant exactly its reads and actions', () => {
    expect(listed('assistant'), 'the tools of the set assistant').toEqual(['assistant_context', 'assistant_digest', 'assistant_events', 'assistant_focus', 'assistant_inbox', 'assistant_launch', 'assistant_organise', 'assistant_preferences', 'assistant_tree']);
  });

  it('shows no command of the assistant to another tool set', () => {
    for (const set of ['default', 'worker', 'reviewer'] as const) {
      expect(listed(set).filter((name) => name.startsWith('assistant_')), `the assistant's commands in the set ${set}`).toEqual([]);
    }
    expect(listed('default'), 'the command that names no set').toEqual(['test_default']);
  });

  it('keeps the switch, the settings and the confirmations from every agent and says why', async () => {
    const bound = registry.list().filter((command) => command.ui !== false);
    expect(bound.map((command) => command.id).sort(), 'the commands of the user').toEqual([
      'assistant_ask',
      'assistant_audit_list',
      'assistant_audit_undo',
      'assistant_disable',
      'assistant_enable',
      'assistant_preferences_confirm',
      'assistant_preferences_make',
      'assistant_restart_fresh',
      'assistant_settings_get',
      'assistant_settings_set',
      'assistant_state',
    ]);
    for (const { id, mcp, mcpExempt } of bound) {
      expect(mcp, `${id} is no tool`).toBe(false);
      expect(mcpExempt, `${id} states its exemption`).toMatch(/\S/);
      const call = await registry.invoke(id, {}, { kind: 'mcp', sessionId: 's1', folderId: 'f1', toolSet: 'assistant' });
      expect(call, `${id} called by an agent`).toMatchObject({ error: { code: 'not_found' } });
    }
  });

  it('removes every command again', () => {
    unregister();
    expect(registry.list().map((command) => command.id), 'the commands that are left').toEqual(['test_default']);
  });
});

import { vi } from 'vitest';
import { CommandError, type Caller } from '../commands/types';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { openStore } from '../store';
import { AssistantRegistry } from './registry';
import { assistantCalls, ASSISTANT_CALL_FAILED, createAssistantHandlers } from './commands';
import type { AssistantLifecycle } from './lifecycle';
import type { TrustedPreferences } from './preferences';
import type { ProjectionFacts } from './projection';

function readsRig() {
  const tree = new InMemoryTreeService(); const db = openStore(':memory:');
  const own = new AssistantRegistry({ db, tree }); own.begin('current', 'assistant-folder');
  const commands = new CommandRegistry();
  const facts = vi.fn(async (_ids: readonly string[]) => ({} as ProjectionFacts));
  const context = vi.fn(async (): Promise<{ current?: string; secondary?: string }> => ({}));
  const projection = { nodeView: vi.fn((node: { id: string }) => ({ id: node.id }) as import('./types').AssistantNode), inboxSummary: vi.fn(() => ({ open: [], appItems: [], otherItems: [] })) };
  const lifecycle = { preferencesNoteId: vi.fn(() => 'preferences'), makePreferences: vi.fn(async () => 'recovered'), view: vi.fn(() => ({ state: {} })), enable: vi.fn(async () => 'enabled'), disable: vi.fn(async () => 'disabled'), restart: vi.fn(async () => ({ leafId: 'new' })), settings: vi.fn(() => ({ model: 'sonnet' })), setSettings: vi.fn((value) => value) };
  const preferences = { answer: vi.fn(() => ({ text: 'trusted' })), confirm: vi.fn(() => true) };
  const events = { read: vi.fn(() => ({ facts: [], truncated: false })), digest: vi.fn(() => ({ folders: [], truncated: false, sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } })), today: vi.fn(() => ({ costUsd: 0, incomplete: false, wakes: 0 })), wakeTurn: vi.fn(() => false) };
  const actions = { launch: vi.fn(async () => ({ status: 'failed' as const, code: 'not_approved' as const, message: 'Not approved' })), organise: vi.fn(() => ({ status: 'done' as const, results: [] })), ask: vi.fn(async () => ({ sent: true as const })), focus: vi.fn(), audit: { list: vi.fn(() => []), undo: vi.fn(() => ({ status: 'undone' as const })) } };
  registerAssistantCommands(commands, createAssistantHandlers({ events, ...actions, tree, registry: own, lifecycle: lifecycle as unknown as AssistantLifecycle, preferences: preferences as unknown as TrustedPreferences, reads: { facts, context, inboxItems: () => [] }, projection }));
  const log = vi.fn(); commands.setAssistantCalls(assistantCalls({ registry: own, tree, audit: new SqliteAuditStore(db), log }));
  const caller: Caller = { kind: 'mcp', sessionId: 'current', folderId: 'assistant-folder', toolSet: 'assistant' };
  return { events, actions, tree, own, commands, facts, context, projection, lifecycle, preferences, log, caller, close: () => db.close() };
}

describe('assistant read handlers', () => {
  it('walks parents before children, respects depth, and caps with a lookahead', async () => {
    const r = readsRig();
    try {
      const a = r.tree.createFolder({ title: 'A', titleSource: 'app' });
      const b = r.tree.createFolder({ title: 'B', parentId: a.id, titleSource: 'app' });
      const c = r.tree.createFolder({ title: 'C', titleSource: 'app' });
      expect(await r.commands.invoke('assistant_tree', {}, r.caller), 'depth first order').toEqual({ ok: true, value: { nodes: [a, b, c].map(({ id }) => ({ id })), truncated: false } });
      r.tree.createFolder({ title: 'Grandchild', parentId: b.id, titleSource: 'app' });
      expect(await r.commands.invoke('assistant_tree', { folderId: a.id, depth: 1 }, r.caller), 'one child level').toMatchObject({ value: { nodes: [{ id: b.id }] } });
      for (let i = 0; i < 500; i++) r.tree.createFolder({ title: 'extra', titleSource: 'app' });
      const answer = await r.commands.invoke('assistant_tree', {}, r.caller);
      expect(answer, 'one extra node sets truncated').toMatchObject({ value: { truncated: true } });
      expect(r.facts.mock.calls.at(-1)?.[0], 'only capped nodes need facts').toHaveLength(500);
    } finally { r.close(); }
  });
  it('rereads nodes after gathering facts and leaves absent context out', async () => {
    const r = readsRig();
    try {
      const a = r.tree.createFolder({ title: 'A', titleSource: 'app' });
      r.context.mockResolvedValue({ current: a.id, secondary: 'missing' });
      r.facts.mockImplementation(async () => { r.tree.remove(a.id); return {} as ProjectionFacts; });
      expect(await r.commands.invoke('assistant_context', {}, r.caller), 'gone nodes omitted').toEqual({ ok: true, value: {} });
      expect(r.projection.nodeView, 'removed node never projected').not.toHaveBeenCalled();
    } finally { r.close(); }
  });
  it('refuses unknown folders, leaves and every noncurrent caller', async () => {
    const r = readsRig();
    try {
      const leaf = r.tree.createLeaf({ parentId: null, title: 'private', titleSource: 'agent', surfaceId: 's', surfaceType: 'claude-session' });
      expect(await r.commands.invoke('assistant_tree', { folderId: 'missing' }, r.caller), 'missing folder').toMatchObject({ error: { code: 'not_found' } });
      expect(await r.commands.invoke('assistant_tree', { folderId: leaf.id }, r.caller), 'leaf is not folder').toMatchObject({ error: { code: 'invalid_input' } });
      for (const caller of [{ kind: 'ui' } as const, { ...r.caller, sessionId: 'former' }, { ...r.caller, toolSet: 'default' as const }]) {
        for (const id of ['assistant_tree', 'assistant_context', 'assistant_preferences', 'assistant_inbox']) expect(await r.commands.invoke(id, {}, caller), `${id} refuses caller`).toMatchObject({ error: { code: 'refused' } });
      }
    } finally { r.close(); }
  });
  it('logs private errors and returns only fixed text while preserving command errors', async () => {
    const r = readsRig();
    try {
      const marker = 'PrivateReadErrorMarker'; const failure = new Error(marker);
      r.facts.mockRejectedValue(failure);
      expect(await r.commands.invoke('assistant_tree', {}, r.caller), 'private error is hidden').toEqual({ ok: false, error: { code: 'failed', message: ASSISTANT_CALL_FAILED } });
      expect(r.log, 'full error stays in log').toHaveBeenCalledWith('assistant_tree', failure);
      r.facts.mockRejectedValue(new CommandError('not_built', 'Fixed command text'));
      expect(await r.commands.invoke('assistant_tree', {}, r.caller), 'command error preserved').toMatchObject({ error: { code: 'not_built', message: 'Fixed command text' } });
    } finally { r.close(); }
  });
  it('passes user commands through and confirms nothing without a note', async () => {
    const r = readsRig(); const ui = { kind: 'ui' } as const;
    try {
      expect(await r.commands.invoke('assistant_enable', {}, ui), 'enable answer').toEqual({ ok: true, value: 'enabled' });
      expect(await r.commands.invoke('assistant_disable', { remove: true }, ui), 'disable answer').toEqual({ ok: true, value: 'disabled' });
      expect(r.lifecycle.disable, 'remove option').toHaveBeenCalledWith(true);
      expect(await r.commands.invoke('assistant_restart_fresh', {}, ui), 'restart answer').toMatchObject({ value: { leafId: 'new' } });
      expect(await r.commands.invoke('assistant_preferences_make', {}, ui), 'recovery answer').toMatchObject({ value: 'recovered' });
      expect(r.lifecycle.makePreferences, 'recovery command invokes lifecycle').toHaveBeenCalledOnce();
      expect(await r.commands.invoke('assistant_preferences_confirm', { revision: 1 }, ui), 'missing note').toMatchObject({ value: { confirmed: false } });
      expect(await r.commands.invoke('assistant_settings_get', {}, ui), 'settings answer').toMatchObject({ value: { model: 'sonnet' } });
      const settings = { model: 'opus', dailyUsd: 3, readers: { model: 'haiku', dailyUsd: 1 }, wake: { facts: [], minutes: 15, perDay: 24 } };
      expect(await r.commands.invoke('assistant_settings_set', settings, ui), 'settings setter returns saved value').toEqual({ ok: true, value: settings });
      r.lifecycle.view.mockReturnValue({ state: { preferencesNoteId: 'preferences' } });
      expect(await r.commands.invoke('assistant_preferences_confirm', { revision: 1 }, ui), 'current note confirmed').toMatchObject({ value: { confirmed: true } });
      expect(r.preferences.confirm, 'confirmation names state note and revision').toHaveBeenCalledWith('preferences', 1);
      expect(await r.commands.invoke('assistant_preferences', {}, r.caller), 'trusted preferences returned').toMatchObject({ value: { text: 'trusted' } });
      expect(await r.commands.invoke('assistant_state', {}, ui), 'state view passed through').toMatchObject({ value: { state: { preferencesNoteId: 'preferences' } } });
      expect(await r.commands.invoke('assistant_inbox', {}, r.caller), 'projected inbox returned').toMatchObject({ value: { open: [], appItems: [], otherItems: [] } });
    } finally { r.close(); }
  });
  it('projects current nodes synchronously after facts, including changes made during the await', async () => {
    const r = readsRig();
    try {
      const a = r.tree.createFolder({ title: 'A', titleSource: 'app' });
      const b = r.tree.createFolder({ title: 'B', titleSource: 'app' });
      r.context.mockResolvedValue({ current: a.id, secondary: b.id });
      expect(await r.commands.invoke('assistant_context', {}, r.caller), 'both focused nodes projected').toMatchObject({ value: { current: { id: a.id }, secondary: { id: b.id } } });
      r.facts.mockImplementation(async () => { r.tree.remove(b.id); return {} as ProjectionFacts; });
      expect(await r.commands.invoke('assistant_tree', {}, r.caller), 'removed node omitted after await').toMatchObject({ value: { nodes: [{ id: a.id }], truncated: false } });
    } finally { r.close(); }
  });

});


it('exports every tool as an object schema with launch under one property', () => {
  for (const command of registry.list({ mcp: true })) expect(inputJsonSchema(command).type, `${command.id} is an object`).toBe('object');
  expect(Object.keys(inputJsonSchema(registry.list().find(c => c.id === 'assistant_launch')!).properties ?? {}), 'launch is the outer field').toEqual(['launch']);
});



it('passes action inputs, raw launch input, audit cursors and caller through', async () => {
  const r = readsRig(); const ui = { kind: 'ui' } as const;
  try {
    const launch = { kind: 'task', source: 'Write tests', parentFolderId: 'target' };
    const signal = new AbortController().signal;
    await r.commands.invoke('assistant_launch', { launch }, r.caller, signal);
    expect(r.actions.launch, 'raw input passed alongside parsed launch').toHaveBeenCalledWith(expect.objectContaining(launch), r.caller, { launch }, signal);
    const ops = [{ op: 'rename', nodeId: 'n', title: 'Title' }];
    await r.commands.invoke('assistant_organise', { ops }, r.caller);
    expect(r.actions.organise, 'organise gets caller without a title source override').toHaveBeenCalledWith(ops, r.caller);
    expect(await r.commands.invoke('assistant_focus', { nodeId: 'missing' }, r.caller), 'missing focus target').toMatchObject({ error: { code: 'not_found' } });
    const node = r.tree.createFolder({ title: 'Folder', titleSource: 'user' });
    expect(await r.commands.invoke('assistant_focus', { nodeId: node.id }, r.caller), 'focus result').toMatchObject({ value: { focused: true } });
    expect(r.actions.focus, 'focus target').toHaveBeenCalledWith(node.id);
    for (const input of [{ limit: 10 }, { limit: 3, before: 'audit-row' }]) { await r.commands.invoke('assistant_audit_list', input, ui); expect(r.actions.audit.list, 'pagination passed').toHaveBeenLastCalledWith(input); }
    await r.commands.invoke('assistant_audit_undo', { auditId: 'audit-row' }, ui); expect(r.actions.audit.undo, 'undo id').toHaveBeenCalledWith('audit-row');
    await r.commands.invoke('assistant_ask', { text: 'Hello' }, ui); expect(r.actions.ask, 'ask text').toHaveBeenCalledWith('Hello', ui);
    for (const caller of [ui, { ...r.caller, sessionId: 'former' }, { ...r.caller, toolSet: 'default' as const }]) {
      for (const [id, input] of [['assistant_focus', { nodeId: node.id }], ['assistant_organise', { ops }]] as const) expect(await r.commands.invoke(id, input, caller), `${id} refuses noncurrent caller`).toMatchObject({ error: { code: 'refused' } });
    }
  } finally { r.close(); }
});

it('logs failed command errors referenced by Activity', async () => {
  const r = readsRig();
  try {
    const failure = new CommandError('failed', 'Reminder limit');
    r.commands.register({ id: 'reminder_create', title: 'Reminder', description: 'Reminder', input: z.unknown(), ui: false, mcp: true, toolSets: ['assistant'], run: () => { throw failure; } });
    await r.commands.invoke('reminder_create', {}, r.caller);
    expect(r.log, 'failed command error reaches app log').toHaveBeenCalledWith('reminder_create', failure);
  } finally { r.close(); }
});

it('refuses focus in a wake turn and exposes events only to the assistant', async () => {
  const r = readsRig();
  try {
    const node = r.tree.createFolder({ title: 'Folder', titleSource: 'app' }); r.events.wakeTurn.mockReturnValue(true);
    expect(await r.commands.invoke('assistant_focus', { nodeId: node.id }, r.caller), 'wake turn cannot focus').toMatchObject({ ok: false, error: { code: 'refused' } });
    expect(r.actions.focus, 'no focus side effect').not.toHaveBeenCalled();
    for (const command of ['assistant_events', 'assistant_digest']) {
      expect(await r.commands.invoke(command, {}, r.caller), 'assistant read succeeds').toMatchObject({ ok: true });
      expect(await r.commands.invoke(command, {}, { ...r.caller, sessionId: 'other' }), 'other session refused').toMatchObject({ ok: false });
    }
    expect(await r.commands.invoke('assistant_state', {}, { kind: 'ui' }), 'state includes daily figures').toMatchObject({ value: { today: { costUsd: 0, incomplete: false, wakes: 0 } } });
  } finally { r.close(); }
});
