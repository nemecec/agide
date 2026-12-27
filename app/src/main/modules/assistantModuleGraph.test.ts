// Runs in the Linux container: the module graph starts processes.
import { DEFAULT_ASSISTANT_SETTINGS } from '../../core/assistant/types';
import { randomUUID } from 'node:crypto';
import * as assistantModule from './assistant';
import * as proposalsModule from './proposals';
import * as janitorModule from './janitor';
import { PROPOSAL_COMMANDS, type ProposalRecord } from '../../core/proposals';
import { JANITOR_COMMANDS } from '../../core/janitor/commands';
import { READER_COMMANDS } from '../../core/readers';
import { HttpAppMcpServer } from '../../core/mcp';
import { AssistantLifecycle } from '../../core/assistant/lifecycle';
import { PREFERENCES_STARTER } from '../../core/assistant/preferences';
import { LocalProvider } from '../../core/isolation/LocalProvider';
import { AssistantLaunchContributor, ASSISTANT_DENY_RULES } from '../../core/assistant/launchContribution';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ensureProfilesRoot, profilePaths } from '../../core/profile';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { ManualTimers } from '../../core/setup/setupRig';
import type { AssistantStateView, OrganiseResult } from '../../core/assistant';
import { SwarmStore } from '../../core/swarm/manager/SwarmStore';
import { GitWorkingDirectoryManager } from '../../core/tasks/GitWorkingDirectoryManager';
import { leaksOf, TAINT } from '../../core/assistant/testing/taint';
import { startAppModules, knowSession, type AppModules } from '../appForTests';

// Runs in the Linux container: the module graph starts the stand-in CLI in a PTY.
let dir: string;
let home: string;
let root: string;
let record: string;
let app: AppModules | undefined;
const saved = { ...process.env };
const login = vi.fn(async (): Promise<{ ok?: boolean }> => ({ ok: true }));
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'assistant-graph-')));
  home = join(dir, 'home'); root = join(dir, 'profiles'); record = join(dir, 'launches.jsonl');
  mkdirSync(home); mkdirSync(join(dir, 'transcripts'));
  const cli = join(dir, 'claude');
  writeFileSync(cli, `#!/bin/sh\nexport FAKE_CLAUDE_RECORD='${record}'\nexport FAKE_CLAUDE_ROOT='${join(dir, 'transcripts')}'\nexec '${process.execPath}' '${resolve('src/core/session/fixtures/fake-claude.mjs')}' "$@"\n`);
  chmodSync(cli, 0o755);
  process.env['HOME'] = home;
  process.env['AGIDE_ASSISTANT'] = 'on';
  process.env['AGIDE_CLAUDE_BIN'] = cli;
  process.env['CLAUDE_CONFIG_DIR'] = join(dir, 'claude-config');
  process.env['AGIDE_SESSION_CWD'] = join(dir, 'ordinary');
  process.env['AGIDE_TASK_BASE'] = join(dir, 'tasks');
  ensureProfilesRoot({ root, env: {} });
  login.mockClear();
  login.mockResolvedValue({ ok: true });
});
afterEach(async () => {
  try { await app?.close(); app = undefined; }
  finally { vi.restoreAllMocks(); process.env = { ...saved }; removeTrees(dir); }
});
async function boot() {
  app = await startAppModules({ dbPath: join(dir, 'profile.db'), dataDir: profilePaths(root, 'default').data, profile: { root, id: 'default' },
    setup: { home, accountHome: join(dir, 'account'), env: { HOME: home }, runners: { claude: login, gh: async () => ({ ok: true }) }, timers: new ManualTimers() } });
  await app.services.assistant.started;
  return app;
}
async function call<T>(id: string, input: unknown = {}): Promise<T> {
  const answer = await app!.commands.invoke(id, input, { kind: 'ui' });
  if (!answer.ok) throw new Error(`${id}: ${answer.error.code}: ${answer.error.message}`);
  return answer.value as T;
}
const enable = () => call<AssistantStateView>('assistant_enable');
const launches = (): { args: string[]; cwd: string; settings: { hooks?: { UserPromptSubmit?: unknown[] }; crossSessionInbound?: string; permissions?: { allow?: string[]; deny?: string[] } }; mcpConfigFile: { content: string } }[] => existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
async function ready() {
  const state = await enable();
  expect(state.status, 'assistant launches').toBe('ready');
  await expect.poll(() => launches().length, { message: 'stand-in records launch' }).toBeGreaterThan(0);
  return state;
}

