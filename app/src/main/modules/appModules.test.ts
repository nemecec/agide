import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkParity, renderParityMarkdown, type Caller } from '../../core/commands/index';
import type { InMemoryHookEndpoint } from '../../core/hooks/index';
import { AGENT_TEXT_PREFIX } from '../../core/session/index';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/index';
import { startAppModules, type AppModules } from '../appForTests';
import type { SwarmModuleService } from './swarm';

const FAKE_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'session', 'fixtures', 'fake-claude.mjs');
/** The fake CLI of both launch paths: a swarm agent's launch runs the stream-json fake, a PTY launch the session fake. */
const DISPATCH_CLAUDE = join(import.meta.dirname, '..', '..', '..', 'e2e', 'fixtures', 'fake-claude-dispatch.mjs');
const PARITY_DOC = join(import.meta.dirname, '..', '..', '..', '..', 'docs', 'parity.md');

let dir: string;
let work: string;
let app: AppModules | undefined;
const clients: Client[] = [];
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'app-modules-'));
  process.env['AGIDE_CLAUDE_BIN'] = FAKE_CLAUDE;
  work = mkdtempSync(join(tmpdir(), 'session-work-'));
  process.env['AGIDE_SESSION_CWD'] = work;
  process.env['FAKE_CLAUDE_RECORD'] = join(dir, 'launches.jsonl');
});
afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  await app?.close();
  app = undefined;
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

const ui: Caller = { kind: 'ui' };

async function start(options: { dbPath?: string } = {}): Promise<AppModules> {
  app = await startAppModules({ dataDir: dir, ...options });
  return app;
}

