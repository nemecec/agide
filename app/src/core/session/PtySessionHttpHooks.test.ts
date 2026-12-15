import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import { SessionGateRecorder } from '../hooks/GateRecorder';
import { DEFAULT_HOOK_SETTINGS } from '../hooks/hookSettings';
import { HttpHookEndpoint } from '../hooks/HttpHookEndpoint';
import { HTTP_HOOK_EVENTS, type HookGrant } from '../hooks/types';
import { FakeProvider } from '../isolation/FakeProvider';
import { launchEnv } from '../isolation/launchEnv';
import type { PtyCommand } from '../isolation/types';
import { HttpAppMcpServer } from '../mcp/HttpAppMcpServer';
import { ACTION_CLASSES } from '../permissions/classTable';
import type { LaunchContributor } from './launchContributions';
import { PtySessionService, type PtySessionServiceOptions } from './PtySessionService';
import type { SessionEvent } from './types';
import { removeTrees } from '../fixtures/tempTrees';

vi.setConfig({ testTimeout: 20_000 });

const FAKE_CLAUDE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');

interface Spawned {
  readonly command: PtyCommand;
  /** The `--settings` value as the CLI received it, and the file's content and mode when it is a path. */
  readonly settingsArg: string;
  readonly settingsFile?: { readonly content: string; readonly mode: number };
}

type HookEntry = { type: string; url?: string; command?: string; headers?: Record<string, string>; timeout?: number };
type Settings = { hooks: Record<string, { hooks: HookEntry[] }[]>; sandbox?: { network?: { allowedDomains?: string[] } } };

let dir: string;
let workdir: string;
let mcp: HttpAppMcpServer;
let endpoint: HttpHookEndpoint;
let port: number;
let service: PtySessionService | undefined;
let events: SessionEvent[];
let spawned: Spawned[];
let grants: HookGrant[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'session-http-'));
  workdir = realpathSync(mkdtempSync(join(tmpdir(), 'session-http-cwd-')));
  mcp = new HttpAppMcpServer(new CommandRegistry());
  ({ port } = await mcp.start());
  endpoint = new HttpHookEndpoint({ port, userPromptWaitMs: 50 });
  mcp.addRoute(endpoint.route);
  events = [];
  spawned = [];
  grants = [];
  const grant = endpoint.grant.bind(endpoint);
  vi.spyOn(endpoint, 'grant').mockImplementation((sessionId, hostHeader) => {
    const issued = grant(sessionId, hostHeader);
    grants.push(issued);
    return issued;
  });
});

afterEach(async () => {
  try {
    await service?.shutdown();
    service = undefined;
    await mcp.stop();
  } finally {
    removeTrees(dir, workdir);
  }
});

/**
 * A provider that runs the fake CLI and keeps what it spawned, the settings file included, before the CLI can remove
 * it. `failAfterSettings` makes the launch fail once the settings file is written, as a provider whose command cannot
 * be built does.
 */
function provider(failAfterSettings = false): FakeProvider {
  return new FakeProvider({
    sessionFilesDir: join(dir, 'sessions'),
    command: (launch, spec) => {
      if (failAfterSettings) throw new Error('the provider cannot build the command');
      const settingsArg = launch.args[launch.args.indexOf('--settings') + 1] ?? '';
      const command = { file: FAKE_CLAUDE, args: [...launch.args], cwd: launch.cwd, env: launchEnv(spec.profile, (path) => path, launch.env) };
      const settingsFile = settingsArg.startsWith('{') ? undefined : { content: readFileSync(settingsArg, 'utf8'), mode: statSync(settingsArg).mode & 0o777 };
      spawned.push({ command, settingsArg, ...(settingsFile === undefined ? {} : { settingsFile }) });
      return command;
    },
  });
}

