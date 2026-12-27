import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore, migrate, type Database } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { TaskStartStore } from '../tasks/TaskStartStore';
import { SqliteTabStore } from '../browser/SqliteBrowserStore';
import { AssistantRegistry } from '../assistant/registry';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller } from '../commands/types';
import type { ProposalService } from '../proposals/types';
import { JanitorStore } from './JanitorStore';
import type { Sweeper } from './Sweeper';
import { JANITOR_MODULE, janitorMigrations } from './janitorMigrations';
import { createJanitorHandlers, registerJanitorCommands } from './commands';
const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function rig() {
  const db = openStore(':memory:'); dbs.push(db); const tree = new SqliteTreeService(db); new TaskStartStore(db);
  const tabs = new SqliteTabStore(db); migrate(db, JANITOR_MODULE, janitorMigrations);
  const registry = new AssistantRegistry({ db, tree });
  const assistant = tree.createFolder({ title: 'Assistant', titleSource: 'app' }); registry.begin('assistant', assistant.id);
  const setup = tree.createFolder({ title: 'Setup', titleSource: 'app' });
  const store = new JanitorStore({ db, tree, tabs, sessions: { get: () => undefined }, now: () => new Date() });
  const rulesChanged = vi.fn(); const preview = vi.fn(async () => ({ matches: [], kept: [] }));
  const sweeper = { rulesChanged, preview, sweep: vi.fn(async () => []) } as unknown as Sweeper;
  const create = vi.fn(async () => ({ proposalId: 'p' }));
  const commands = new CommandRegistry(); registerJanitorCommands(commands, createJanitorHandlers({ store, tree, registry, setup: { folder: () => setup.id }, sweeper, proposals: { create } as unknown as ProposalService }));
  return { commands, store, tree, assistant, setup, create, rulesChanged };
}
const scope = { subject: 'ended-session', folderId: null, afterDays: 1 };
const ui: Caller = { kind: 'ui' };
const agent: Caller = { kind: 'mcp', sessionId: 'ordinary', folderId: 'folder' };
const assistant: Caller = { kind: 'mcp', sessionId: 'assistant', folderId: 'folder', toolSet: 'assistant' };
describe('janitor commands', () => {
  it('limits proposals and reads to the assistant and mutations to the user', async () => {
    const r = rig();
    expect(await r.commands.invoke('janitor_rules', {}, ui), 'user can list rules').toMatchObject({ ok: true });
    expect(await r.commands.invoke('janitor_rules', {}, agent), 'ordinary agent cannot list rules').toMatchObject({ ok: false });
    expect(await r.commands.invoke('janitor_rule_propose', scope, ui), 'UI cannot act as the assistant').toMatchObject({ ok: false });
    expect(await r.commands.invoke('janitor_rule_propose', scope, assistant), 'assistant can propose').toMatchObject({ ok: true });
    expect(r.store.rules(), 'proposal alone installs no rule').toEqual([]);
    expect(await r.commands.invoke('janitor_rule_define', scope, assistant), 'assistant cannot define directly').toMatchObject({ ok: false });
    expect(await r.commands.invoke('janitor_rule_define', scope, ui), 'user defines a rule').toMatchObject({ ok: true });
    expect(r.rulesChanged, 'definition updates scheduling').toHaveBeenCalledOnce();
  });
  it('refuses protected folders, leaves and missing nodes', async () => {
    const r = rig(); const child = r.tree.createFolder({ title: 'Child', titleSource: 'app', parentId: r.setup.id });
    const leaf = r.tree.createLeaf({ title: 'Leaf', titleSource: 'app', parentId: null, surfaceType: 'claude-session', surfaceId: 's' });
    for (const folderId of [r.assistant.id, r.setup.id, child.id, leaf.id, 'missing']) {
      for (const command of ['janitor_rule_define', 'janitor_preview', 'janitor_rule_propose']) {
        expect(await r.commands.invoke(command, { ...scope, folderId }, command === 'janitor_rule_propose' ? assistant : ui), 'invalid or protected scope is refused').toMatchObject({ ok: false });
      }
    }
  });
  it('accepts explicit user always on definitions and updates, validates bounds and strict fields', async () => {
    const r = rig(); const rule = r.store.add(scope as Parameters<JanitorStore['add']>[0], 'user');
    for (const [command, input] of [['janitor_rule_define', { ...scope, approval: 'always' }], ['janitor_rule_update', { ruleId: rule.id, approval: 'always' }]] as const) {
      expect(await r.commands.invoke(command, input, ui), 'explicit UI grant accepted').toMatchObject({ ok: true });
    }
    for (const afterDays of [0, 366, 1.5]) expect(await r.commands.invoke('janitor_preview', { ...scope, afterDays }, ui), 'days must fit the rule bounds').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await r.commands.invoke('janitor_rule_define', { ...scope, extra: true }, ui), 'unknown fields fail').toMatchObject({ ok: false });
    for (const nodeIds of [[], Array.from({ length: 201 }, () => 'n')]) expect(await r.commands.invoke('janitor_unkeep', { nodeIds }, ui), 'unkeep is bounded').toMatchObject({ ok: false });
  });
});
it('cannot grant mode through an assistant proposal or a quick-bar entry', async () => {
 const r = rig();
 expect(await r.commands.invoke('janitor_rule_propose', { ...scope, approval: 'always' }, assistant), 'strict assistant input rejects forged mode').toMatchObject({ ok: false });
 const { QUICKBAR_ALLOW_LIST } = await import('../quickbar/allowList');
 for (const id of ['janitor_rule_define', 'janitor_rule_update', 'proposal_decide']) expect(QUICKBAR_ALLOW_LIST.some(entry => entry.id === id), 'quick bar offers no grant command').toBe(false);
 for (const caller of [agent, assistant]) {
  expect(await r.commands.invoke('janitor_rule_define', { ...scope, approval: 'always' }, caller), 'MCP cannot define standing rules').toMatchObject({ ok: false });
  expect(await r.commands.invoke('janitor_rule_update', { ruleId: 'r', approval: 'always' }, caller), 'MCP cannot update standing rules').toMatchObject({ ok: false });
 }
});
