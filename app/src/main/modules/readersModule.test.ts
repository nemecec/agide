import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ensureProfilesRoot, profilePaths } from '../../core/profile';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { ManualTimers } from '../../core/setup/setupRig';
import type { AssistantStateView } from '../../core/assistant';
import * as printProcess from '../../core/summary/summaryProcess';
import { startAppModules, type AppModules } from '../appForTests';

// Runs in the Linux container: the module graph starts the stand-in CLI in a PTY.
let dir: string;
let home: string;
let root: string;
let record: string;
let app: AppModules | undefined;
const saved = { ...process.env };
const login = vi.fn(async () => ({ ok: true }));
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

it('enforces assistant callers, records starts only, and exposes reader tools', async () => {
  await boot(); const view = await ready();
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: view.state.sessionId!, folderId: view.state.folderId! } as const;
  for (const other of [{ ...caller, sessionId: 'other' }, { kind: 'mcp', sessionId: caller.sessionId, folderId: caller.folderId }] as const) {
    expect(await app!.commands.invoke('reader_start', { question: 'locate', phrase: 'find' }, other), 'other caller cannot start').toMatchObject({ ok: false });
    expect(await app!.commands.invoke('reader_result', { runId: 'unknown' }, other), 'other caller cannot read').toMatchObject({ ok: false });
  }
  process.env['READER_PRIVATE_APP_VALUE'] = 'private';
  const run = vi.fn(async (input: printProcess.SummaryCall) => {
    expect(input.env['READER_PRIVATE_APP_VALUE'], 'app variable excluded from reader environment').toBeUndefined();
    expect(input.env['CLAUDE_CODE_DISABLE_ATTACHMENTS'], 'attachments disabled').toBe('1');
    expect(input.env['CLAUDE_CODE_DISABLE_FILE_MENTIONS'], 'file mentions disabled').toBe('1');
    return JSON.stringify({ result: JSON.stringify({ nodeIds: [], confidence: 'high' }) });
  });
  vi.spyOn(printProcess, 'hostToolsProcess').mockReturnValue(run);
  const before = await call<{ command: string }[]>('assistant_audit_list', { limit: 100 });
  const started = await app!.commands.invoke('reader_start', { question: 'locate', phrase: 'find' }, caller);
  expect(started.ok, 'current assistant starts reader').toBe(true);
  if (!started.ok) throw new Error('Reader did not start');
  const runId = (started.value as { runId: string }).runId;
  expect(await app!.commands.invoke('reader_result', { runId, waitSeconds: 2 }, caller), 'reader result completes through module').toMatchObject({ ok: true, value: { state: 'done' } });
  expect(run, 'module uses bounded print runner').toHaveBeenCalledTimes(1);
  const after = await call<{ command: string }[]>('assistant_audit_list', { limit: 100 });
  expect(after.filter(row => row.command === 'reader_start').length - before.filter(row => row.command === 'reader_start').length, 'start adds one audit row').toBe(1);
  expect(after.some(row => row.command === 'reader_result'), 'result read adds no audit row').toBe(false);
  const grant = app!.services.mcp.grant(caller.sessionId, caller.folderId);
  const client = new Client({ name: 'reader-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
    expect((await client.listTools()).tools.map(tool => tool.name), 'assistant grant lists reader start').toContain('reader_start');
  } finally { await client.close(); }
});