function start(options: Partial<PtySessionServiceOptions> = {}): PtySessionService {
  service = new PtySessionService({
    eventsDir: join(dir, 'events'),
    provider: provider(),
    profileLaunch: () => ({ claudeConfigDir: join(dir, 'claude'), env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin:/usr/sbin:/sbin', FAKE_CLAUDE_RECORD: join(dir, 'launches.jsonl') }, toolFiles: [] }),
    appPort: () => port,
    hookEndpoint: endpoint,
    submitDelayMs: 20,
    firstPromptDelayMs: 20,
    killTimeoutMs: 300,
    ...options,
  });
  service.subscribe((event) => events.push(event));
  return service;
}

async function until<T>(what: string, probe: () => T | undefined | false, timeoutMs = 8000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const idle = (id: string) => until('idle status', () => service?.get(id)?.status === 'idle');
const hooksOf = (id: string) => events.flatMap((event) => (event.type === 'session.hook' && event.sessionId === id ? [event] : []));
const settingsOf = (launch: Spawned | undefined): Settings => JSON.parse(launch?.settingsFile?.content ?? launch?.settingsArg ?? '{}') as Settings;
const post = (grant: HookGrant, body: Record<string, unknown>) =>
  fetch(grant.url, { method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** A contribution with the CLI's Bash sandbox, as the permissions contributor gives for a sandboxed profile. */
const sandboxContributor: LaunchContributor = { id: 'sandbox', contribute: () => ({ settings: { sandbox: { enabled: true, network: { allowedDomains: ['github.com'], strictAllowlist: true } } } }) };

describe('a session on the http hook transport', () => {
  it('passes its settings as a 0600 file whose entries post to the app with the token, and holds the token in no argument and no variable', async () => {
    const session = await start().create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    const [launch] = spawned;
    const [grant] = grants;
    expect(grant?.url, 'the grant is the hook route of the session on the listener').toBe(`http://127.0.0.1:${port}/hooks/${session.id}`);
    expect(launch?.settingsFile?.mode, 'the settings file is readable by the owner only').toBe(0o600);
    const settings = settingsOf(launch);
    for (const event of HTTP_HOOK_EVENTS) {
      expect(settings.hooks[event]?.[0]?.hooks[0], `${event} posts to the app with the token`).toMatchObject({ type: 'http', url: grant?.url, headers: { Authorization: `Bearer ${grant?.token}` } });
    }
    expect(settings.hooks['PermissionRequest']?.[0]?.hooks[0]?.timeout, 'the approval wait plus a minute').toBe(DEFAULT_HOOK_SETTINGS.approvalWaitMinutes * 60 + 60);
    for (const event of ['SessionStart', 'SessionEnd']) expect(settings.hooks[event]?.[0]?.hooks[0]?.type, `${event} stays a command hook`).toBe('command');
    expect(launch?.command.args.join(' '), 'no argument holds the token').not.toContain(grant?.token);
    expect(JSON.stringify(launch?.command.env), 'no variable holds the token').not.toContain(grant?.token);
  });

  it('reports the hooks that arrive over http and moves the status with them', async () => {
    const s = start();
    const session = await s.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    s.sendText(session.id, 'hello');
    await until('Stop over http', () => hooksOf(session.id).some((event) => event.hookEvent === 'Stop'));
    expect(hooksOf(session.id).map((event) => event.hookEvent), 'SessionStart from the file, the rest over http').toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
    const statuses = events.flatMap((event) => (event.type === 'session.status_changed' && event.session.id === session.id ? [event.session.status] : []));
    expect(statuses.slice(statuses.indexOf('busy')), 'busy from UserPromptSubmit, idle after Stop').toEqual(['busy', 'idle']);
  });

  it('removes the settings file after the first SessionStart', async () => {
    const session = await start().create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    const path = spawned[0]?.settingsArg ?? '';
    await until('the settings file is gone', () => !existsSync(path));
    expect(existsSync(path), 'the CLI keeps its hooks after the file is gone (real-CLI check), so the token leaves the disk').toBe(false);
  });

  it('ignores payload files dropped into the hook directory, except the SessionStart and SessionEnd command hooks', async () => {
    const session = await start().create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    writeFileSync(join(dir, 'events', session.id, 'forged.json'), JSON.stringify({ session_id: session.id, hook_event_name: 'UserPromptSubmit', prompt: 'x' }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(hooksOf(session.id).map((event) => event.hookEvent), 'the forged file is not a hook').toEqual(['SessionStart']);
    expect(service?.get(session.id)?.status, 'the forged prompt does not make the session busy').toBe('idle');
  });

  it('keeps the time of the last status change and the background tasks of the latest Stop payload', async () => {
    const s = start();
    const session = await s.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    const idleAt = s.get(session.id)?.statusSince;
    expect(idleAt, 'the time of the change to idle').toBeDefined();
    expect(s.get(session.id)?.backgroundTasks, 'unknown before a Stop').toBeUndefined();
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'Stop', background_tasks: [{ type: 'bash', id: 'b1' }, { type: 'bash', id: 'b2' }] })).status, 'posted').toBe(200);
    expect(s.get(session.id), 'the listed tasks counted; idle stays idle').toMatchObject({ status: 'idle', backgroundTasks: 2, statusSince: idleAt });
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'Stop', background_tasks: [] })).status, 'posted').toBe(200);
    expect(s.get(session.id)?.backgroundTasks, 'an empty list').toBe(0);
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'Stop' })).status, 'posted').toBe(200);
    expect(s.get(session.id)?.backgroundTasks, 'a Stop without the list makes the count unknown').toBeUndefined();
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'UserPromptSubmit' })).status, 'posted').toBe(200);
    expect(s.get(session.id)?.statusSince, 'a new time with the change to busy').not.toBe(idleAt);
  });

  it('drops the count of background tasks when the process exits and when it is resumed', async () => {
    const s = start();
    const session = await s.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'Stop', background_tasks: [{ type: 'bash', id: 'b1' }] })).status, 'posted').toBe(200);
    expect(s.get(session.id)?.backgroundTasks, 'counted').toBe(1);
    await s.stop(session.id);
    expect(s.get(session.id)?.backgroundTasks, 'the tasks ended with the process').toBeUndefined();
    await s.resume(session.id);
    expect(s.get(session.id)?.backgroundTasks, 'unknown for the new process').toBeUndefined();
  });

  it('ends the hook token with the process and issues a new one at resume', async () => {
    const s = start();
    const session = await s.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    await s.stop(session.id);
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'Stop' })).status, 'the token of the ended process').toBe(401);
    await s.resume(session.id);
    await idle(session.id);
    expect(grants[1]?.token, 'a new token for the new process').not.toBe(grants[0]?.token);
    expect((await post(grants[1]!, { session_id: session.id, hook_event_name: 'Stop' })).status, 'the new token').toBe(200);
  });

  it('replaces the inspector record that a payload claims with the app\'s own, and drops it without a gate', async () => {
    const gates = new SessionGateRecorder();
    const gateContributor: LaunchContributor = {
      id: 'gate',
      contribute: async (context) => {
        await context.writeSessionFile('gate.json', JSON.stringify({ schema: 1, sessionId: context.session.id, table: ACTION_CLASSES, outward: {}, allowedHosts: [] }));
        return {};
      },
    };
    const s = start({ gates, contributors: () => [gateContributor] });
    const session = await s.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    const forged = { session_id: session.id, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin main' }, agide_gate: { decision: 'none' } };
    await post(grants[0]!, forged);
    const recorded = await until('PreToolUse', () => hooksOf(session.id).find((event) => event.hookEvent === 'PreToolUse'));
    expect((recorded.payload as { agide_gate?: unknown }).agide_gate, 'the decision of the app\'s inspector').toMatchObject({ decision: 'ask', classId: 'git.push' });
    gates.forget(session.id);
    await post(grants[0]!, { ...forged, tool_input: { command: 'ls' } });
    await until('second PreToolUse', () => hooksOf(session.id).filter((event) => event.hookEvent === 'PreToolUse').length === 2);
    expect(hooksOf(session.id).at(-1)?.payload, 'without a gate the claimed record is dropped').not.toHaveProperty('agide_gate');
  });
});