describe('assistant module graph', () => {
  it('starts off without an assistant directory, state file or assistant login check', async () => {
    await boot();
    const calls = login.mock.calls.length;
    await app!.services.assistant.started;
    expect(login.mock.calls.length, 'off assistant does not check login').toBe(calls);
    expect(readdirSync(home), 'off startup writes nothing below home').toEqual([]);
    expect(existsSync(profilePaths(root, 'default').assistant), 'no assistant state file').toBe(false);
    expect(launches(), 'no assistant process').toEqual([]);
    expect(app!.services.coord.messages.list({ limit: 100 }), 'assistant off adds no message').toEqual([]);
    expect(await call('assistant_audit_list', { limit: 100 }), 'assistant off adds no audit row').toEqual([]);
    expect(app!.services.inbox.list({}).filter(item => item.origin?.startsWith('assistant:')), 'assistant off adds no assistant inbox notice').toEqual([]);
  });
  it('merges restricted arguments, only the app server, no browser hook and pairs its leaf', async () => {
    await boot(); const view = await ready(); const launch = launches()[0]!;
    checkLaunch(launch.args, launch.settings);
    expect(launch.args, 'restricted CLI').toContain('--restricted');
    expect(launch.args[launch.args.indexOf('--tools') + 1], 'no built-in tools').toBe('');
    expect(launch.args, 'fresh transcript').not.toContain('--resume');
    expect(launch.cwd, 'assistant ignores default session cwd').toBe(join(home, '.agide-assistant', 'default'));
    // The app removes the settings file when the session has started, so the stand-in hands on what it read.
    const { settings } = launch;
    expect(JSON.stringify(settings.hooks?.UserPromptSubmit ?? []), 'no browser digest').not.toMatch(/digest\.json/);
    expect(settings.crossSessionInbound, 'cross session input refused').toBe('refuse');
    expect(Object.keys(JSON.parse(launch.mcpConfigFile.content).mcpServers), 'app server alone').toEqual(['app']);
    expect(app!.services.tree.get(view.state.leafId!), 'leaf paired to registered session').toMatchObject({ surfaceId: view.state.sessionId, parentId: view.state.folderId });
    const count = launches().length;
    const refused = await app!.commands.invoke('session_create', { folderId: view.state.folderId }, { kind: 'ui' });
    expect(refused.ok, 'another session cannot enter folder').toBe(false);
    expect(launches().length, 'refusal starts no process').toBe(count);
  });
  it('restarts enabled profiles fresh and keeps disabled profiles off', async () => {
    await boot(); const first = await ready(); await app!.close(); app = undefined;
    await boot(); const next = await call<AssistantStateView>('assistant_state');
    expect(next.status, 'enabled app startup completes').toBe('ready');
    expect(next.state.sessionId, 'app startup uses fresh id').not.toBe(first.state.sessionId);
    expect(next.state.folderId, 'folder retained').toBe(first.state.folderId);
    await call('assistant_disable'); await app!.close(); app = undefined;
    await boot(); expect((await call<AssistantStateView>('assistant_state')).status, 'disabled app stays off').toBe('off');
  });
  it('refuses launch when the app grant throws or transport uses inbox files', async () => {
    await boot(); const grant = vi.spyOn(app!.services.mcp, 'grant').mockImplementation(() => { throw new Error(TAINT); });
    expect(await enable(), 'missing grant blocks').toMatchObject({ status: 'blocked', blocked: { reason: 'no_grant' } });
    expect(app!.services.assistant.registry.current, 'failed grant clears current').toBeUndefined();
    expect(launches(), 'no process without grant').toEqual([]);
    grant.mockRestore();
    app!.services.profile.store.updateSettings('default', { hooks: { transport: 'inbox-dir' } });
    expect(await enable(), 'inbox transport blocks').toMatchObject({ status: 'blocked', blocked: { reason: 'hook_transport' } });
    expect(launches(), 'no process with inbox transport').toEqual([]);
  });
  it('lists only assistant tools and refuses reads after its process exits', async () => {
    await boot(); const view = await ready();
    const grant = app!.services.mcp.grant(view.state.sessionId!, view.state.folderId!);
    let client = new Client({ name: 'assistant-test', version: '0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
      const tools = (await client.listTools()).tools.map(tool => tool.name).sort();
      expect(tools, 'the tools of the assistant').toEqual(ASSISTANT_TOOLS);
      for (const id of ['assistant_preferences_make', 'note_read', 'note_create', 'note_list', 'note_search', 'note_backlinks', 'message_read', 'message_peers', 'resource_list', 'resource_acquire', 'session_label_add', 'session_send_text', 'swarm_send']) expect(tools, `${id} absent`).not.toContain(id);
      for (const name of ['assistant_context', 'assistant_tree', 'assistant_inbox']) {
        const answer = await client.callTool({ name, arguments: {} });
        expect(answer.isError, `${name} reads while current`).not.toBe(true);
        expect(answer.content, `${name} returns content`).not.toEqual([]);
      }
      await app!.services.sessions.stop(view.state.sessionId!);
      expect(app!.services.assistant.registry.current, 'exit clears current').toBeUndefined();
      await client.close();
      const renewed = app!.services.mcp.grant(view.state.sessionId!, view.state.folderId!);
      client = new Client({ name: 'assistant-test', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(renewed.url), { requestInit: { headers: { Authorization: `Bearer ${renewed.token}` } } }));
      expect((await client.listTools()).tools.map(tool => tool.name).sort(), 'durable grant keeps tool set').toEqual(ASSISTANT_TOOLS);
      const answer = await client.callTool({ name: 'assistant_tree', arguments: {} });
      expect(answer.isError, 'former session cannot read').toBe(true);
    } finally { await client.close(); }
  });
  it('refuses session and browser reads aimed at the assistant from another session', async () => {
    await boot(); const view = await ready();
    const folder = app!.services.tree.createFolder({ title: TAINT, titleSource: 'agent' });
    const caller = { kind: 'mcp', sessionId: 'other', folderId: folder.id } as const;
    for (const [command, input] of [['session_read_output', { sessionId: view.state.sessionId }], ['session_get', { sessionId: view.state.sessionId }], ['session_send_text', { sessionId: view.state.sessionId, text: TAINT }], ['note_create', { folderId: view.state.folderId, body: TAINT }], ['note_list', { folderId: view.state.folderId }], ['note_search', { folderId: view.state.folderId, query: TAINT }], ['ui_open_to_side', { nodeId: view.state.leafId }], ['inbox_ask', { question: TAINT, wait: false, link: { nodeId: view.state.leafId } }]] as const) {
      const answer = await app!.commands.invoke(command, input, caller);
      expect(app!.commands.get(command), `${command} is registered`).toBeDefined();
      expect(answer, `${command} refuses scope`).toMatchObject({ ok: false, error: { code: app!.commands.get(command)!.mcp ? 'out_of_scope' : 'not_found' } });
      expect(leaksOf(answer), `${command} exposes no tainted text`).toEqual([]);
    }
    const listed = await app!.commands.invoke('ui_list_tree', {}, caller);
    expect(listed.ok, 'tree listing succeeds within caller scope').toBe(true);
    expect(JSON.stringify(listed), 'tree listing excludes assistant folder').not.toContain(view.state.folderId);
    for (const command of ['browser_new_tab', 'mount_create']) {
      const input = command === 'browser_new_tab' ? { folderId: view.state.folderId, url: 'about:blank' } : { parentId: view.state.folderId };
      expect(await app!.commands.invoke(command, input, caller), `${command} is unavailable to agents`).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
  });
  it('allows a second fresh start under the local Bash sandbox and removes after stopping', async () => {
    await boot();
    const settings = app!.services.permissions.settings();
    app!.services.profile.store.updateSettings('default', { permissions: { ...settings, network: { ...settings.network, bashSandbox: true } } });
    const first = await ready();
    const next = await call<{ leafId: string }>('assistant_restart_fresh');
    expect(next.leafId, 'second sealed start creates a leaf').not.toBe(first.state.leafId);
    expect(app!.services.tree.get(first.state.leafId!), 'old leaf retired').toBeUndefined();
    const foreign = app!.services.tree.createFolder({ title: 'Other', titleSource: 'user' });
    expect(await app!.commands.invoke('ui_move_node', { nodeId: next.leafId, parentId: foreign.id }, { kind: 'ui' }), 'drag out refused').toMatchObject({ ok: false, error: { code: 'refused' } });
    await call('assistant_disable', { remove: true });
    expect(app!.services.tree.get(first.state.folderId!), 'folder removed').toBeUndefined();
    expect(app!.services.assistant.registry.current, 'current cleared before removal').toBeUndefined();
  });

  it('follows user preference saves while off and queues only fixed context notices while running', async () => {
    await boot(); const view = await ready();
    const enqueue = vi.spyOn(app!.services.delivery, 'enqueue');
    const scans = vi.spyOn(app!.services.assistant.registry, 'sessions');
    let note = app!.services.notes.get(view.state.preferencesNoteId!)!;
    await app!.services.notes.save(note.id, 'A preference the user wrote', note.revision);
    expect(scans, 'note listener avoids whole view').not.toHaveBeenCalled();
    expect(enqueue, 'trusted save queues fixed context notice').toHaveBeenCalledWith(expect.objectContaining({ source: 'assistant', contextOnly: true, sessionId: view.state.sessionId, noticeLine: 'Your preferences changed. Read them with assistant_preferences.', contextLine: 'Your preferences changed. Read them with assistant_preferences.' }));
    await call('assistant_disable'); enqueue.mockClear();
    note = app!.services.notes.get(note.id)!;
    await app!.services.notes.save(note.id, 'Another preference the user wrote', note.revision);
    expect((await call<AssistantStateView>('assistant_state')).preferences?.text, 'off saves update trusted preferences').toBe('Another preference the user wrote');
    expect(enqueue, 'off saves enqueue no notice').not.toHaveBeenCalled();
  });

});

it('reports a rejected stop and retries it before granting a replacement', async () => {
  await boot(); const first = await ready();
  const stop = vi.spyOn(app!.services.sessions, 'stop').mockRejectedValueOnce(new Error('stop failure'));
  const answer = await app!.commands.invoke('assistant_restart_fresh', {}, { kind: 'ui' });
  expect(answer.ok, 'failed stop refuses restart').toBe(false);
  expect(await call<AssistantStateView>('assistant_state'), 'blocked event state').toMatchObject({ status: 'blocked', blocked: { reason: 'stop_failed' } });
  expect(app!.services.assistant.registry.current, 'failed stop revokes current authority').toBeUndefined();
  await enable();
  expect(stop, 'retry addresses the old session').toHaveBeenLastCalledWith(first.state.sessionId);
  expect(app!.services.sessions.get(first.state.sessionId!)?.status, 'old process cannot run beside replacement').not.toBe('idle');
});

function checkLaunch(args: readonly string[], settings: { permissions?: { allow?: readonly string[]; deny?: readonly string[] }; crossSessionInbound?: unknown; disableAllHooks?: unknown; hooks?: { PreToolUse?: readonly unknown[]; UserPromptSubmit?: readonly unknown[] } }) {
  for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--append-system-prompt-file', '--session-id', '--settings', '--mcp-config']) expect(args, `${flag} present`).toContain(flag);
  for (const [flag, value] of [['--tools', ''], ['--permission-mode', 'manual'], ['--model', 'sonnet'], ['--setting-sources', 'user']]) expect(args[args.indexOf(flag!) + 1], `${flag} value`).toBe(value);
  for (const flag of ['--resume', '--continue']) expect(args, `${flag} absent`).not.toContain(flag);
  expect(settings.permissions?.allow, 'all assistant read tools allowed').toEqual(expect.arrayContaining(['mcp__app__assistant_context', 'mcp__app__assistant_tree', 'mcp__app__assistant_inbox', 'mcp__app__assistant_preferences']));
  expect(settings.permissions?.deny, 'every external tool denied').toEqual(expect.arrayContaining([...ASSISTANT_DENY_RULES]));
  expect(settings.crossSessionInbound, 'inbound channels refused').toBe('refuse');
  expect(settings.disableAllHooks, 'app hooks enabled').not.toBe(true);
  expect(settings.hooks?.PreToolUse?.length, 'app pre-tool hook retained').toBeGreaterThan(0);
  expect(JSON.stringify(settings.hooks?.UserPromptSubmit ?? []), 'no browser digest hook').not.toContain('digest.json');
}
it('keeps the restricted contributor while provider preparation is held during quit', async () => {
  await boot();
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void; const preparing = new Promise<void>(resolve => { reached = resolve; });
  const original = LocalProvider.prototype.prepare;
  const commands: { args: string[]; settings: Parameters<typeof checkLaunch>[1] }[] = [];
  vi.spyOn(LocalProvider.prototype, 'prepare').mockImplementation(async function(this: LocalProvider, spec) {
    const environment = await original.call(this, spec);
    const command = environment.ptyCommand.bind(environment);
    vi.spyOn(environment, 'ptyCommand').mockImplementation(async launch => {
      const args = [...launch.args];
      const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
      commands.push({ args, settings });
      return command(launch);
    });
    reached(); await held; return environment;
  });
  const starting = enable(); await preparing;
  const dispose = AssistantLifecycle.prototype.dispose;
  vi.spyOn(AssistantLifecycle.prototype, 'dispose').mockImplementation(function(this: AssistantLifecycle) {
    const result = dispose.call(this); release(); return result;
  });
  const closing = app!.close();
  await starting; await closing; app = undefined;
  expect(commands, 'pending launch passes the contributor before shutdown').toHaveLength(1);
  for (const command of commands) checkLaunch(command.args, command.settings);
});
it('logs an assistant stop failure and continues disposing the other modules', async () => {
  await boot(); await ready();
  vi.spyOn(app!.services.sessions, 'stop').mockRejectedValueOnce(new Error('stop failure'));
  const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await expect(app!.close(), 'quit completes despite assistant stop failure').resolves.toBeUndefined();
  expect(log, 'failed stop logged').toHaveBeenCalled(); app = undefined;
});

it('projects the focused session and open inbox items while the assistant runs', async () => {
  await boot(); const view = await ready();
  await call('ui_focus_node', { nodeId: view.state.leafId });
  const item = app!.services.inbox.post({ folderId: view.state.folderId!, sessionId: view.state.sessionId!, kind: 'input', source: 'agent', origin: 'mcp:inbox_post', textAuthor: 'agent', message: TAINT }).item;
  const caller = { kind: 'mcp', sessionId: view.state.sessionId!, folderId: view.state.folderId!, toolSet: 'assistant' } as const;
  const context = await app!.commands.invoke('assistant_context', {}, caller);
  expect(context, 'context includes real session facts and inbox counts').toMatchObject({ ok: true, value: { current: { id: view.state.leafId, session: { sessionId: view.state.sessionId, openItems: { input: 1 } } } } });
  const inbox = await app!.commands.invoke('assistant_inbox', {}, caller);
  expect(inbox, 'inbox read contains the posted item').toMatchObject({ ok: true, value: { otherItems: expect.arrayContaining([expect.objectContaining({ itemId: item.id })]) } });
  expect(leaksOf(inbox), 'inbox projection withholds agent text').toEqual([]);
});

it('cleans a contributor refusal before any spawn', async () => {
  await boot();
  vi.spyOn(AssistantLaunchContributor.prototype, 'contribute').mockRejectedValueOnce(new Error('contribution refused'));
  const view = await enable();
  expect(view.blocked?.reason, 'launch refusal is reported').toBe('launch_failed');
  expect(launches(), 'contributor failure prevents spawn').toEqual([]);
  expect(app!.services.sessions.list(), 'failed launch leaves no session').toEqual([]);
  expect(app!.services.assistant.registry.current, 'failed launch clears current').toBeUndefined();
  for (const row of app!.services.assistant.registry.sessions()) {
    expect(existsSync(join(app!.dataDir, 'sessions', row.sessionId)), 'failed launch removes session files').toBe(false);
  }
});

const ASSISTANT_TOOLS = [...Object.entries({ ...ASSISTANT_COMMANDS, ...PROPOSAL_COMMANDS, ...READER_COMMANDS, ...JANITOR_COMMANDS }).filter(([, command]) => command.mcp).map(([id]) => id), ...OWN_FOLDER_COMMANDS, 'message_send', 'note_append', 'note_edit'].sort();

import * as inboxModule from './inbox';
import * as sessionModule from './session';
import { SqliteAuditStore } from '../../core/assistant/auditStore';
import { openStore } from '../../core/store';
import { ASSISTANT_COMMANDS, OWN_FOLDER_COMMANDS } from '../../core/assistant/commands';
import { SURFACE_PROFILE_SETUP } from '../../core/surfaces/types';

async function hookAssistant() {
  process.env['AGIDE_CLAUDE_BIN'] = resolve('src/core/inbox/fixtures/fake-claude-hooks.mjs');
  await boot(); const view = await enable();
  expect(view.status, 'hook assistant ready').toBe('ready');
  await expect.poll(() => app!.services.sessions.get(view.state.sessionId!)?.status, { message: 'hook CLI started' }).toBe('idle');
  return view;
}
const sendHook = (sessionId: string, event: string, payload: object) => app!.services.sessions.sendText(sessionId, `/hook ${event} ${JSON.stringify(payload)}`);

it('takes one revision-bound card approval through MCP and refuses a replay', async () => {
  const view = await hookAssistant(); const sessionId = view.state.sessionId!;
  const target = app!.services.tree.createFolder({ title: 'User target', titleSource: 'user' });
  const input = { launch: { kind: 'task', source: 'Write a small test', parentFolderId: target.id } };
  await sendHook(sessionId, 'PermissionRequest', { tool_name: 'mcp__app__assistant_launch', tool_input: input, permission_mode: 'default' });
  await expect.poll(() => app!.services.inbox.list({ kinds: ['approval'], sessionId }).length, { message: 'launch card posted' }).toBe(1);
  const item = app!.services.inbox.list({ kinds: ['approval'], sessionId })[0]!;
  expect(item, 'app owns launch card').toMatchObject({ textAuthor: 'app', message: expect.stringContaining('User target') });
  expect(item.details, 'no details').toBeUndefined();
  expect(await app!.commands.invoke('hook_approval_answer', { itemId: item.id, behavior: 'allow' }, { kind: 'ui' }), 'revision required').toMatchObject({ error: { code: 'invalid_input' } });
  const revision = (item.payload as { appLine: { revision: string } }).appLine.revision;
  await call('hook_approval_answer', { itemId: item.id, behavior: 'allow', revision });
  const grant = app!.services.mcp.grant(sessionId, view.state.folderId!);
  const client = new Client({ name: 'launch-test', version: '0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
    const result = await client.callTool({ name: 'assistant_launch', arguments: input });
    const text = JSON.stringify(result.content);
    expect(text, 'approved task starts').toContain('started');
    expect(app!.services.tree.children(target.id).length, 'task placed in selected folder').toBeGreaterThan(0);
    expect(JSON.stringify((await client.callTool({ name: 'assistant_launch', arguments: input })).content), 'approval consumed once').toContain('not_approved');
  } finally { await client.close(); }
});

it('replaces the app line and an old removal keeps the replacement', async () => {
  let handle!: inboxModule.InboxModuleHandle;
  const original = inboxModule.init;
  vi.spyOn(inboxModule, 'init').mockImplementation(async (...args) => { handle = await original(...args); return handle; });
  const view = await hookAssistant(); const sessionId = view.state.sessionId!;
  const old = handle.setAppLine(() => ({ line: 'First line', facts: [], quotes: [] }));
  const latest = handle.setAppLine(() => ({ line: 'Second line', facts: [], quotes: [] })); old();
  await sendHook(sessionId, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'line-check' } });
  await expect.poll(() => app!.services.inbox.list({ kinds: ['approval'], sessionId })[0]?.message, { message: 'replacement survives old removal' }).toBe('Second line');
  const item = app!.services.inbox.list({ kinds: ['approval'], sessionId })[0]!;
  await call('hook_approval_answer', { itemId: item.id, behavior: 'deny' }); latest();
});

it('types an ask into the terminal and refuses dialogs and running subagents', async () => {
  let handle!: sessionModule.SessionModuleHandle;
  const original = sessionModule.init;
  vi.spyOn(sessionModule, 'init').mockImplementation(async (...args) => { handle = await original(...args); return handle; });
  const view = await hookAssistant(); const sessionId = view.state.sessionId!;
  const focus = vi.fn(); app!.events.on('ui.focus_node', focus);
  const send = vi.spyOn(app!.services.sessions, 'sendText');
  expect(await call('assistant_ask', { text: 'Hello assistant' }), 'ask sent').toEqual({ sent: true });
  expect(focus, 'ask brings assistant leaf forward').toHaveBeenCalledWith({ type: 'ui.focus_node', nodeId: view.state.leafId, userRequested: true, keepKeyboard: true });
  expect(send, 'ask uses guarded terminal delivery').toHaveBeenCalledWith(sessionId, 'Hello assistant', expect.any(Function));
  await sendHook(sessionId, 'SubagentStart', { agent_id: 'child' });
  await expect.poll(() => handle.typingRefusal(sessionId), { message: 'the running subagent refuses typing' }).toContain('a subagent of the session still runs');
  expect(await call('assistant_ask', { text: 'Hello again' }), 'subagent blocks ask').toMatchObject({ sent: false });
  await sendHook(sessionId, 'SubagentStop', { agent_id: 'child' });
  await expect.poll(() => handle.typingRefusal(sessionId), { message: 'typing is allowed after the subagent' }).toBeUndefined();
  await sendHook(sessionId, 'PermissionRequest', { tool_name: 'mcp__app__assistant_launch', tool_input: { launch: { kind: 'task', source: 'Task', parentFolderId: 'missing' } } });
  await expect.poll(() => app!.services.inbox.list({ kinds: ['approval'], sessionId }).length, { message: 'held launch dialog exists' }).toBe(1);
  expect(await call('assistant_ask', { text: 'Answer me' }), 'held launch blocks ask').toMatchObject({ sent: false });
});

it('interrupts pending audit rows and includes their safe form in the next session handover', async () => {
  await boot(); await ready(); await app!.close(); app = undefined;
  const db = openStore(join(dir, 'profile.db')); const audit = new SqliteAuditStore(db);
  const id = audit.begin({ sessionId: 'former', command: 'assistant_focus', summary: { activity: TAINT, handover: 'show an unknown id' } }); db.close();
  await boot(); const rows = await call<{ auditId: string; code?: string }[]>('assistant_audit_list', { limit: 20 });
  expect(rows.find(row => row.auditId === id), 'pending row interrupted').toMatchObject({ code: 'interrupted' });
  await expect.poll(() => launches().length, { message: 'replacement launch recorded' }).toBe(2);
  const args = launches().at(-1)!.args;
  const handover = readFileSync(args[args.indexOf('--append-system-prompt-file') + 1]!, 'utf8');
  expect(handover, 'handover includes last activity').toContain('show an unknown id, failed (interrupted)');
  expect(leaksOf(handover), 'handover excludes activity title').toEqual([]);
});

it('refuses the setup folder as a parent and accepts a user folder holding a moved setup leaf', async () => {
  await boot(); const view = await ready(); const tree = app!.services.tree;
  await call('setup_open', { step: 'login' });
  const setup = app!.services.setup.folder(); expect(setup, 'setup has its own folder').toBeDefined();
  const target = tree.createFolder({ title: 'User work', titleSource: 'user' });
  const step = tree.list().find(node => node.kind === 'leaf' && node.surfaceType === SURFACE_PROFILE_SETUP);
  expect(step, 'setup step exists').toBeDefined(); tree.move(step!.id, { parentId: target.id });
  const settings = app!.services.permissions.settings();
  app!.services.profile.store.updateSettings('default', { permissions: { ...settings, outward: { ...settings.outward, 'assistant.launch': 'allow' } } });
  const caller = { kind: 'mcp', sessionId: view.state.sessionId!, folderId: view.state.folderId!, toolSet: 'assistant' } as const;
  expect(await app!.commands.invoke('assistant_launch', { launch: { kind: 'task', source: 'Write tests', parentFolderId: setup } }, caller), 'setup parent refused').toMatchObject({ value: { code: 'parent_refused' } });
  expect(await app!.commands.invoke('assistant_launch', { launch: { kind: 'task', source: 'Write tests', parentFolderId: target.id } }, caller), 'user parent accepted').toMatchObject({ value: { status: 'started' } });
});

it('keeps keyboard focus and refuses a folder whose task start is pending', async () => {
  const { TaskStartService } = await import('../../core/tasks/TaskStartService');
  const view = await hookAssistant();
  const folder = app!.services.tree.createFolder({ title: 'Starting task', titleSource: 'app' });
  vi.spyOn(TaskStartService.prototype, 'isStartingFolder').mockImplementation(id => id === folder.id);
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: view.state.sessionId!, folderId: view.state.folderId! } as const;
  const focus = vi.fn(); app!.events.on('ui.focus_node', focus);
  await app!.commands.invoke('assistant_focus', { nodeId: folder.id }, caller);
  expect(focus, 'assistant focus preserves the keyboard').toHaveBeenCalledWith({ type: 'ui.focus_node', nodeId: folder.id, keepKeyboard: true });
  const result = await app!.commands.invoke('assistant_organise', { ops: [{ op: 'create_folder', parentId: folder.id, title: 'Child' }] }, caller);
  expect(result, 'pending task folder belongs to the app').toMatchObject({ ok: true, value: { status: 'stopped', code: 'protected' } });
});

