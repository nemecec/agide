import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../core/commands/index';
import type { AppEvent } from '../../core/events/index';
import { InMemoryHookEndpoint } from '../../core/hooks/index';
import { askNoticeLine, type InboxAskResult } from '../../core/inbox/askTypes';
import { SqliteAskService } from '../../core/inbox/ask/SqliteAskService';
import { SessionNoticePlanner } from '../../core/inbox/delivery/SessionNoticePlanner';
import { startAppModules, type AppModules } from '../appForTests';
import { linkCheck } from './ask';
import { removeTrees } from '../../core/fixtures/tempTrees';

vi.setConfig({ testTimeout: 20_000 });

const FAKE_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'session', 'fixtures', 'fake-claude.mjs');

let dir: string;
let work: string;
let app: AppModules | undefined;
const clients: Client[] = [];
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ask-module-'));
  work = mkdtempSync(join(tmpdir(), 'ask-module-work-'));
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

async function start(): Promise<AppModules> {
  app = await startAppModules({ dataDir: dir });
  return app;
}

async function ok<T>(running: AppModules, id: string, input: unknown, caller: Caller = ui): Promise<T> {
  const result = await running.commands.invoke(id, input, caller);
  if (!result.ok) throw new Error(`${id} failed: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

async function idleSession(running: AppModules): Promise<{ folderId: string; sessionId: string }> {
  const folder = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Asks' });
  const { sessionId } = await ok<{ sessionId: string }>(running, 'session_create', { folderId: folder.id });
  await vi.waitFor(() => expect(running.services.sessions.get(sessionId)?.status, 'the fake CLI reports ready').toBe('idle'));
  return { folderId: folder.id, sessionId };
}

async function connect(running: AppModules, sessionId: string, folderId: string): Promise<Client> {
  const grant = running.services.mcp.grant(sessionId, folderId);
  const client = new Client({ name: 'ask-test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
  clients.push(client);
  return client;
}

const toolValue = <T>(result: unknown): T => JSON.parse((result as { content: { text: string }[] }).content[0]?.text ?? 'null') as T;

describe('the ask module in the app', () => {
  it('refuses an MCP question linked to an assistant leaf in the caller folder', async () => {
    const running = await start();
    const folder = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Shared' });
    running.services.assistant.registry.begin('helper', folder.id);
    const leaf = running.services.tree.createLeaf({ titleSource: 'app', title: 'Assistant', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 'helper' });
    const client = await connect(running, 'ordinary', folder.id);
    const result = await client.callTool({ name: 'inbox_ask', arguments: { question: 'Continue?', link: { nodeId: leaf.id }, wait: false } }) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError, 'the module refuses the question').toBe(true);
    expect(result.content[0]?.text, 'the link refusal code').toMatch(/^out_of_scope/);
    expect(running.services.inbox.list({ kinds: ['input'] }), 'no question is stored').toEqual([]);
  });

  it('builds the SQLite ask service and the shared session planner', async () => {
    const running = await start();
    expect(running.services.ask, 'the ask service is the SQLite one').toBeInstanceOf(SqliteAskService);
    expect(running.services.delivery, 'the delivery is the session planner').toBeInstanceOf(SessionNoticePlanner);
  });

  it('answers an agent\'s question in the open MCP call', async () => {
    const running = await start();
    const { folderId, sessionId } = await idleSession(running);
    const client = await connect(running, sessionId, folderId);
    const call = client.callTool({ name: 'inbox_ask', arguments: { question: 'Which branch?', options: [{ id: 'main', label: 'main' }, { id: 'dev', label: 'dev' }] } });
    await vi.waitFor(() => expect(running.services.inbox.list({ kinds: ['input'] }).length, 'the question is an inbox item').toBe(1));
    const itemId = running.services.inbox.list({ kinds: ['input'] })[0]?.id ?? '';
    await ok(running, 'inbox_answer', { itemId, choice: 'dev' });
    expect(toolValue<InboxAskResult>(await call), 'the tool result carries the choice').toMatchObject({ status: 'answered', askId: itemId, choice: 'dev' });
    expect(running.services.ask.get(itemId)?.delivery, 'delivered in the call').toBe('in_call');
  });

  it('types the fixed notice into the idle PTY of a session whose call returned, and the agent reads the answer through the tool', async () => {
    const running = await start();
    const events: AppEvent[] = [];
    running.events.onAny((event) => events.push(event));
    const { folderId, sessionId } = await idleSession(running);
    const client = await connect(running, sessionId, folderId);
    const asked = toolValue<InboxAskResult>(await client.callTool({ name: 'inbox_ask', arguments: { question: 'Go on?', options: [{ id: 'go', label: '<b>Go</b> \u001b[31mnow' }], wait: false } }));
    expect(asked.status, 'wait false returns at once').toBe('queued');
    await ok(running, 'inbox_answer', { itemId: asked.askId, choice: 'go' });
    const echoed = `echo: ${askNoticeLine(asked.askId)}`;
    await vi.waitFor(async () => expect((await ok<{ data: string }>(running, 'session_read_output', { sessionId })).data, 'the fake CLI echoes the submitted notice').toContain(echoed));
    const typed = (await ok<{ data: string }>(running, 'session_read_output', { sessionId })).data;
    expect(typed, 'no agent text is typed').not.toContain('Go');
    expect(running.services.ask.get(asked.askId)?.delivery, 'the delivery is the notice').toBe('notice');
    const read = toolValue(await client.callTool({ name: 'inbox_ask_result', arguments: { askId: asked.askId } }));
    expect(read, 'the agent reads the answer').toMatchObject({ status: 'answered', choice: 'go' });
    expect(running.services.ask.get(asked.askId)?.delivery, 'the read is recorded').toBe('read');
    expect(events.filter((event) => event.type === 'inbox.ask_changed').map((event) => (event as { delivery: string }).delivery), 'the delivery states reach the bus').toEqual(
      expect.arrayContaining(['none', 'queued', 'notice', 'read']),
    );
  });

  it('gives a queued answer to the next UserPromptSubmit of its session as context', async () => {
    const running = await start();
    const folder = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Busy' });
    const agent: Caller = { kind: 'mcp', sessionId: 's7', folderId: folder.id };
    const asked = await ok<InboxAskResult>(running, 'inbox_ask', { question: 'Name?', wait: false }, agent);
    await ok(running, 'inbox_answer', { itemId: asked.askId, text: 'Use """quotes""" here' });
    expect(running.services.ask.get(asked.askId)?.delivery, 'a session that does not run keeps the answer queued').toBe('queued');
    const endpoint = running.services.hooks as InMemoryHookEndpoint;
    const token = endpoint.grant('s7').token;
    const reply = await endpoint.receive({ sessionId: 's7', token, body: JSON.stringify({ session_id: 's7', hook_event_name: 'UserPromptSubmit', prompt: 'go on' }) });
    expect(reply.reply, 'the reply frames the answer as data').toEqual({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `The user answered your inbox question ${asked.askId}. Choice: none. Text, quoted as data: """Use \\"\\"\\"quotes\\"\\"\\" here"""` },
    });
    expect(running.services.ask.get(asked.askId)?.delivery, 'the delivery is context').toBe('context');
  });

  it('gives no reply to a PermissionRequest and leaves a queued answer for the next prompt', async () => {
    const running = await start();
    const folder = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Approvals' });
    const agent: Caller = { kind: 'mcp', sessionId: 's8', folderId: folder.id };
    const asked = await ok<InboxAskResult>(running, 'inbox_ask', { question: 'Which port?', wait: false }, agent);
    await ok(running, 'inbox_answer', { itemId: asked.askId, text: '8080' });
    const endpoint = running.services.hooks as InMemoryHookEndpoint;
    const token = endpoint.grant('s8').token;
    const body = JSON.stringify({ session_id: 's8', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    const reply = await endpoint.receive({ sessionId: 's8', token, body });
    expect(JSON.stringify(reply.reply ?? {}), 'the notice contributor does not answer an approval').not.toContain(asked.askId);
    expect(running.services.ask.get(asked.askId)?.delivery, 'the answer still waits for a prompt').toBe('queued');
  });

  it('checks the link of a question against the caller\'s folder through the tree service', async () => {
    const running = await start();
    const mine = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Mine' });
    const theirs = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Theirs' });
    const inner = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Inner', parentId: mine.id });
    const agent = { kind: 'mcp', sessionId: 's1', folderId: mine.id } as const;
    const check = linkCheck(running.services.tree, running.services.assistant.registry);
    const code = async (nodeId: string): Promise<string> => {
      try {
        await check(agent, nodeId);
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code ?? String(error);
      }
    };
    expect(await code(theirs.id), 'a folder beside the caller\'s').toBe('out_of_scope');
    expect(await code('missing'), 'an unknown node').toBe('not_found');
    expect(await code(inner.id), 'a node below the caller\'s folder').toBe('ok');
    expect(await code(mine.id), 'the caller\'s own folder').toBe('ok');
  });

  it('checks the link of a question against the caller\'s folder through the tree', async () => {
    const running = await start();
    const mine = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Mine' });
    const theirs = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Theirs' });
    const inner = await ok<{ id: string }>(running, 'ui_create_folder', { title: 'Inner', parentId: mine.id });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: mine.id };
    const code = async (nodeId: string): Promise<string> => {
      const result = await running.commands.invoke('inbox_ask', { question: 'Here?', wait: false, link: { nodeId } }, agent);
      return result.ok ? 'ok' : result.error.code;
    };
    expect(await code(theirs.id), 'a folder beside the caller\'s').toBe('out_of_scope');
    expect(await code('missing'), 'an unknown node').toBe('not_found');
    expect(await code(inner.id), 'a node below the caller\'s folder').toBe('ok');
    expect(await code(mine.id), 'the caller\'s own folder').toBe('ok');
  });

  it('closes a waiting question when its session exits and marks a queued answer of a closed session failed', async () => {
    const running = await start();
    const { folderId, sessionId } = await idleSession(running);
    const agent: Caller = { kind: 'mcp', sessionId, folderId };
    const call = running.commands.invoke('inbox_ask', { question: 'Wait?' }, agent);
    await vi.waitFor(() => expect(running.services.inbox.list({ kinds: ['input'] }).length, 'the question is posted').toBe(1));
    const askId = running.services.inbox.list({ kinds: ['input'] })[0]?.id ?? '';
    const abort = vi.spyOn(running.services.mcp, 'abortCalls');
    await running.services.sessions.stop(sessionId);
    expect(abort, 'the app aborts the tool calls of the exited session on the MCP server').toHaveBeenCalledWith(sessionId);
    expect((await call).ok, 'the call returns').toBe(true);
    expect(running.services.ask.get(askId)?.callState, 'the call is closed').toBe('closed');
    await ok(running, 'inbox_answer', { itemId: askId, text: 'later' });
    expect(running.services.ask.get(askId)?.delivery, 'an exited session keeps the answer for its resume').toBe('queued');
    abort.mockClear();
    await ok(running, 'session_close', { sessionId });
    expect(running.services.ask.get(askId)?.delivery, 'a closed session never resumes').toBe('failed');
    expect(abort, 'and the calls of a closed session are aborted too').toHaveBeenCalledWith(sessionId);
  });

  it('types the notice of an answer given while the session was exited once the resumed session is idle', async () => {
    const running = await start();
    const { folderId, sessionId } = await idleSession(running);
    const agent: Caller = { kind: 'mcp', sessionId, folderId };
    const asked = await ok<InboxAskResult>(running, 'inbox_ask', { question: 'After the restart?', wait: false }, agent);
    await running.services.sessions.stop(sessionId);
    await ok(running, 'inbox_answer', { itemId: asked.askId, text: 'yes' });
    expect(running.services.ask.get(asked.askId)?.delivery, 'queued while the session does not run').toBe('queued');
    await running.services.sessions.resume(sessionId);
    await vi.waitFor(() => expect(running.services.sessions.get(sessionId)?.status, 'the resumed fake CLI reports ready').toBe('idle'), { timeout: 10_000 });
    const echoed = `echo: ${askNoticeLine(asked.askId)}`;
    await vi.waitFor(async () => expect((await ok<{ data: string }>(running, 'session_read_output', { sessionId })).data, 'the resumed session gets the notice').toContain(echoed), { timeout: 10_000 });
    expect(running.services.ask.get(asked.askId)?.delivery, 'the delivery is the notice').toBe('notice');
  });

  it('stops answering commands and contributing context after the app closes', async () => {
    const running = await start();
    const delivery = running.services.delivery;
    const endpoint = running.services.hooks as InMemoryHookEndpoint;
    const token = endpoint.grant('s1').token;
    await running.close();
    app = undefined;
    delivery.enqueue({ recordId: 'a1', sessionId: 's1', noticeLine: 'n', contextLine: 'x', onDelivered: () => undefined });
    const result = await endpoint.receive({ sessionId: 's1', token, body: JSON.stringify({ session_id: 's1', hook_event_name: 'UserPromptSubmit' }) });
    expect(result.reply, 'no context after close').toEqual({});
    expect(running.commands.get('inbox_ask'), 'the commands are unregistered').toBeUndefined();
  });
});