describe('the hook token of a launch that does not go ahead on http', () => {
  it('is revoked when the launch fails after the settings file with the token is written', async () => {
    const failing = provider(true);
    const s = start({ provider: failing });
    await expect(s.create({ folderId: 'f', cwd: workdir }), 'the launch fails').rejects.toThrow(/cannot build the command/);
    const written = failing.calls.find((call) => call.step === 'writeSessionFile' && call.detail === 'settings.json');
    expect(written, 'the settings file with the token was written before the failure').toBeDefined();
    expect(grants, 'one token was issued').toHaveLength(1);
    expect((await post(grants[0]!, { session_id: written?.sessionId, hook_event_name: 'Stop' })).status, 'the token of the failed launch').toBe(401);
  });

  it('is revoked when the environment answers inbox-dir to an http routing', async () => {
    const fallback = provider();
    const prepare = fallback.prepare.bind(fallback);
    vi.spyOn(fallback, 'prepare').mockImplementation(async (spec) => {
      const environment = await prepare(spec);
      vi.spyOn(environment, 'hookDelivery').mockImplementation((_sessionId, target) => ({ kind: 'inbox-dir', dir: target.inboxHostDir }));
      return environment;
    });
    const session = await start({ provider: fallback }).create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    expect(grants, 'the routing asked for http, so a token was issued').toHaveLength(1);
    expect(spawned[0]?.settingsArg.startsWith('{'), 'the session runs on inbox-dir with inline settings').toBe(true);
    expect((await post(grants[0]!, { session_id: session.id, hook_event_name: 'Stop' })).status, 'the token that the fallback gave back').toBe(401);
  });
});