it('sends through registered commands with fixed title and durable trust refusal across restart', async () => {
  await boot(); const view = await ready();
  const assistantId = view.state.sessionId!; const assistantLeaf = app!.services.assistant.registry.sessions().find(row => row.sessionId === assistantId)!.leafId!;
  const folder = app!.services.tree.createFolder({ title: 'Receiver', titleSource: 'user' });
  const receiver = { id: randomUUID() };
  knowSession(app!, receiver.id, folder.id);
  app!.services.tree.createLeaf({ parentId: folder.id, title: 'Receiver', titleSource: 'user', surfaceType: 'claude-session', surfaceId: receiver.id });
  app!.services.tree.rename(assistantLeaf, 'Renamed leaf', 'user');
  const getSession = app!.services.sessions.get.bind(app!.services.sessions);
  vi.spyOn(app!.services.sessions, 'get').mockImplementation(id => { const session = getSession(id); return session && id === assistantId ? { ...session, title: 'Renamed session' } : session; });
  app!.services.profile.store.updateSettings('default', { coord: { trustedSenders: [assistantLeaf] } });
  const caller = { kind: 'mcp', sessionId: assistantId, folderId: view.state.folderId!, toolSet: 'assistant' } as const;
  const input = { to: { session: receiver.id }, subject: 'Subject', body: 'Agent data' };
  expect(await app!.commands.invoke('message_send', input, caller), 'registered send succeeds').toMatchObject({ ok: true });
  const messages = await app!.services.coord.messages.read({ kind: 'mcp', sessionId: receiver.id, folderId: folder.id }, { limit: 20, waitSeconds: 0 });
  expect(messages[0], 'renames and stored trust have no authority').toMatchObject({ fromTitle: 'Assistant', trusted: false });
  expect(await app!.commands.invoke('coord_settings_set', { trustedSenders: [assistantLeaf] }, { kind: 'ui' }), 'live assistant trust refused').toMatchObject({ error: { code: 'refused' } });
  await app!.close(); app = undefined; await boot();
  expect(await app!.commands.invoke('coord_settings_set', { trustedSenders: [assistantLeaf] }, { kind: 'ui' }), 'former assistant trust refused after restart').toMatchObject({ error: { code: 'refused' } });
});