async function value<T>(running: AppModules, id: string, input: unknown, caller: Caller = ui): Promise<T> {
  const result = await running.commands.invoke(id, input, caller);
  if (!result.ok) throw new Error(`${id} failed: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

const errorCode = async (running: AppModules, id: string, input: unknown, caller: Caller): Promise<string> => {
  const result = await running.commands.invoke(id, input, caller);
  return result.ok ? 'ok' : result.error.code;
};

/** The number of turns of the session that ended (its `Stop` hooks), counted from the call on. */
const turnsEnded = (running: AppModules, sessionId: string): (() => number) => {
  let ended = 0;
  running.services.sessions.subscribe((event) => {
    if (event.type === 'session.hook' && event.sessionId === sessionId && event.hookEvent === 'Stop') ended += 1;
  });
  return () => ended;
};

const folder = (running: AppModules, title: string, parentId?: string) =>
  value<{ id: string }>(running, 'ui_create_folder', { title, ...(parentId ? { parentId } : {}) });

async function session(running: AppModules, folderId: string) {
  return value<{ sessionId: string; leafId: string }>(running, 'session_create', { folderId });
}

const agent = (sessionId: string, folderId: string): Caller => ({ kind: 'mcp', sessionId, folderId });

async function mcpClient(running: AppModules, sessionId: string): Promise<Client> {
  const { url, headers } = running.services.mcp.configFor(sessionId).mcpServers.app;
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  clients.push(client);
  return client;
}

const statusWith = (running: AppModules, sessionId: string): Promise<number> => {
  const { url, headers } = running.services.mcp.configFor(sessionId).mcpServers.app;
  return fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
};

/** Posts a hook of the session through the app's endpoint, as an http hook of the CLI does, under a new grant of the session. */
function postHook(running: AppModules, sessionId: string, event: string, extra: Record<string, unknown> = {}): Promise<unknown> {
  const endpoint = running.services.hooks as InMemoryHookEndpoint;
  const { token } = endpoint.grant(sessionId);
  return endpoint.receive({ sessionId, token, body: JSON.stringify({ session_id: sessionId, hook_event_name: event, ...extra }) });
}

/** Drops a payload file into the session's hook directory, as the CLI's command hook of `SessionStart` does under every transport. */
function fileHook(sessionId: string, event: string): void {
  const inbox = join(dir, 'session-events', sessionId);
  writeFileSync(join(inbox, `${event}.tmp`), JSON.stringify({ session_id: sessionId, hook_event_name: event }));
  renameSync(join(inbox, `${event}.tmp`), join(inbox, `${event}.json`));
}

/** Starts the app with the real stream-json runtime of the swarm and the fake CLI of both launch paths. */
async function startWithStreamAgents(): Promise<AppModules> {
  process.env['AGIDE_CLAUDE_BIN'] = DISPATCH_CLAUDE;
  process.env['AGIDE_TASK_BASE'] = join(work, 'tasks');
  process.env['FAKE_CLAUDE_STATE'] = join(dir, 'fake-state');
  return start();
}

/** The agent runtime of the swarm module. */
const runtimeOf = (running: AppModules) => (running.services.swarm as SwarmModuleService).runtime;

/** A swarm agent of one stream-json session that starts with `prompt`; its session id and folder. */
async function streamAgent(running: AppModules, prompt: string): Promise<{ sessionId: string; folderId: string }> {
  const { swarmId } = await value<{ swarmId: string }>(running, 'swarm_start', { definition: { version: 1, goal: 'stream target', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt, workspace: 'scratch' }] } });
  const sessionOf = () => running.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.sessionId;
  await expect.poll(sessionOf, { message: 'the agent has a session', timeout: 10_000 }).toBeDefined();
  const sessionId = sessionOf() ?? '';
  const folderId = running.services.sessions.get(sessionId)?.folderId ?? '';
  expect(running.services.sessions.get(sessionId)?.launchPath, 'the agent runs on the stream-json path').toBe('stream-json');
  return { sessionId, folderId };
}

const textOf = (result: unknown): string =>
  ((result as { content?: { text?: string }[] }).content ?? []).map((item) => item.text ?? '').join('');

describe('session launch', () => {
  it('revokes the grant of a session whose launch failed', async () => {
    const running = await start();
    const revoked = vi.spyOn(running.services.mcp, 'revoke');
    const fa = await folder(running, 'A');
    const failed = await errorCode(running, 'session_create', { folderId: fa.id, cwd: join(work, 'missing') }, ui);
    expect(failed, 'launch in a missing directory fails').toBe('failed');
    expect(revoked, 'the grant issued for that launch is revoked').toHaveBeenCalledTimes(1);
  });

  it('refuses a working directory inside the app data and starts without one in a directory of the folder, not the home directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'session-home-'));
    process.env['HOME'] = home;
    delete process.env['AGIDE_SESSION_CWD'];
    try {
      const running = await start();
      const fa = await folder(running, 'A');
      expect(await errorCode(running, 'session_create', { folderId: fa.id, cwd: dir }, ui), 'cwd is the data directory').toBe('invalid_input');
      const created = await session(running, fa.id);
      const cwd = running.services.sessions.get(created.sessionId)?.cwd ?? '';
      expect(cwd, 'a directory of its own below the home directory').toBe(join(home, 'Agide', fa.id));
      expect(cwd === home || join(dir, 'sessions').startsWith(cwd + '/'), 'the working directory does not contain the session files').toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('profile setup', () => {
  it('gives the login terminal an empty directory that holds no session file and lies outside the app root', async () => {
    const running = await start();
    const status = await value<{ loginDirectory: string }>(running, 'profile_setup_status', {});
    expect(status.loginDirectory, 'directory for the login terminal, outside the data directory').toBe(work);
    expect(readdirSync(status.loginDirectory), 'it is empty').toEqual([]);
    expect(statSync(status.loginDirectory).mode & 0o777, 'owner only').toBe(0o700);
  });

  it('reports a login directory that session_create accepts', async () => {
    const running = await start();
    const status = await value<{ loginDirectory: string }>(running, 'profile_setup_status', {});
    const created = await folder(running, 'Claude login');
    const result = await running.commands.invoke('session_create', { folderId: created.id, cwd: status.loginDirectory, title: 'Claude login' }, ui);
    expect(result, 'the session starts in the reported directory').toMatchObject({ ok: true });
  });
});

describe('session module scope', () => {
  it('lets an agent act on sessions in its own folder only', async () => {
    const running = await start();
    const [fa, fb] = [await folder(running, 'A'), await folder(running, 'B')];
    const [sa, sb] = [await session(running, fa.id), await session(running, fb.id)];
    const caller = agent(sa.sessionId, fa.id);

    expect(await errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text: 'x' }, caller), 'send text to a session elsewhere').toBe('out_of_scope');
    expect(await errorCode(running, 'session_get', { sessionId: sb.sessionId }, caller), 'read a session elsewhere').toBe('out_of_scope');
    expect(await errorCode(running, 'session_send_text', { sessionId: sa.sessionId, text: 'x' }, caller), 'send text to the own session').toBe('refused');
    const listed = await value<{ id: string }[]>(running, 'session_list', {}, caller);
    expect(listed.map((s) => s.id), 'sessions an agent lists').toEqual([sa.sessionId]);
    const all = await value<{ id: string }[]>(running, 'session_list', {});
    expect(all.map((s) => s.id).sort(), 'sessions the user lists').toEqual([sa.sessionId, sb.sessionId].sort());
    expect(await errorCode(running, 'session_close', { sessionId: sb.sessionId }, caller), 'session_close is no tool for agents').toBe('not_found');
  });

  it('lets an agent type only plain single-line text behind the agent prefix, never into its own session or a session that waits on a permission dialog, and leaves the user free', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    const status = (sessionId: string) => running.services.sessions.get(sessionId)?.status;
    const output = async (): Promise<string> => (await value<{ data: string }>(running, 'session_read_output', { sessionId: sb.sessionId })).data;
    const send = (text: string, as: Caller = caller) => errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text }, as);
    const turns = turnsEnded(running, sb.sessionId);
    await expect.poll(() => status(sb.sessionId), { message: 'session B is up', timeout: 10_000 }).toBe('idle');

    const char = (code: number) => String.fromCodePoint(code);
    const keys: [string, string][] = [
      ['\x1b[Z', 'Shift+Tab'],
      ['\x1b', 'Esc'],
      ['stop\x03', 'Ctrl+C'],
      ['1\r', 'a key and Enter'],
      ['\tmore', 'a tab'],
      ['first\nsecond', 'a newline'],
      ['x\x7f', 'DEL'],
      [`${char(0x9b)}1;2D`, 'a C1 control sequence introducer'],
      [`${char(0x202e)}sdrawkcab`, 'a bidirectional override'],
      [`${char(0x2066)}isolate${char(0x2069)}`, 'a bidirectional isolate'],
      [`mark${char(0x200f)}`, 'a right-to-left mark'],
      [`zero${char(0x200b)}width`, 'a zero width space'],
      [`tag${char(0xe0041)}`, 'a tag character'],
      [`para${char(0x2029)}graph`, 'a paragraph separator'],
    ];
    for (const [text, what] of keys) expect(await send(text), `an agent text with ${what} is refused`).toBe('refused');
    expect(await send('x'.repeat(8001)), 'an agent text over the limit').toBe('invalid_input');
    expect(await errorCode(running, 'session_send_text', { sessionId: sa.sessionId, text: 'plain' }, caller), 'plain text into the own session is refused').toBe('refused');
    expect(await send('hello from A'), 'plain text into another session of the folder is typed').toBe('ok');
    await expect.poll(output, { message: 'the plain text reached session B behind the prefix', timeout: 10_000 }).toContain(`echo: ${AGENT_TEXT_PREFIX}hello from A`);
    expect(await output(), 'no refused text reached the terminal').not.toMatch(/sdrawkcab|isolate|more|second|stop|width|graph/);
    await expect.poll(turns, { message: 'the turn of the agent text ended', timeout: 10_000 }).toBe(1);
    expect(await send('one\ntwo', ui), 'the user types a multi-line prompt').toBe('ok');
    await expect.poll(output, { message: 'the user\'s paste reached session B without the prefix', timeout: 10_000 }).toMatch(/echo: one\r?\ntwo/);

    running.services.sessions.sendText(sb.sessionId, '/perm');
    await expect.poll(() => status(sb.sessionId), { message: 'session B shows its permission dialog', timeout: 10_000 }).toBe('waiting');
    expect(await send('y'), 'an agent cannot type into a session that waits on a dialog').toBe('refused');
    expect(await output(), 'the dialog is still open').not.toContain('allowed');
    running.services.sessions.write(sb.sessionId, 'y\r');
    await expect.poll(output, { message: 'the user answered the dialog in the terminal', timeout: 10_000 }).toContain('allowed');
    expect(await send('after the dialog', ui), 'the user types the next prompt').toBe('ok');
    await expect.poll(turns, { message: 'the turns of the paste and after the dialog ended', timeout: 10_000 }).toBe(3);
    await expect.poll(() => status(sb.sessionId), { message: 'session B is idle again', timeout: 10_000 }).toBe('idle');
    expect(await send('agent again'), 'an agent types again once the dialog is gone').toBe('ok');
    await expect.poll(output, { message: 'the agent text after the dialog', timeout: 10_000 }).toContain(`echo: ${AGENT_TEXT_PREFIX}agent again`);
  });

  it('types an agent\'s slash command, shell line or memory line as plain prompt text behind the prefix', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    const status = () => running.services.sessions.get(sb.sessionId)?.status;
    const output = async (): Promise<string> => (await value<{ data: string }>(running, 'session_read_output', { sessionId: sb.sessionId })).data;
    const turns = turnsEnded(running, sb.sessionId);
    await expect.poll(status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');
    for (const [index, text] of ['/exit', '!touch made-by-agent', '# remember this'].entries()) {
      expect(await errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text }, caller), `${text} is typed`).toBe('ok');
      await expect.poll(output, { message: `${text} reached session B as a prompt`, timeout: 10_000 }).toContain(`echo: ${AGENT_TEXT_PREFIX}${text}`);
      await expect.poll(turns, { message: `the turn of ${text} ended`, timeout: 10_000 }).toBe(index + 1);
      await expect.poll(status, { message: `session B is idle after ${text}`, timeout: 10_000 }).toBe('idle');
    }
    expect(status(), 'the /exit of the agent did not end session B').toBe('idle');
  });

  it('does not let an agent answer a dialog that its own earlier text opened: the sequence of the review', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    const output = async (): Promise<string> => (await value<{ data: string }>(running, 'session_read_output', { sessionId: sb.sessionId })).data;
    await expect.poll(() => running.services.sessions.get(sb.sessionId)?.status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');
    const first = await running.commands.invoke('session_send_text', { sessionId: sb.sessionId, text: '/perm' }, caller);
    const second = await running.commands.invoke('session_send_text', { sessionId: sb.sessionId, text: 'y' }, caller);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await output(), `no dialog was answered (second call: ${JSON.stringify(second)})`).not.toContain('allowed');
    expect(running.services.sessions.get(sb.sessionId)?.status, 'session B waits on no dialog').not.toBe('waiting');
    expect(first, 'the first text is typed').toMatchObject({ ok: true });
    await expect.poll(output, { message: 'the first text reached session B as a prompt', timeout: 10_000 }).toContain(`echo: ${AGENT_TEXT_PREFIX}/perm`);
  });

  it('refuses a second agent text while the first is on its way to the target, and says why', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    await expect.poll(() => running.services.sessions.get(sb.sessionId)?.status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');
    const results = await Promise.all(['one', 'two'].map((text) => running.commands.invoke('session_send_text', { sessionId: sb.sessionId, text }, caller)));
    expect(results.filter((result) => result.ok), 'one of the two texts is typed').toHaveLength(1);
    const refused = results.find((result) => !result.ok);
    expect(refused?.ok === false && refused.error, 'the other is refused with the reason').toMatchObject({ code: 'refused', message: expect.stringMatching(/^the text was not sent: earlier text/) });
  });

  it('refuses an agent\'s text while a permission request of the target waits for the user, whatever the status says', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    await expect.poll(() => running.services.sessions.get(sb.sessionId)?.status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');
    const send = () => errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text: 'plain' }, caller);
    for (const [kind, origin] of [['approval', 'hook:PermissionRequest'], ['approval', 'hook:Notification:permission_prompt'], ['input', 'hooks:terminal_dialog']] as const) {
      const { item } = running.services.inbox.post({ folderId: fa.id, kind, source: 'hook', origin, sessionId: sb.sessionId, message: 'A dialog waits', textAuthor: 'app', ...(origin === 'hooks:terminal_dialog' ? { dedupeKey: `hooks:terminal_dialog:${sb.sessionId}` } : {}) });
      expect(running.services.sessions.get(sb.sessionId)?.status, `session B still reads idle with an open ${origin} item`).toBe('idle');
      expect(await send(), `an open ${origin} item refuses the agent`).toBe('refused');
      running.services.inbox.resolve(item.id, 'superseded');
    }
    expect(await send(), 'with no open request the agent types').toBe('ok');
  });

  it('refuses an agent\'s text while a subagent of the target runs, also after the main loop ended its turn with the subagent\'s dialog open', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    const status = () => running.services.sessions.get(sb.sessionId)?.status;
    const output = async (): Promise<string> => (await value<{ data: string }>(running, 'session_read_output', { sessionId: sb.sessionId })).data;
    const openApprovals = () => running.services.inbox.list({ sessionId: sb.sessionId, states: ['new', 'seen', 'snoozed'], kinds: ['approval'] });
    const turns = turnsEnded(running, sb.sessionId);
    await expect.poll(status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');

    running.services.sessions.sendText(sb.sessionId, '/bgperm');
    await expect.poll(status, { message: 'the dialog of the background agent shows', timeout: 10_000 }).toBe('waiting');
    running.services.sessions.write(sb.sessionId, '/mainstop\r');
    await expect.poll(turns, { message: 'the main loop ended its turn', timeout: 10_000 }).toBe(1);
    await expect.poll(status, { message: 'session B reads idle', timeout: 10_000 }).toBe('idle');
    await expect.poll(openApprovals, { message: 'the Stop resolved the approval item', timeout: 10_000 }).toEqual([]);
    expect(await output(), 'the dialog still shows in the terminal').not.toContain('allowed');

    const refused = await running.commands.invoke('session_send_text', { sessionId: sb.sessionId, text: 'hello' }, caller);
    expect(refused.ok === false && refused.error, 'the agent text is refused, and the reason names the subagent').toMatchObject({ code: 'refused', message: expect.stringMatching(/subagent of the session/) });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await output(), 'no Enter reached the dialog').not.toContain('allowed');
    expect(await output(), 'nothing of the agent text was typed').not.toContain(AGENT_TEXT_PREFIX);

    running.services.sessions.write(sb.sessionId, 'y\r');
    await expect.poll(output, { message: 'the user answered the dialog in the terminal', timeout: 10_000 }).toContain('allowed');
    await expect
      .poll(() => errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text: 'after the subagent' }, caller), { message: 'the agent types once the subagent stopped', timeout: 10_000 })
      .toBe('ok');
    await expect.poll(output, { message: 'the agent text after the subagent', timeout: 10_000 }).toContain(`echo: ${AGENT_TEXT_PREFIX}after the subagent`);
  });

  it('checks the target again just before the text and before the Enter', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    const status = () => running.services.sessions.get(sb.sessionId)?.status;
    await expect.poll(status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');
    const typed = vi.spyOn(running.services.sessions, 'sendText');
    expect(await errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text: 'plain' }, caller), 'the agent text is typed').toBe('ok');
    const guard = typed.mock.calls[0]?.[2];
    expect(guard, 'the agent text goes with a guard').toBeTypeOf('function');
    await expect.poll(status, { message: 'the turn ended', timeout: 10_000 }).toBe('idle');
    expect(guard?.(), 'the guard lets an idle target through').toBeUndefined();
    running.services.sessions.sendText(sb.sessionId, '/perm');
    await expect.poll(status, { message: 'session B shows its permission dialog', timeout: 10_000 }).toBe('waiting');
    expect(guard?.(), 'the guard reads the status again').toMatch(/permission request/);
    typed.mockRestore();
  });

  it('writes no Enter when a subagent of the target starts between the gate and the Enter', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const [sa, sb] = [await session(running, fa.id), await session(running, fa.id)];
    const caller = agent(sa.sessionId, fa.id);
    const output = async (): Promise<string> => (await value<{ data: string }>(running, 'session_read_output', { sessionId: sb.sessionId })).data;
    await expect.poll(() => running.services.sessions.get(sb.sessionId)?.status, { message: 'session B is up', timeout: 10_000 }).toBe('idle');
    const sessions = running.services.sessions;
    const typeText = sessions.sendText.bind(sessions);
    let checks = 0;
    const typed = vi.spyOn(sessions, 'sendText').mockImplementationOnce((id, text, guard) =>
      typeText(id, text, () => {
        const reason = guard?.();
        checks += 1;
        // The gate and the check before the text passed: a subagent of the target starts while the text waits for its Enter.
        if (checks === 1) void postHook(running, sb.sessionId, 'SubagentStart', { agent_id: 'late', agent_type: 'general-purpose' });
        return reason;
      }),
    );
    const result = await running.commands.invoke('session_send_text', { sessionId: sb.sessionId, text: 'plain' }, caller);
    typed.mockRestore();
    expect(checks, 'the guard was asked before the text and before the Enter').toBe(2);
    expect(result.ok === false && result.error, 'the text was typed, and the Enter refused for the subagent').toMatchObject({ code: 'refused', message: expect.stringMatching(/^the text was typed but not submitted: a subagent of the session/) });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await output(), 'no Enter submitted the text').not.toContain(`echo: ${AGENT_TEXT_PREFIX}`);
  });

  it('lets an agent type into a stream-json session while a subagent of it runs: no Enter reaches a dialog there', async () => {
    const running = await startWithStreamAgents();
    const target = await streamAgent(running, '/sleep 60000');
    const caller = agent('caller-session', target.folderId);
    fileHook(target.sessionId, 'SessionStart');
    await expect.poll(() => running.services.sessions.get(target.sessionId)?.status, { message: 'the stream-json session reads idle', timeout: 10_000 }).toBe('idle');
    await postHook(running, target.sessionId, 'SubagentStart', { agent_id: 'b1', agent_type: 'general-purpose' });
    expect((running.services.sessions as unknown as { subagentRunning(id: string): boolean }).subagentRunning(target.sessionId), 'a subagent of the session runs').toBe(true);
    const sent = vi.spyOn(runtimeOf(running), 'send');
    const result = await running.commands.invoke('session_send_text', { sessionId: target.sessionId, text: 'from a sibling' }, caller);
    expect(result, 'the agent text is accepted').toEqual({ ok: true, value: { sent: true } });
    expect(sent, 'the runtime got the line as a user message').toHaveBeenCalledWith(target.sessionId, `${AGENT_TEXT_PREFIX}from a sibling`);
  });

  it('gives the user the error when the stream-json process of the target takes no more input', async () => {
    process.env['FAKE_CLAUDE_IGNORE_STDIN_CLOSE'] = '1';
    const running = await startWithStreamAgents();
    const target = await streamAgent(running, 'hello');
    const runtime = runtimeOf(running);
    await expect.poll(() => runtime.isBusy(target.sessionId), { message: 'the first turn ended, and the swarm closed the input of its process', timeout: 10_000 }).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runtime.isLive(target.sessionId), 'the process still runs').toBe(true);
    expect(running.services.sessions.get(target.sessionId)?.status, 'the session has not exited').not.toBe('exited');
    const result = await running.commands.invoke('session_send_text', { sessionId: target.sessionId, text: 'one more' }, ui);
    expect(result.ok === false && result.error, 'the user gets the error of the write').toMatchObject({ code: 'failed', message: expect.stringMatching(/takes no more input/) });
  });

  it('does not let an agent create a claude-session leaf', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const sa = await session(running, fa.id);
    const client = await mcpClient(running, sa.sessionId);
    const result = await client.callTool({ name: 'ui_create_leaf', arguments: { title: 'x', surfaceType: 'claude-session', surfaceId: 'anything' } });
    expect(result.isError, 'the forged leaf is refused').toBe(true);
    expect(textOf(result), 'the refusal says what is allowed').toContain('invalid_input');
  });

  it('ignores a second leaf that names a session: it cannot move, rescope or close that session', async () => {
    const running = await start();
    const [fa, fb] = [await folder(running, 'A'), await folder(running, 'B')];
    const sub = await folder(running, 'sub', fa.id);
    const [sa, sb] = [await session(running, fa.id), await session(running, fb.id)];
    const forged = await value<{ id: string }>(running, 'ui_create_leaf', { title: 'forged', surfaceType: 'claude-session', surfaceId: sb.sessionId, parentId: fa.id });

    await value(running, 'ui_move_node', { nodeId: forged.id, parentId: sub.id });
    expect(running.services.sessions.get(sb.sessionId)?.folderId, 'folder of the session after its forged leaf moved').toBe(fb.id);
    expect(await errorCode(running, 'session_send_text', { sessionId: sb.sessionId, text: 'x' }, agent(sa.sessionId, fa.id)), 'agent A still cannot reach session B').toBe('out_of_scope');

    await value(running, 'ui_remove_node', { nodeId: forged.id });
    expect(running.services.sessions.get(sb.sessionId)?.status, 'session B after its forged leaf was removed').not.toBe('exited');
    expect(running.services.sessions.get(sb.sessionId), 'session B still exists').toBeDefined();
  });

  it('follows the real leaf: moving it rescopes the grant, removing it closes the session', async () => {
    const running = await start();
    const [fa, fc] = [await folder(running, 'A'), await folder(running, 'C')];
    const sa = await session(running, fa.id);
    await value(running, 'ui_move_node', { nodeId: sa.leafId, parentId: fc.id });
    expect(running.services.sessions.get(sa.sessionId)?.folderId, 'session folder after the move').toBe(fc.id);
    const client = await mcpClient(running, sa.sessionId);
    const nodes = (JSON.parse(textOf(await client.callTool({ name: 'ui_list_tree', arguments: {} }))) as { nodes: { id: string }[] }).nodes;
    expect(nodes.map((n) => n.id), 'the grant now shows the new folder').toEqual([fc.id, sa.leafId]);

    await value(running, 'ui_remove_node', { nodeId: sa.leafId });
    await expect.poll(() => running.services.sessions.get(sa.sessionId), { message: 'session after its leaf was removed', timeout: 10_000 }).toBeUndefined();
  });

  it('revokes the grant when the leaf moves to the top level', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const sa = await session(running, fa.id);
    expect(await statusWith(running, sa.sessionId), 'grant before the move').not.toBe(401);
    await value(running, 'ui_move_node', { nodeId: sa.leafId, parentId: null });
    expect(() => running.services.mcp.configFor(sa.sessionId), 'no grant after the move to the top level').toThrow();
  });

  it('revokes the grant when the session closes and when its process exits', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    const sa = await session(running, fa.id);
    const config = running.services.mcp.configFor(sa.sessionId).mcpServers.app;
    await value(running, 'session_close', { sessionId: sa.sessionId });
    const status = await fetch(config.url, { method: 'POST', headers: { ...config.headers, 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
    expect(status, 'old token after close').toBe(401);

    const sb = await session(running, fa.id);
    running.services.sessions.sendText(sb.sessionId, '/exit');
    await expect.poll(() => running.services.sessions.get(sb.sessionId)?.status, { message: 'status after /exit', timeout: 10_000 }).toBe('exited');
    expect(() => running.services.mcp.configFor(sb.sessionId), 'grant after the process exited').toThrow();
  });

  it('closes a persisted session whose leaf is gone at startup', async () => {
    const dbPath = join(dir, 'app.db');
    const first = await start({ dbPath });
    const fa = await folder(first, 'A');
    const sa = await session(first, fa.id);
    await first.close();
    app = undefined;
    const db = openStore(dbPath);
    new SqliteTreeService(db).remove(sa.leafId);
    db.close();

    const second = await start({ dbPath });
    expect(second.services.sessions.list(), 'sessions after a restart without the leaf').toEqual([]);
  });

  it('refuses bypassPermissions on the local provider, with and without a confirmation', async () => {
    const running = await start();
    const fa = await folder(running, 'A');
    expect(await errorCode(running, 'session_create', { folderId: fa.id, permissionMode: 'bypassPermissions' }, ui), 'bypass without confirmation').toBe('invalid_input');
    expect(await errorCode(running, 'session_create', { folderId: fa.id, permissionMode: 'bypassPermissions', confirmBypassPermissions: true }, ui), 'bypass with confirmation on local').toBe('invalid_input');
  });
});

describe('UI and MCP parity of the app registry', () => {
  it('has no UI-bound command without a tool, and docs/parity.md is current', async () => {
    const running = await start();
    const parent = await folder(running, 'parity');
    const grant = running.services.mcp.grant('parity', parent.id);
    const client = new Client({ name: 'parity', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
    clients.push(client);
    const setTools: Record<string, string[]> = {};
    for (const set of ['worker', 'reviewer'] as const) {
      const setGrant = running.services.mcp.grant(`parity-${set}`, parent.id);
      running.services.mcp.declareToolSet(`parity-${set}`, set);
      const setClient = new Client({ name: `parity-${set}`, version: '0' });
      await setClient.connect(new StreamableHTTPClientTransport(new URL(setGrant.url), { requestInit: { headers: { Authorization: `Bearer ${setGrant.token}` } } }));
      clients.push(setClient);
      setTools[set] = (await setClient.listTools()).tools.map((tool) => tool.name);
    }
    const report = checkParity(running.commands.list(), (await client.listTools()).tools.map((tool) => tool.name), setTools);
    expect(report.rows.find((row) => row.id === 'report_review')?.sets, 'report_review is listed to reviewers only').toEqual(['reviewer']);
    expect(report.rows.find((row) => row.id === 'report_outcome')?.sets, 'report_outcome is listed to worktree agents only').toEqual(['worker']);

    expect(report.missing, 'UI-bound commands that agents cannot call').toEqual([]);
    expect(report.rows.map((row) => row.id), 'the registry includes the session and surface type commands').toEqual(
      expect.arrayContaining(['session_create', 'session_send_text', 'ui_list_surface_types', 'ui_create_folder']),
    );
    expect(report.rows.find((row) => row.id === 'session_create')?.exempt, 'session_create states why it is no tool').toBeTruthy();
    if (existsSync(PARITY_DOC)) {
      expect(readFileSync(PARITY_DOC, 'utf8'), 'docs/parity.md is out of date; run pnpm parity').toBe(renderParityMarkdown(report));
    }
  });
});

