import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry, type Caller } from '../../core/commands/index';
import type { HookSettingsView } from '../../core/hooks/hookSettingsView';
import { HttpHookEndpoint } from '../../core/hooks/HttpHookEndpoint';
import { InMemoryHookEndpoint, type HookRequest } from '../../core/hooks/index';
import { HttpAppMcpServer } from '../../core/mcp/HttpAppMcpServer';
import { startAppModules, type AppModules } from '../appForTests';
import { createHookEndpoint, gateRecorderOf } from './hooks';
import { removeTrees } from '../../core/fixtures/tempTrees';

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hooks-module-'));
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

const ui: Caller = { kind: 'ui' };

async function view(running: AppModules, id: string, input: unknown): Promise<HookSettingsView> {
  const result = await running.commands.invoke(id, input, ui);
  if (!result.ok) throw new Error(`${id} failed: ${result.error.code}: ${result.error.message}`);
  return result.value as HookSettingsView;
}

describe('the hooks module in the real module graph', () => {
  it('serves the hook route on the listener of the MCP server, behind the hook token', async () => {
    app = await startAppModules({ dataDir: dir });
    const endpoint = app.services.hooks;
    expect(endpoint, 'the endpoint of the app listens over HTTP').toBeInstanceOf(HttpHookEndpoint);
    expect(gateRecorderOf(endpoint), 'a gate recorder sits beside the endpoint').toBeDefined();
    const received: HookRequest[] = [];
    endpoint.subscribe((request) => received.push(request));
    const grant = endpoint.grant('s1');
    expect(new URL(grant.url).port, 'the hook URL uses the port of the MCP listener').toBe(new URL(app.services.mcp.grant('s1', 'f1').url).port);
    const body = JSON.stringify({ session_id: 's1', hook_event_name: 'Stop' });
    const refused = await fetch(grant.url, { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body });
    expect(refused.status, 'a wrong token').toBe(401);
    const accepted = await fetch(grant.url, { method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' }, body });
    expect(accepted.status, 'the token of the grant').toBe(200);
    expect(received.map((request) => request.event), 'the listener receives the hook').toEqual(['Stop']);
  });

  it('reads and stores the hook settings of the profile, with the form of the loopback entry', async () => {
    app = await startAppModules({ dataDir: dir });
    expect(await view(app, 'hooks_settings', {}), 'the defaults').toMatchObject({ transport: 'http', approvalWaitMinutes: 15, bashSandboxLoopback: true, loopbackForm: 'port' });
    expect(await view(app, 'hooks_settings_set', { bashSandboxLoopback: false }), 'the answer of the save').toMatchObject({ bashSandboxLoopback: false, approvalWaitMinutes: 15 });
    expect(await view(app, 'hooks_settings', {}), 'the stored switch').toMatchObject({ bashSandboxLoopback: false, transport: 'http' });
    expect(app.services.profile.settings().hooks, 'stored in the profile settings').toMatchObject({ bashSandboxLoopback: false });
  });

  it('reports what makes the next launch a Bash-sandbox session: the network of the provider and the user\'s own sandbox', async () => {
    app = await startAppModules({ dataDir: dir });
    const claudeDir = join(dir, 'claude-config');
    mkdirSync(claudeDir);
    const { profile } = app.services;
    profile.store.updateSettings(profile.id, { claudeConfig: { mode: 'directory', path: claudeDir } });
    expect(await view(app, 'hooks_settings', {}), 'the local provider, no sandbox in the user settings').toMatchObject({ providerNetwork: 'none', userSandbox: false });
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }));
    profile.store.updateSettings(profile.id, { isolation: { provider: 'srt' } });
    expect(await view(app, 'hooks_settings', {}), 'srt has its own allowlist; the user settings turn the sandbox on').toMatchObject({ providerNetwork: 'allowlist', userSandbox: true });
  });

  it('keeps the hook settings away from agents', async () => {
    app = await startAppModules({ dataDir: dir });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };
    for (const id of ['hooks_settings', 'hooks_settings_set']) {
      const result = await app.commands.invoke(id, {}, agent);
      expect(result.ok ? 'ok' : result.error.code, `${id} is not found for an agent`).toBe('not_found');
    }
  });

  it('refuses hook settings outside the schema', async () => {
    app = await startAppModules({ dataDir: dir });
    const result = await app.commands.invoke('hooks_settings_set', { approvalWaitMinutes: -1 }, ui);
    expect(result.ok ? 'ok' : result.error.code, 'a negative wait').toBe('invalid_input');
  });

  it('refuses to start on an app MCP server that does not listen, so no session gets hook entries for a port nobody serves', () => {
    const idle = new HttpAppMcpServer(new CommandRegistry());
    expect(() => createHookEndpoint(idle), 'the module order puts the listener first').toThrow(/does not listen/);
    expect(createHookEndpoint().endpoint, 'a module test without a server gets the in-memory endpoint').toBeInstanceOf(InMemoryHookEndpoint);
  });
});