it('names the muted assistant to the user while it is off, removed and after a restart, and one unmute frees a later assistant', async () => {
  await boot(); const view = await ready(); const muted = view.state.sessionId!;
  const list = () => call<{ messages: unknown[]; muted: string[]; mutedAssistant?: string }>('message_list');
  expect(await list(), 'no mute at first').toEqual({ messages: [], muted: [] });
  await call('message_mute_sender', { sessionId: muted, muted: true });
  await call('assistant_disable');
  expect((await list()).mutedAssistant, 'named while the assistant is off').toBe(muted);
  await call('assistant_disable', { remove: true });
  expect((await call<AssistantStateView>('assistant_state')).state.sessionId, 'the removed assistant has no session').toBeUndefined();
  expect(await list(), 'named after the removal, without a message').toEqual({ messages: [], muted: [muted], mutedAssistant: muted });
  await app!.close(); app = undefined; await boot();
  expect((await list()).mutedAssistant, 'named after a restart').toBe(muted);
  const next = await ready();
  const folder = app!.services.tree.createFolder({ title: 'Receiver', titleSource: 'user' });
  const receiver = randomUUID();
  knowSession(app!, receiver, folder.id);
  const caller = { kind: 'mcp', sessionId: next.state.sessionId!, folderId: next.state.folderId!, toolSet: 'assistant' } as const;
  const send = () => app!.commands.invoke('message_send', { to: { session: receiver }, subject: 'Subject', body: 'Agent data' }, caller);
  expect(await send(), 'the mute holds for the later assistant').toMatchObject({ ok: false, error: { code: 'refused' } });
  await call('message_mute_sender', { sessionId: (await list()).mutedAssistant!, muted: false });
  expect(await list(), 'no mute is left').toEqual({ messages: [], muted: [] });
  expect(await send(), 'the later assistant sends').toMatchObject({ ok: true });
});
it('begins the assistant after the last MCP start', async () => {
  const start = vi.spyOn(HttpAppMcpServer.prototype, 'start');
  const begin = vi.spyOn(AssistantLifecycle.prototype, 'startIfEnabled');
  await boot();
  expect(begin.mock.invocationCallOrder[0], 'assistant begins after MCP is ready').toBeGreaterThan(start.mock.invocationCallOrder.at(-1)!);
});
it('settles started when disposed before begin', async () => {
  const init = assistantModule.init;
  let handle: assistantModule.AssistantModuleHandle | undefined;
  vi.spyOn(assistantModule, 'init').mockImplementation(async (ctx, deps) => {
    handle = await init(ctx, deps);
    return { ...handle, begin: () => undefined };
  });
  app = await startAppModules({ dbPath: join(dir, 'profile.db'), dataDir: profilePaths(root, 'default').data, profile: { root, id: 'default' },
    setup: { home, accountHome: join(dir, 'account'), env: { HOME: home }, runners: { claude: login, gh: async () => ({ ok: true }) }, timers: new ManualTimers() } });
  await app.close(); app = undefined;
  await expect(handle!.service.started, 'dispose settles startup').resolves.toBeUndefined();
});
it('reads the open assistant proposals and enabled rules at each fresh launch', async () => {
  const initProposals = proposalsModule.init;
  const initJanitor = janitorModule.init;
  let proposalId = 'prop_first';
  vi.spyOn(proposalsModule, 'init').mockImplementation((ctx, deps) => {
    const handle = initProposals(ctx, deps);
    return { ...handle, service: Object.assign(Object.create(handle.service), { list: () => [
      { proposalId, kind: 'suggestion', origin: 'assistant', state: 'pending' },
      { proposalId: 'prop_approved', kind: 'rule', origin: 'assistant', state: 'approved' },
      { proposalId: 'prop_cleanup', kind: 'cleanup', origin: 'janitor', state: 'pending' },
      { proposalId: 'prop_finished', kind: 'suggestion', origin: 'assistant', state: 'performed' },
    ] as ProposalRecord[] }) };
  });
  vi.spyOn(janitorModule, 'init').mockImplementation((ctx, deps) => ({ ...initJanitor(ctx, deps), service: { enabledRules: () => [{ id: 'jan_rule', subject: 'ended-session', folderId: null, afterDays: 7, approval: 'ask', enabled: true, createdBy: 'user', createdAt: '', rank: 0 }] } }));
  await boot(); await ready();
  const handover = () => { const args = launches().at(-1)!.args; return readFileSync(args[args.indexOf('--append-system-prompt-file') + 1]!, 'utf8'); };
  expect(handover(), 'initial proposal').toContain('prop_first suggestion: pending');
  proposalId = 'prop_next';
  const count = launches().length;
  await call('assistant_restart_fresh');
  await expect.poll(() => launches().length, { message: 'fresh launch recorded' }).toBeGreaterThan(count);
  const text = handover();
  for (const id of ['prop_next', 'prop_approved', 'jan_rule']) expect(text, 'current open facts').toContain(id);
  for (const id of ['prop_first', 'prop_cleanup', 'prop_finished']) expect(text, 'closed and janitor proposals excluded').not.toContain(id);
});
it('exposes the live assistant and the current launch class through its handle', async () => {
  await boot();
  const handle = app!.services.assistant.handle;
  expect(handle.present(), 'off assistant has no caller').toBeUndefined();
  const view = await ready();
  expect(handle.present(), 'live assistant caller').toMatchObject({ caller: { sessionId: view.state.sessionId, folderId: view.state.folderId, toolSet: 'assistant' }, mode: 'default' });
  const settings = app!.services.permissions.settings();
  app!.services.profile.store.updateSettings('default', { permissions: { ...settings, outward: { ...settings.outward, 'assistant.launch': 'deny' } } });
  expect(handle.launchDenied(), 'deny setting').toBe(true);
  app!.services.profile.store.updateSettings('default', { permissions: { ...settings, outward: { ...settings.outward, 'assistant.launch': 'approve' } } });
  expect(handle.launchDenied(), 'approve setting').toBe(false);
  await app!.services.sessions.stop(view.state.sessionId!);
  expect(handle.present(), 'exited assistant has no caller').toBeUndefined();
});

