import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTrees } from '../fixtures/tempTrees';

vi.setConfig({ testTimeout: 20_000 });

const APP = join(import.meta.dirname, '..', '..', '..');

/**
 * The stand-ins of the claude CLI that the e2e specs and the visual check run. With `http` the default transport
 * (0043 section 4.1), `--settings` is the path of the session's settings file and every event but `SessionStart` and
 * `SessionEnd` is an `http` entry, which the stand-in must post as the CLI does.
 */
const FAKES = [
  { name: 'e2e/fixtures/fake-claude-m3.mjs', prompt: 'hello', permission: undefined },
  { name: 'scripts/lib/visual/fakeClaude.mjs', prompt: 'hello', permission: '/hook PermissionRequest {"tool_name":"Bash"}' },
  { name: 'src/core/agents/fixtures/fake-claude-agents.mjs', prompt: '/agent a1 Read the files', permission: '/perm Bash' },
] as const;

const EVENTS_AFTER_PROMPT: Readonly<Record<(typeof FAKES)[number]['name'], readonly string[]>> = {
  'e2e/fixtures/fake-claude-m3.mjs': ['UserPromptSubmit', 'Stop'],
  'scripts/lib/visual/fakeClaude.mjs': ['UserPromptSubmit', 'Stop'],
  'src/core/agents/fixtures/fake-claude-agents.mjs': ['PreToolUse', 'SubagentStart', 'PostToolUse'],
};

interface Received {
  readonly event: string;
  readonly arrivedAt: number;
  answeredAt?: number;
  readonly path: string;
  readonly authorization?: string;
  readonly sessionId: string;
}

