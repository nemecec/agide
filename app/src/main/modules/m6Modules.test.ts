import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessTarget } from '../../core/access/index';
import type { Caller, CommandResult } from '../../core/commands/index';
import type { AppEvent } from '../../core/events/index';
import { HOOK_APPROVAL_ORIGIN } from '../../core/hooks/approvals/heldItem';
import { HttpHookEndpoint } from '../../core/hooks/HttpHookEndpoint';
import { InMemoryHookEndpoint, type HookRequest } from '../../core/hooks/index';
import { POST_LIMIT } from '../../core/inbox/index';
import { isProcessId, signalProcess } from '../../core/isolation/safeSignal';
import type { SessionInfo } from '../../core/session/index';
import type { SessionSummaryView } from '../../core/summary/types';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

const FAKE_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'session', 'fixtures', 'fake-claude.mjs');
/** The fake CLI of the hooks contract: `/hook <Event> <json>` posts the http hook and prints its reply; `-p` answers a summary run. */
const FAKE_HOOKS_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'inbox', 'fixtures', 'fake-claude-hooks.mjs');

let dir: string;
let work: string;
let app: AppModules | undefined;
const clients: Client[] = [];
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'm6-modules-'));
  work = mkdtempSync(join(tmpdir(), 'm6-work-'));
  // The profile module takes the folder that this variable names, and the shell that runs the tests can have it set.
  delete process.env['CLAUDE_CONFIG_DIR'];
  process.env['AGIDE_CLAUDE_BIN'] = FAKE_CLAUDE;
  process.env['AGIDE_SESSION_CWD'] = work;
  process.env['FAKE_CLAUDE_RECORD'] = join(dir, 'launches.jsonl');
});
afterEach(async () => {
  try {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir, work);
  }
});

const ui: Caller = { kind: 'ui' };

async function start(options: { dbPath?: string } = {}): Promise<AppModules> {
  app = await startAppModules({ dataDir: dir, ...options });
  return app;
}