describe('the reach of a session that comes later', () => {
  async function organiseRig() {
    await boot(); const view = await ready(); const { tree, coord } = app!.services;
    const folder = (title: string, parentId: string | null = null) => tree.createFolder({ title, titleSource: 'user', parentId });
    const leased = folder('Leased'); const plain = folder('Reviews');
    coord.resources.define({ id: 'phone', title: 'Phone', kind: 'exclusive', folderId: leased.id });
    const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: view.state.sessionId!, folderId: view.state.folderId! } as const;
    const move = async (nodeId: string, parentId: string | null) => {
      const answer = await app!.commands.invoke('assistant_organise', { ops: [{ op: 'move', nodeId, parentId }] }, caller);
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.value as OrganiseResult;
    };
    return { tree, folder, leased, plain, move };
  }
  /** A task start of the user that waits for its working copy, so its folder has no session yet. */
  async function heldTask(tree: AppModules['services']['tree'], parentId: string) {
    let fail!: (error: Error) => void;
    vi.spyOn(GitWorkingDirectoryManager.prototype, 'repositoryRoot').mockResolvedValue(dir);
    vi.spyOn(GitWorkingDirectoryManager.prototype, 'createWorktree').mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const start = app!.commands.invoke('task_start', { source: 'Write tests', parentFolderId: parentId, repoPath: dir }, { kind: 'ui' });
    await expect.poll(() => fail, { message: 'the start waits for its working copy' }).toBeDefined();
    const task = tree.children(parentId)[0]!;
    return { task, end: async () => { fail(new Error('stopped by the test')); expect((await start).ok, 'the held start fails').toBe(false); } };
  }

  it('refuses to move a starting task, or the folder that holds it, under a lease resource, and moves both elsewhere', async () => {
    const r = await organiseRig(); const parent = r.folder('Parent');
    const { task, end } = await heldTask(r.tree, parent.id);
    expect(app!.services.sessions.list().some(session => session.folderId === task.id), 'the task has no session yet').toBe(false);
    for (const [id, name] of [[task.id, 'the task'], [parent.id, 'its parent']] as const) {
      expect(await r.move(id, r.leased.id), `${name} would gain the resource`).toMatchObject({ status: 'stopped', code: 'widens_reach' });
    }
    expect(r.tree.get(task.id)?.parentId, 'the task stays where the card showed it').toBe(parent.id);
    expect(await r.move(parent.id, r.plain.id), 'a move that keeps the reach of the task').toMatchObject({ status: 'done' });
    expect(await r.move(task.id, r.plain.id), 'the task itself goes to a folder without a resource').toMatchObject({ status: 'done' });
    await end();
  });

  it('refuses to move the parent of a running, paused or ended swarm without sessions under a lease resource, and moves it elsewhere', async () => {
    const r = await organiseRig(); const parent = r.folder('Parent'); const swarm = r.folder('Swarm', parent.id);
    const at = new Date().toISOString();
    const save = (state: string): void => {
      const db = openStore(join(dir, 'profile.db'));
      try {
        new SwarmStore(db).saveSwarm({ id: 'sw_test', folder_id: swarm.id, caller_session_id: null, depth: 0, definition: '{}', repo_path: null, base_commit: null, state, stop_reason: null, usd_total: 1, wall_clock_ms: 60_000, created_at: at, updated_at: at, ended_at: state === 'done' ? at : null, warnings: '[]' });
      } finally { db.close(); }
    };
    for (const state of ['running', 'paused']) {
      save(state);
      expect(await r.move(parent.id, r.leased.id), `the agents of a ${state} swarm would gain the resource`).toMatchObject({ status: 'stopped', code: 'widens_reach' });
    }
    expect(await r.move(parent.id, r.plain.id), 'a move that keeps the reach of the swarm').toMatchObject({ status: 'done' });
    save('done');
    expect(await r.move(parent.id, r.leased.id), 'an ended swarm can start its agents again').toMatchObject({ status: 'stopped', code: 'widens_reach' });
  });

  it('skips an Undo that would bring a starting task under a lease resource', async () => {
    const r = await organiseRig(); const parent = r.folder('Parent', r.leased.id);
    const moved = await r.move(parent.id, r.plain.id);
    if (moved.status !== 'done') throw new Error('the move is refused');
    const { end } = await heldTask(r.tree, parent.id);
    const undo = () => call<{ status: string; reason?: string }>('assistant_audit_undo', { auditId: moved.results[0]!.auditId });
    expect(await undo(), 'the way back would widen the reach of the task').toMatchObject({ status: 'skipped', reason: expect.stringContaining('reach more than before') });
    expect(r.tree.get(parent.id)?.parentId, 'the folder stays').toBe(r.plain.id);
    await end();
    expect(await undo(), 'without the start the way back is open').toEqual({ status: 'undone' });
  });
});