let dir: string;
let received: Received[];
let held: ServerResponse[];
/** The event whose answer the receiver delays, as the app delays `UserPromptSubmit` for its reply contributors. */
let slowEvent: string | undefined;
let close: () => Promise<void>;
let url: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fake-claude-http-'));
  received = [];
  held = [];
  slowEvent = undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { hook_event_name: string; session_id: string };
      const entry: Received = { event: body.hook_event_name, arrivedAt: Date.now(), path: req.url ?? '', sessionId: body.session_id, ...(req.headers.authorization === undefined ? {} : { authorization: req.headers.authorization }) };
      received.push(entry);
      const answer = (): void => {
        entry.answeredAt = Date.now();
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      };
      // The app holds a PermissionRequest until the user answers; the stand-in must go on meanwhile.
      if (body.hook_event_name === 'PermissionRequest') held.push(res);
      else if (body.hook_event_name === slowEvent) setTimeout(answer, 200);
      else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/s1`;
  close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
});

afterEach(async () => {
  try {
    for (const res of held) res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    await close();
  } finally {
    removeTrees(dir);
  }
});

const token = createHash('sha256').update('fake-claude-http-hooks').digest('hex');
const HTTP_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'Notification'];

/** The settings as the app writes them under `http`: command hooks for SessionStart and SessionEnd, `http` entries for the rest. */
function settings(): object {
  const marker = join(dir, 'session-start.json');
  const hooks: Record<string, unknown> = Object.fromEntries(
    HTTP_EVENTS.map((event) => [event, [{ hooks: [{ type: 'http', url, headers: { Authorization: `Bearer ${token}` }, timeout: event === 'PermissionRequest' ? 960 : 30 }] }]]),
  );
  hooks['SessionStart'] = [{ hooks: [{ type: 'command', command: `cat > '${marker}'` }] }];
  return { hooks, statusLine: { type: 'command', command: 'true' } };
}

/** Runs the stand-in with the settings, types the lines, waits for the events, then ends its input so it exits by itself. */
async function run(fake: string, settingsArg: string, lines: readonly string[], until: (events: readonly string[]) => boolean): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(process.execPath, [join(APP, fake), '--session-id', 's1', '--permission-mode', 'default', '--settings', settingsArg], {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, FAKE_CLAUDE_ROOT: dir, FAKE_CLAUDE_RECORD: join(dir, 'launches.jsonl'), CLAUDE_CONFIG_DIR: dir },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (data: Buffer) => (stderr += data.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  await vi.waitFor(() => expect(existsSync(join(dir, 'session-start.json')) || child.exitCode !== null, 'the SessionStart command hook ran').toBe(true));
  for (const line of lines) child.stdin.write(`${line}\r`);
  await vi.waitFor(() => expect(until(received.map((entry) => entry.event)), `the events arrived (stderr: ${stderr.slice(0, 300)})`).toBe(true), { timeout: 8000 });
  for (const res of held.splice(0)) res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  child.stdin.end();
  return { code: await exited, stderr };
}

describe.each(FAKES)('the stand-in $name on the http transport', ({ name, prompt, permission }) => {
  it('reads the settings from the file that --settings names and posts the http entries with the token, in event order', async () => {
    const path = join(dir, 'settings.json');
    writeFileSync(path, JSON.stringify(settings()), { mode: 0o600 });
    const after = EVENTS_AFTER_PROMPT[name];
    slowEvent = after[0];
    const { code, stderr } = await run(name, path, [prompt], (events) => events.length >= after.length);
    expect(stderr, 'the stand-in did not fail').toBe('');
    expect(code, 'the stand-in exits by itself when its input ends').toBe(0);
    const start = JSON.parse(readFileSync(join(dir, 'session-start.json'), 'utf8')) as { hook_event_name: string };
    expect(start.hook_event_name, 'SessionStart stays a command hook').toBe('SessionStart');
    expect(received.map((entry) => entry.event), 'the http events in the order they happened').toEqual(after);
    expect(received.every((entry) => entry.authorization === `Bearer ${token}` && entry.path === '/hooks/s1' && entry.sessionId === 's1'), 'each post carries the token of the entry and the session').toBe(true);
    expect(received[1]!.arrivedAt, `the next post waits for the answer to ${after[0]}, as the CLI waits for its hook`).toBeGreaterThanOrEqual(received[0]!.answeredAt ?? Infinity);
  });

  it('takes inline JSON in --settings as before', async () => {
    const { code } = await run(name, JSON.stringify(settings()), [prompt], (events) => events.length >= EVENTS_AFTER_PROMPT[name].length);
    expect(code, 'the stand-in exits by itself').toBe(0);
    expect(received.map((entry) => entry.event), 'the same posts').toEqual(EVENTS_AFTER_PROMPT[name]);
  });

  it.runIf(permission !== undefined)('goes on while the app holds a PermissionRequest', async () => {
    const path = join(dir, 'settings.json');
    writeFileSync(path, JSON.stringify(settings()), { mode: 0o600 });
    const after = EVENTS_AFTER_PROMPT[name];
    const { code } = await run(name, path, [permission ?? '', prompt], (events) => events.length >= after.length + 1);
    expect(code, 'the stand-in exits once the held request is answered and its input ends').toBe(0);
    const events = received.map((entry) => entry.event);
    expect(events, 'the PermissionRequest was posted').toContain('PermissionRequest');
    expect(events.filter((event) => event !== 'PermissionRequest'), 'the later events arrive in order while the PermissionRequest is held').toEqual(after);
  });
});

describe('the agents stand-in at /exit', () => {
  it('runs SessionEnd and waits for the answers to its pending posts before it exits', async () => {
    const name = 'src/core/agents/fixtures/fake-claude-agents.mjs';
    const after = EVENTS_AFTER_PROMPT[name];
    const ended = join(dir, 'session-end.json');
    const withEnd = settings() as { hooks: Record<string, unknown> };
    withEnd.hooks['SessionEnd'] = [{ hooks: [{ type: 'command', command: `cat > '${ended}'` }] }];
    const path = join(dir, 'settings.json');
    writeFileSync(path, JSON.stringify(withEnd), { mode: 0o600 });
    slowEvent = after.at(-1);
    const child = spawn(process.execPath, [join(APP, name), '--session-id', 's1', '--permission-mode', 'default', '--settings', path], {
      cwd: dir,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, FAKE_CLAUDE_ROOT: dir, FAKE_CLAUDE_RECORD: join(dir, 'launches.jsonl'), CLAUDE_CONFIG_DIR: dir },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const exited = new Promise<{ code: number | null; at: number }>((resolve) => child.on('close', (code) => resolve({ code, at: Date.now() })));
    await vi.waitFor(() => expect(existsSync(join(dir, 'session-start.json')), 'the SessionStart command hook ran').toBe(true));
    child.stdin.write('/agent a1 Read the files\r/exit\r');
    const { code, at } = await exited;
    expect(code, 'the stand-in exits with 0 at /exit').toBe(0);
    expect(existsSync(ended), 'the SessionEnd command hook ran').toBe(true);
    expect(received.map((entry) => entry.event), 'every post of the prompt went out before the exit').toEqual(after);
    expect(received.at(-1)?.answeredAt, `the delayed answer to ${slowEvent} came before the process exited`).toBeLessThanOrEqual(at);
  });
});