describe('the transport a session gets', () => {
  it('stays on inbox-dir when the profile chose it: inline settings, command hooks, no token issued', async () => {
    const session = await start({ hookSettings: () => ({ ...DEFAULT_HOOK_SETTINGS, transport: 'inbox-dir' }) }).create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    const settings = settingsOf(spawned[0]);
    expect(spawned[0]?.settingsArg.startsWith('{'), 'the settings are inline JSON, which holds no secret').toBe(true);
    expect(Object.values(settings.hooks).every((groups) => groups.every((group) => group.hooks.every((hook) => hook.type === 'command'))), 'every hook is a command').toBe(true);
    expect(grants, 'no hook token').toEqual([]);
  });

  it('stays on inbox-dir without an endpoint', async () => {
    service = new PtySessionService({
      eventsDir: join(dir, 'events'),
      provider: provider(),
      profileLaunch: () => ({ claudeConfigDir: join(dir, 'claude'), env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin:/usr/sbin:/sbin', FAKE_CLAUDE_RECORD: join(dir, 'launches.jsonl') }, toolFiles: [] }),
      appPort: () => port,
      submitDelayMs: 20,
      firstPromptDelayMs: 20,
      killTimeoutMs: 300,
    });
    const session = await service.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    expect(spawned[0]?.settingsArg.startsWith('{'), 'inline settings').toBe(true);
    expect(settingsOf(spawned[0]).hooks['Stop']?.[0]?.hooks[0]?.type, 'command hooks').toBe('command');
  });

  it('adds the loopback entry of the listener port for a Bash-sandbox session while the switch is on', async () => {
    const session = await start({ bashSandbox: () => true, contributors: () => [sandboxContributor] }).create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    expect(settingsOf(spawned[0]).sandbox?.network?.allowedDomains, 'the profile hosts and the port of the listener').toEqual(['github.com', `127.0.0.1:${port}`]);
  });

  it('keeps a Bash-sandbox session on inbox-dir with the switch off, without the loopback entry', async () => {
    const session = await start({ bashSandbox: () => true, contributors: () => [sandboxContributor], hookSettings: () => ({ ...DEFAULT_HOOK_SETTINGS, bashSandboxLoopback: false }) }).create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    const settings = settingsOf(spawned[0]);
    expect(settings.sandbox?.network?.allowedDomains, 'no loopback entry').toEqual(['github.com']);
    expect(settings.hooks['Stop']?.[0]?.hooks[0]?.type, 'hooks stay on files').toBe('command');
    expect(grants, 'no hook token').toEqual([]);
  });

  it('adds no loopback entry for a session without the Bash sandbox', async () => {
    const session = await start({ bashSandbox: () => false }).create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    expect(settingsOf(spawned[0]).sandbox, 'no sandbox settings').toBeUndefined();
    expect(settingsOf(spawned[0]).hooks['Stop']?.[0]?.hooks[0]?.type, 'http').toBe('http');
  });

  it('treats the user\'s own sandbox as a Bash-sandbox session and copies its hosts beside the loopback entry', async () => {
    const userSandbox = { enabled: true, network: { allowedDomains: ['example.org'] } };
    const first = start({ userSandbox: () => userSandbox });
    const session = await first.create({ folderId: 'f', cwd: workdir });
    await idle(session.id);
    expect(settingsOf(spawned[0]).sandbox, 'the user sandbox with the listener port').toEqual({ enabled: true, network: { allowedDomains: ['example.org', `127.0.0.1:${port}`] } });
    await first.shutdown();
    const off = await start({ userSandbox: () => userSandbox, hookSettings: () => ({ ...DEFAULT_HOOK_SETTINGS, bashSandboxLoopback: false }) }).create({ folderId: 'f', cwd: workdir });
    await idle(off.id);
    expect(spawned[1]?.settingsArg.startsWith('{'), 'with the switch off the session stays on files').toBe(true);
  });
});