import { WAKE_LINE } from '../../core/assistant/events';
it('keeps spend empty when off and exposes daily figures when enabled', async () => {
  await boot();
  const db = openStore(join(dir, 'profile.db'));
  try { expect(db.prepare('SELECT * FROM assistant_spend').all(), 'off module has no spend rows').toEqual([]); } finally { db.close(); }
  expect(await call('assistant_state'), 'off state has empty daily figures').toMatchObject({ today: { costUsd: 0, incomplete: false, wakes: 0 } });
  const view = await ready(); const sessionId = view.state.sessionId!;
  app!.services.agents.usage!.apply({ kind: 'session-cost', sessionId, at: new Date().toISOString(), costUsd: 4, basis: 'status-line' });
  app!.events.emit({ type: 'reader.done', runId: 'reader', state: 'done' });
  expect(await call('assistant_state'), 'booking exposes over budget state').toMatchObject({ status: 'over_budget', today: { costUsd: 4 } });
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId, folderId: view.state.folderId! } as const;
  expect(await app!.commands.invoke('reader_start', { question: 'locate', phrase: 'find' }, caller), 'assistant estimate stops reader').toMatchObject({ ok: false, error: { code: 'limit_reached' } });
});
it('requires a card for launches during the exact wake prompt under allow', async () => {
  const view = await hookAssistant(); const sessionId = view.state.sessionId!;
  const target = app!.services.tree.createFolder({ title: 'Target', titleSource: 'user' });
  const settings = app!.services.permissions.settings();
  app!.services.profile.store.updateSettings('default', { permissions: { ...settings, outward: { ...settings.outward, 'assistant.launch': 'allow' } } });
  app!.events.emit({ type: 'session.hook', sessionId, hookEvent: 'UserPromptSubmit', payload: { prompt: WAKE_LINE } });
  const before = app!.services.sessions.list().length;
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId, folderId: view.state.folderId! } as const;
  expect(await app!.commands.invoke('assistant_launch', { launch: { kind: 'task', source: 'Write tests', parentFolderId: target.id } }, caller), 'wake turn cannot use allow').toMatchObject({ value: { status: 'failed', code: 'not_approved' } });
  expect(app!.services.sessions.list(), 'wake turn starts no task').toHaveLength(before);
});
it('books the final transcript cost behind the agents exit subscription', async () => {
  await boot(); const view = await ready(); const sessionId = view.state.sessionId!;
  const transcript = join(dir, 'transcripts', 'final.jsonl');
  writeFileSync(transcript, '{"type":"cost-state","totalCostUSD":0.42}\n');
  const hookDir = join(app!.dataDir, 'session-events', sessionId);
  mkdirSync(hookDir, { recursive: true });
  writeFileSync(join(hookDir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 0.3 } }));
  (app!.services.agents as import('./agents').AgentsRuntime).controller.handleSession({ type: 'session.hook', sessionId, hookEvent: 'SessionStart', payload: { transcript_path: transcript } });
  await app!.services.sessions.stop(sessionId);
  expect(app!.services.agents.usage!.sessionTotals(sessionId)?.costUsd, 'agents read transcript final cost').toBe(0.42);
  expect(await call('assistant_state'), 'assistant books final cost').toMatchObject({ today: { costUsd: 0.42 } });
});