async function created<T>(running: AppModules, id: string, input: unknown): Promise<T> {
  const result = await running.commands.invoke(id, input, ui);
  if (!result.ok) throw new Error(`${id} failed: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

const codeOf = async (running: AppModules, id: string, input: unknown, caller: Caller): Promise<string> => {
  const result = await running.commands.invoke(id, input, caller);
  return result.ok ? 'ok' : result.error.code;
};

async function agentTools(running: AppModules, sessionId: string, folderId: string): Promise<string[]> {
  const grant = running.services.mcp.grant(sessionId, folderId);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
  clients.push(client);
  return (await client.listTools()).tools.map((tool) => tool.name);
}

describe('commands of milestone 6', () => {
  it('lists the agent tools of asks, access results and tasks, and none of the user-only commands', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const tools = await agentTools(running, 's1', folder.id);
    for (const tool of ['inbox_ask', 'inbox_ask_result', 'access_request_result', 'task_delete', 'task_move', 'reminder_update', 'reminder_set_enabled']) {
      expect(tools, `${tool} is an agent tool`).toContain(tool);
    }
    for (const hidden of [
      'inbox_answer',
      'hook_approval_answer',
      'session_set_mode',
      'access_decide',
      'access_grants_list',
      'access_grant_revoke',
      'access_request_get',
      'session_summarize',
      'session_summary_get',
      'inbox_views_list',
      'inbox_view_save',
      'inbox_view_delete',
      'inbox_open_item',
      'hooks_settings',
      'hooks_settings_set',
    ]) {
      expect(tools, `${hidden} is not an agent tool`).not.toContain(hidden);
    }
  });

  it('answers from the built handlers of steps 2 and 3: none of them says not_built', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder.id };
    const calls: [string, unknown, Caller][] = [
      ['inbox_ask', { question: 'Ship it?', wait: false }, agent],
      ['inbox_ask_result', { askId: 'a1' }, agent],
      ['inbox_answer', { itemId: 'i1', text: 'yes' }, ui],
      ['inbox_views_list', {}, ui],
      ['inbox_view_save', { id: 'v1', name: 'Mine', folderId: null, filter: {}, sort: 'time', position: 0 }, ui],
      ['inbox_view_delete', { id: 'v1' }, ui],
      ['inbox_open_item', { itemId: 'i1' }, ui],
      ['access_request_result', { requestId: 'r1', waitSeconds: 0 }, agent],
      ['access_request_get', { requestId: 'r1' }, ui],
      ['access_decide', { requestId: 'r1', decision: 'once' }, ui],
      ['access_grants_list', {}, ui],
      ['access_grant_revoke', { sessionId: 's1', action: 'note.read', targetId: 't1' }, ui],
      ['task_delete', { taskId: 't1' }, ui],
      ['task_move', { taskId: 't1' }, ui],
      ['reminder_update', { reminderId: 'r1', title: 'x' }, ui],
      ['reminder_set_enabled', { reminderId: 'r1', enabled: false }, ui],
      ['hooks_settings', {}, ui],
      ['hook_approval_answer', { itemId: 'i1', behavior: 'allow' }, ui],
      ['session_set_mode', { sessionId: 's1', mode: 'plan' }, ui],
      ['session_summarize', { sessionId: 's1' }, ui],
      ['session_summary_get', { sessionId: 's1' }, ui],
    ];
    for (const [id, input, caller] of calls) expect(await codeOf(running, id, input, caller), `${id} has its handler`).not.toBe('not_built');
  });

  it('keeps the user-only commands away from an agent caller', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder.id };
    for (const id of ['inbox_answer', 'hook_approval_answer', 'session_set_mode', 'access_decide', 'access_grants_list', 'access_grant_revoke', 'access_request_get', 'session_summarize', 'hooks_settings', 'hooks_settings_set']) {
      expect(await codeOf(running, id, {}, agent), `${id} is not found for an agent`).toBe('not_found');
    }
  });

  it('validates the inputs of the new commands before the handler runs', async () => {
    const running = await start();
    expect(await codeOf(running, 'inbox_answer', { itemId: 'i1' }, ui), 'an answer needs a choice or text').toBe('invalid_input');
    expect(await codeOf(running, 'hook_approval_answer', { itemId: 'i1', behavior: 'allow', message: 'x' }, ui), 'only a deny carries a message').toBe('invalid_input');
    expect(await codeOf(running, 'access_decide', { requestId: 'r', decision: 'once', message: 'x' }, ui), 'only a deny carries a message').toBe('invalid_input');
  });
});

describe('the hooks, ask and access modules', () => {
  it('lists the agent tools of asks and access results to a session the app started, and none of the exempt commands', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
    const tools = await agentTools(running, sessionId, folder.id);
    for (const tool of ['inbox_ask', 'inbox_ask_result', 'access_request_result']) expect(tools, `${tool} is a tool of the session`).toContain(tool);
    for (const exempt of ['access_decide', 'access_grants_list', 'access_grant_revoke', 'access_request_get', 'hooks_settings', 'hooks_settings_set', 'inbox_answer', 'hook_approval_answer', 'session_set_mode', 'session_summarize', 'session_summary_get']) {
      expect(tools, `${exempt} is not a tool of the session`).not.toContain(exempt);
    }
  });

  it('answers the item of an access request only through access_decide: no agent command and no other answer allows it', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
    const note = await created<{ noteId: string; nodeId: string }>(running, 'note_create', { folderId: folder.id, title: 'Plan', body: 'content' });
    const target: AccessTarget = { kind: 'note', id: note.noteId, nodeId: note.nodeId };
    const agent: Caller = { kind: 'mcp', sessionId, folderId: folder.id };
    const raise = async (): Promise<{ id: string; call: Promise<unknown> }> => {
      const call = running.services.access.request({ kind: 'mcp', sessionId, folderId: folder.id }, 'note.read', target, { noteId: note.noteId }, new AbortController().signal);
      await vi.waitFor(() => expect(running.services.inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] }).length, 'the request is an open inbox item').toBe(1));
      return { id: running.services.inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] })[0]?.id ?? '', call };
    };

    const first = await raise();
    expect(running.services.inbox.get(first.id)?.origin, 'the item is an access request').toBe('access:request');
    expect(await codeOf(running, 'inbox_resolve', { itemId: first.id, resolution: 'dismissed' }, agent), 'the agent cannot resolve the item').toBe('out_of_scope');
    for (const id of ['access_decide', 'inbox_answer', 'hook_approval_answer']) {
      expect(await codeOf(running, id, { requestId: first.id, itemId: first.id, decision: 'once', behavior: 'allow', text: 'yes' }, agent), `${id} does not exist for the agent`).toBe('not_found');
    }
    expect(await codeOf(running, 'inbox_answer', { itemId: first.id, text: 'yes' }, ui), 'the answer of a question does not answer the request').not.toBe('ok');
    expect(await codeOf(running, 'hook_approval_answer', { itemId: first.id, behavior: 'allow' }, ui), 'the answer of a hook approval does not answer the request').not.toBe('ok');
    expect(await codeOf(running, 'inbox_mark_seen', { itemId: first.id }, ui), 'the card is seen').toBe('ok');
    expect(await codeOf(running, 'inbox_snooze', { itemId: first.id, until: new Date(Date.now() + 60_000).toISOString() }, ui), 'the card is snoozed').toBe('ok');
    expect(running.services.access.get(first.id)?.state, 'none of that decided the request').toBe('pending');
    expect(await codeOf(running, 'access_decide', { requestId: first.id, decision: 'once' }, ui), 'the user decides through access_decide').toBe('ok');
    expect(await first.call, 'the call gets the content of the note').toMatchObject({ noteId: note.noteId, text: 'content' });

    const second = await raise();
    expect(await codeOf(running, 'inbox_resolve', { itemId: second.id, resolution: 'approved' }, ui), 'the user resolves the item another way').toBe('ok');
    expect(running.services.access.get(second.id)?.state, 'a resolution that is not a decision never allows').toBe('withdrawn');
    expect(await second.call, 'the call hears that no decision was made').toMatchObject({ access: 'denied', reason: 'failed' });
  });

  it('carries the hook route on the MCP listener before the session module starts a session, so the session posts its hooks there', async () => {
    const running = await start();
    const received: HookRequest[] = [];
    running.services.hooks.subscribe((request) => received.push(request));
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
    await vi.waitFor(() => expect(running.services.sessions.get(sessionId)?.status, 'the fake CLI reports ready').toBe('idle'));
    running.services.sessions.sendText(sessionId, 'hello');
    await vi.waitFor(() => expect(received.filter((request) => request.sessionId === sessionId).map((request) => request.event), 'the hooks of the prompt arrived over http').toEqual(['UserPromptSubmit', 'Stop']));
  });

  it('gives the access broker the sessions of the real service and tells the bus about requests and grants', async () => {
    const running = await start();
    const events: AppEvent[] = [];
    running.events.onAny((event) => events.push(event));
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
    const note = await created<{ noteId: string; nodeId: string }>(running, 'note_create', { folderId: folder.id, title: 'Plan', body: 'content' });
    const target: AccessTarget = { kind: 'note', id: note.noteId, nodeId: note.nodeId };
    const call = running.services.access.request({ kind: 'mcp', sessionId, folderId: folder.id }, 'note.read', target, { noteId: note.noteId }, new AbortController().signal);
    await vi.waitFor(() => expect(running.services.inbox.list({ kinds: ['approval'] }).length, 'the request is an inbox item').toBe(1));
    const item = running.services.inbox.list({ kinds: ['approval'] })[0];
    expect(item?.message, 'the message holds the session title').toContain(running.services.sessions.get(sessionId)?.title ?? '?');
    await running.services.access.decide(item?.id ?? '', { allow: 'session' });
    expect(await call, 'the call returns the result of the real note.read handler').toMatchObject({ noteId: note.noteId, text: 'content' });
    expect(events.map((event) => event.type), 'the request and the grant reached the bus').toEqual(expect.arrayContaining(['access.request_changed', 'access.grants_changed']));
    expect(running.services.access.check(sessionId, 'note.read', target), 'a live session takes a session grant').toBe('allow');
    await running.services.sessions.stop(sessionId);
    expect(running.services.access.check(sessionId, 'note.read', target), 'the grant ends when the process exits').toBe('ask');
  });

  it('aborts the tool calls of a session that exits and announces to an idle session through the shared planner', async () => {
    const running = await start();
    const abort = vi.spyOn(running.services.mcp, 'abortCalls');
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
    await vi.waitFor(() => expect(running.services.sessions.get(sessionId)?.status, 'the fake CLI reports ready').toBe('idle'));
    const delivered: string[] = [];
    running.services.delivery.enqueue({ recordId: 'r1', sessionId, noticeLine: 'Access request r1 was decided. Read it with access_request_result.', contextLine: 'c', onDelivered: (how) => delivered.push(how) });
    await vi.waitFor(() => expect(delivered, 'an idle PTY session gets the notice typed').toEqual(['notice']), 8000);
    await running.services.sessions.stop(sessionId);
    expect(abort, 'the MCP server is told that the session ended').toHaveBeenCalledWith(sessionId);
  });

  it('delivers a queued answer when the session becomes idle', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
    const deliverPending = vi.spyOn(running.services.ask, 'deliverPending');
    await running.services.sessions.stop(sessionId);
    await running.services.sessions.resume(sessionId);
    await vi.waitFor(() => expect(deliverPending, 'the resumed session reached idle').toHaveBeenCalledWith(sessionId));
  });

  it('gives the hooks module an endpoint that grants a token and refuses a wrong one', async () => {
    const running = await start();
    const endpoint = running.services.hooks;
    expect(endpoint, 'the module holds the HTTP endpoint, which keeps the rules of the in-memory one').toBeInstanceOf(HttpHookEndpoint);
    const grant = endpoint.grant('s1');
    expect(grant.token, 'a hook token of 32 bytes').toMatch(/^[0-9a-f]{64}$/);
    expect(grant.url, 'the hook route of the session').toContain('/hooks/s1');
    const body = JSON.stringify({ session_id: 's1', hook_event_name: 'Stop' });
    const requests: string[] = [];
    endpoint.subscribe((request) => requests.push(request.event));
    const post = (token: string) => (endpoint as InMemoryHookEndpoint).receive({ sessionId: 's1', token, body });
    expect((await post(grant.token.replace(/^./, (first) => (first === '0' ? '1' : '0')))).status, 'a wrong token is refused').toBe(401);
    expect(requests, 'a refused request reaches no listener').toEqual([]);
    expect((await post(grant.token)).status, 'the granted token is accepted').toBe(200);
    expect(requests, 'an accepted request reaches the listener').toEqual(['Stop']);
  });
});

describe('the approvals, the mode source, the summaries and the post rate of step 3 in the module graph', () => {
  const CALL = { tool_name: 'Bash', tool_input: { command: 'make release' }, permission_mode: 'default' };
  const send = (running: AppModules, sessionId: string, text: string) => created(running, 'session_send_text', { sessionId, text });
  const output = async (running: AppModules, sessionId: string): Promise<string> => (await created<{ data: string }>(running, 'session_read_output', { sessionId })).data;

  async function sessionOfHooksFake(running: AppModules): Promise<{ sessionId: string; folderId: string }> {
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const { sessionId } = await created<{ sessionId: string }>(running, 'session_create', { folderId: folder.id, permissionMode: 'default' });
    await vi.waitFor(() => expect(running.services.sessions.get(sessionId)?.status, 'the fake CLI is up').toBe('idle'), { timeout: 10_000 });
    return { sessionId, folderId: folder.id };
  }

  it('holds a PermissionRequest on the real hook endpoint for the wait its launch wrote, also after the setting was raised, and the card answer reaches the CLI', async () => {
    process.env['AGIDE_CLAUDE_BIN'] = FAKE_HOOKS_CLAUDE;
    const running = await start();
    await created(running, 'hooks_settings_set', { approvalWaitMinutes: 1 });
    const { sessionId } = await sessionOfHooksFake(running);
    await created(running, 'hooks_settings_set', { approvalWaitMinutes: 15 });
    const sent = Date.now();
    await send(running, sessionId, `/hook PermissionRequest ${JSON.stringify(CALL)}`);
    await vi.waitFor(() => expect(running.services.inbox.list({ kinds: ['approval'], sessionId }), 'the request is an approval item').toHaveLength(1), { timeout: 10_000 });
    const item = running.services.inbox.list({ kinds: ['approval'], sessionId })[0];
    const expiresAt = Date.parse((item?.payload as { hold?: { expiresAt?: string } } | undefined)?.hold?.expiresAt ?? '');
    expect(expiresAt - sent, 'held for the minute of the launch, not the 15 minutes of the later setting').toBeLessThan(2 * 60_000);
    expect(expiresAt - sent, 'held for about a minute').toBeGreaterThan(30_000);
    expect(await output(running, sessionId), 'the request is still open').not.toContain('hook-reply PermissionRequest');
    await created(running, 'hook_approval_answer', { itemId: item?.id, behavior: 'allow' });
    await vi.waitFor(
      async () => expect(await output(running, sessionId), 'the CLI gets the allow of the card').toContain('hook-reply PermissionRequest 200 {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'),
      { timeout: 10_000 },
    );
  });

  it('returns the reported mode in session_get after an authenticated hook with a looser permission_mode', async () => {
    process.env['AGIDE_CLAUDE_BIN'] = FAKE_HOOKS_CLAUDE;
    const running = await start();
    const { sessionId } = await sessionOfHooksFake(running);
    expect((await created<SessionInfo>(running, 'session_get', { sessionId })).reportedMode, 'nothing reported yet').toBeUndefined();
    await send(running, sessionId, `/hook UserPromptSubmit ${JSON.stringify({ prompt: 'go', permission_mode: 'acceptEdits' })}`);
    await vi.waitFor(async () => expect((await created<SessionInfo>(running, 'session_get', { sessionId })).reportedMode?.mode, 'the looser report').toBe('acceptEdits'), { timeout: 10_000 });
    expect((await created<SessionInfo>(running, 'session_get', { sessionId })).permissionMode, 'the launch mode stays').toBe('default');
  });

  it('summarizes a session through the handlers of the inbox module and the CLI of the app, never as an inbox item, and no agent starts a run', async () => {
    process.env['AGIDE_CLAUDE_BIN'] = FAKE_HOOKS_CLAUDE;
    const home = join(dir, 'home');
    process.env['HOME'] = home;
    const running = await start();
    const { sessionId, folderId } = await sessionOfHooksFake(running);
    const agent: Caller = { kind: 'mcp', sessionId, folderId };
    expect(await codeOf(running, 'session_summarize', { sessionId }, ui), 'no transcript yet').toBe('not_found');
    mkdirSync(join(home, '.claude', 'projects', '-work'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', '-work', `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', message: { content: 'Fix the build' } })}\n`);
    const before = running.services.inbox.list({}).length;
    const view = await created<SessionSummaryView>(running, 'session_summarize', { sessionId });
    expect(view, 'the summary of the fake CLI, stored for the session').toMatchObject({ sessionId, summary: 'The session fixed the build and wrote its notes.', model: 'haiku', stale: false });
    expect(await created<SessionSummaryView | null>(running, 'session_summary_get', { sessionId }), 'it reads back').toEqual(view);
    expect(running.services.inbox.list({}).length, 'no inbox item came of it').toBe(before);
    expect(await codeOf(running, 'session_summarize', { sessionId }, agent), 'an agent cannot start a run').toBe('not_found');
    expect(await codeOf(running, 'session_summary_get', { sessionId }, agent), 'nor read the summary').toBe('not_found');
  });

  it('posts the high-urgency alert when an authenticated hook reports bypassPermissions for a session launched in default', async () => {
    process.env['AGIDE_CLAUDE_BIN'] = FAKE_HOOKS_CLAUDE;
    const running = await start();
    const { sessionId } = await sessionOfHooksFake(running);
    const alerts = () => running.services.inbox.list({ kinds: ['alert'], sessionId }).filter((item) => item.origin === 'hooks:mode_bypass');
    expect(alerts(), 'no alert before the report').toEqual([]);
    await send(running, sessionId, `/hook UserPromptSubmit ${JSON.stringify({ prompt: 'go', permission_mode: 'bypassPermissions' })}`);
    await vi.waitFor(() => expect(alerts(), 'the bypass report posts one alert').toHaveLength(1), { timeout: 10_000 });
    expect(alerts()[0], 'a high-urgency alert of the app that names both modes').toMatchObject({ urgency: 'high', textAuthor: 'app', payload: { mode: 'bypassPermissions', launchMode: 'default' } });
  });

  it('resolves the held-approval items of an earlier run as superseded when the inbox module starts, and keeps the other approvals', async () => {
    const dbPath = join(dir, 'app.db');
    const first = await start({ dbPath });
    const folder = await created<{ id: string }>(first, 'ui_create_folder', { title: 'A' });
    const approval = (hold: boolean) =>
      first.services.inbox.post({
        folderId: folder.id,
        kind: 'approval',
        urgency: 'high',
        source: 'hook',
        origin: HOOK_APPROVAL_ORIGIN,
        message: 'Bash wants to run make release',
        textAuthor: 'app',
        payload: { toolName: 'Bash', toolInput: { command: 'make release' }, ...(hold ? { hold: { expiresAt: new Date(Date.now() + 60_000).toISOString() } } : {}) },
      }).item.id;
    const held = approval(true);
    const plain = approval(false);
    expect(first.services.inbox.get(held)?.state, 'the held item is open before the restart').toBe('new');
    await first.close();
    app = undefined;
    const second = await start({ dbPath });
    expect(second.services.inbox.get(held), 'the held item of the earlier run answers nothing now').toMatchObject({ state: 'done', resolution: 'superseded' });
    expect(second.services.inbox.get(plain)?.state, 'an approval without a hold stays open').toBe('new');
  });

  it('has ended a summary run and removed its prompt file when the modules are disposed, also for a CLI that ignores SIGTERM', async () => {
    process.env['AGIDE_CLAUDE_BIN'] = FAKE_HOOKS_CLAUDE;
    const home = join(dir, 'home');
    process.env['HOME'] = home;
    const running = await start();
    const { sessionId } = await sessionOfHooksFake(running);
    const marker = join(dir, 'summary-run.pid');
    mkdirSync(join(home, '.claude', 'projects', '-work'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', '-work', `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', message: { content: `FAKE_SUMMARY_HANG ${marker}` } })}\n`);
    let settled: CommandResult | undefined;
    void running.commands.invoke('session_summarize', { sessionId }, ui).then((result) => (settled = result));
    await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker, 'utf8') !== '', 'the CLI run of the summary started').toBe(true), { timeout: 10_000 });
    const pid = Number(readFileSync(marker, 'utf8'));
    const promptFile = join(readFileSync(`${marker}.cwd`, 'utf8'), '..', 'prompt.txt');
    const alive = (): boolean => {
      try {
        return isProcessId(pid) && process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    try {
      expect(existsSync(promptFile), 'the prompt file is there while the run goes on').toBe(true);
      app = undefined;
      await running.close();
      expect(alive(), 'the CLI process has ended before the app exits').toBe(false);
      expect(existsSync(promptFile), 'the prompt file is gone before the app exits').toBe(false);
      await vi.waitFor(() => expect(settled, 'the summary call ends with the module').toBeDefined(), { timeout: 10_000 });
      expect(settled?.ok, 'the stopped run gives no summary').toBe(false);
    } finally {
      if (alive()) signalProcess(pid, 'SIGKILL');
    }
  });

  it('counts the questions of a session towards the post rate of inbox_post, so the posts after a question coalesce one place earlier', async () => {
    const running = await start();
    const folder = await created<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder.id };
    const post = async (index: number) => {
      const result = await running.commands.invoke('inbox_post', { message: `update ${index}` }, agent);
      if (!result.ok) throw new Error(result.error.message);
      return (result.value as { coalesced: boolean }).coalesced;
    };
    expect(await codeOf(running, 'inbox_ask', { question: 'Ship it?', wait: false }, agent), 'the question is asked').toBe('ok');
    for (let index = 1; index < POST_LIMIT; index += 1) expect(await post(index), `post ${index} stays within the rate`).toBe(false);
    expect(await post(POST_LIMIT), 'the post that the question took the place of coalesces').toBe(true);
    expect(await codeOf(running, 'inbox_ask', { question: 'And now?', wait: false }, agent), 'a question past the rate is refused').toBe('limit_reached');
  });
});