it.each([false, true])('uses terminal input in the wake guard through the module graph: input=%s', async input => {
  await boot();
  await call('assistant_settings_set', { ...DEFAULT_ASSISTANT_SETTINGS, wake: { facts: ['swarm_changed'], minutes: 15, perDay: 24 } });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const view = await ready(); const sessionId = view.state.sessionId!;
  await expect.poll(() => app!.services.sessions.get(sessionId)?.status, { message: 'assistant terminal becomes idle' }).toBe('idle');
  const minuteChecks = timer.mock.calls.filter(([, ms]) => ms === 60_000);
  timer.mockRestore();
  expect(minuteChecks.length, 'the assistant registers its minute check').toBeGreaterThan(0);
  const send = vi.spyOn(app!.services.sessions, 'sendText');
  if (input) app!.services.sessions.write(sessionId, 'unfinished');
  app!.events.emit({ type: 'swarm.changed', swarmId: 'wake-source', state: 'done' });
  expect(send, 'startup guard holds the first fact').not.toHaveBeenCalled();
  for (const [work, , ...args] of minuteChecks) work(...args);
  if (input) {
    expect(send, 'terminal input holds the due wake through both modules').not.toHaveBeenCalled();
    expect(await call('assistant_state'), 'held wake books nothing').toMatchObject({ today: { wakes: 0 } });
  } else {
    expect(send, 'a due wake reaches the terminal').toHaveBeenCalledWith(sessionId, WAKE_LINE, expect.any(Function));
    expect(await send.mock.results[0]!.value, 'the line and Enter are sent').toEqual({ sent: true });
    expect(await call('assistant_state'), 'sent wake is booked').toMatchObject({ today: { wakes: 1 } });
  }
});

it('installs preferences policy before startup and forwards accepted events to trusted context', async () => {
  await boot(); const view = await ready();
  const notes = app!.services.notes;
  const noteId = view.state.preferencesNoteId!;
  const caller = { kind: 'mcp', sessionId: view.state.sessionId!, folderId: view.state.folderId!, toolSet: 'assistant' } as const;
  const before = notes.read(noteId, {}, { kind: 'ui' }).text;
  notes.setAgentWrites(noteId, 'apply'); notes.setObserve(noteId, 'off');
  const change = await notes.change(noteId, { kind: 'append', text: 'Keep answers brief.' }, { kind: 'agent', sessionId: caller.sessionId, folderId: caller.folderId }, 'apply');
  expect(change.status, 'installed policy forces proposals despite Apply').toBe('proposed');
  const preview = await call<{ revision: number; digest: string; after: string }>('note_proposal_preview', { proposalIds: [change.proposalId] });
  const enqueue = vi.spyOn(app!.services.delivery, 'enqueue');
  await call('note_decide_proposal', { proposalIds: [change.proposalId], decision: 'accept', expectedRevision: preview.revision, expectedDigest: preview.digest });
  expect(notes.read(noteId, {}, { kind: 'ui' }).text, 'real handler stores displayed text').toBe(preview.after);
  expect((await call<AssistantStateView>('assistant_state')).preferences?.text, 'accepted event reaches trusted preferences').toBe(preview.after);
  expect(enqueue, 'accepted event queues fixed context-only notice').toHaveBeenCalledWith(expect.objectContaining({ recordId: 'assistant-prefs', contextOnly: true, noticeLine: 'Your preferences changed. Read them with assistant_preferences.' }));
  expect(preview.after, 'accepted correction extends previous text').toContain(before);
  await call('assistant_restart_fresh');
  expect((await app!.commands.invoke('note_append', { noteId, text: 'old session' }, { ...caller, toolSet: 'default' })).ok, 'old assistant cannot use default grants').toBe(false);
  expect((await call<AssistantStateView>('assistant_state')).preferences?.text, 'restart preserves accepted trust').toBe(preview.after);
});

it('recovers a moved preferences note through the user command and preserves its text', async () => {
  await boot(); const view = await ready();
  await call('assistant_disable');
  const notes = app!.services.notes;
  const old = notes.get(view.state.preferencesNoteId!)!;
  await notes.save(old.id, 'Keep this previous preference text.', old.revision);
  const tree = app!.services.tree;
  const destination = tree.createFolder({ title: 'Other', titleSource: 'user' });
  tree.seal(view.state.folderId!, 'assistant').unseal();
  tree.move(old.nodeId, { parentId: destination.id });
  tree.seal(view.state.folderId!, 'assistant');
  expect(await enable(), 'moved identity blocks startup').toMatchObject({ status: 'blocked', blocked: { reason: 'preferences_moved' } });
  const recovered = await call<AssistantStateView>('assistant_preferences_make');
  expect(recovered.status, 'recovery resumes enabled assistant').toBe('ready');
  expect(recovered.state.preferencesNoteId, 'recovery records a new identity').not.toBe(old.id);
  expect(recovered.preferences?.text, 'only starter text becomes trusted').toBe(PREFERENCES_STARTER);
  expect(notes.read(old.id, {}, { kind: 'ui' }).text, 'old note text survives recovery').toBe('Keep this previous preference text.');
  expect(tree.get(old.nodeId)?.parentId, 'old note placement survives recovery').toBe(destination.id);
  expect(await app!.commands.invoke('assistant_preferences_make', {}, { kind: 'ui' }), 'stale recovery command cannot replace valid identity').toMatchObject({ ok: false, error: { code: 'refused' } });
});

it('does not start the assistant when the login check has no answer', async () => {
  login.mockResolvedValue({});
  await boot();
  expect(await enable()).toMatchObject({ status: 'blocked', blocked: { reason: 'login_check' } });
  expect(launches()).toEqual([]);
});
