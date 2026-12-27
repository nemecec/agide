import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ensureProfilesRoot, profilePaths } from '../../core/profile';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { ManualTimers } from '../../core/setup/setupRig';
import type { AssistantStateView } from '../../core/assistant';
import type { ProposalRecord } from '../../core/proposals';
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

it('starts off without proposals or expiry work', async () => {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  await boot();
  expect(timers.mock.calls.some(([, ms]) => ms === 7 * 24 * 60 * 60_000), 'off startup arms no proposal expiry').toBe(false);
  expect(app!.services.proposals.list(), 'off startup has no proposals').toEqual([]);
  expect(app!.services.inbox.list().filter(item => item.origin === 'assistant:suggestion'), 'off startup posts no proposal item').toEqual([]);
});
it('audits application, restricts decisions and includes a real pending card in restart handover', async () => {
  await boot(); const view = await ready();
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: view.state.sessionId!, folderId: view.state.folderId! } as const;
  app!.services.proposals.connectReaders(runId => ({ runId, readFrom: 'tab', placement: null, newFolderTitle: 'Quoted folder', taskTitle: null, launch: 'none' }));
  const create = await app!.commands.invoke('assistant_suggestion_apply', { runId: 'run', use: ['newFolderTitle'] }, caller);
  expect(create.ok, 'assistant creates proposal').toBe(true);
  const record = app!.services.proposals.list()[0]!;
  const denied = await app!.commands.invoke('proposal_decide', { proposalId: record.proposalId, decision: 'approve', revision: record.revision }, caller);
  expect(denied.ok, 'MCP caller cannot approve').toBe(false);
  const before = await call<{ command: string }[]>('assistant_audit_list', { limit: 100 });
  expect(before.filter(row => row.command === 'assistant_suggestion_apply'), 'apply writes one audit row').toHaveLength(1);
  const timed = await app!.commands.invoke('proposal_result', { proposalId: record.proposalId, waitSeconds: 1 }, caller);
  expect(timed, 'time limit returns pending state').toMatchObject({ ok: true, value: { state: 'pending' } });
  const abort = new AbortController();
  const waiting = app!.commands.invoke('proposal_result', { proposalId: record.proposalId, waitSeconds: 30 }, caller, abort.signal);
  abort.abort();
  expect(await waiting, 'cancel leaves proposal pending').toMatchObject({ ok: true, value: { state: 'pending' } });
  const result = await app!.commands.invoke('proposal_result', { proposalId: record.proposalId, waitSeconds: 0 }, caller);
  expect(result, 'result returns safe pending view').toMatchObject({ ok: true, value: { proposalId: record.proposalId, state: 'pending', outcomes: [] } });
  const after = await call<unknown[]>('assistant_audit_list', { limit: 100 });
  expect(after.length, 'result adds no audit row').toBe(before.length);
  expect(JSON.stringify(before), 'apply writes audit entry').toContain('assistant_suggestion_apply');
  await app!.close(); app = undefined; await boot();
  expect(app!.services.proposals.list().map(row => row.proposalId), 'pending card survives restart').toContain(record.proposalId);
  await expect.poll(() => launches().length, { message: 'restart stand-in launches' }).toBeGreaterThan(1);
  const args = launches().at(-1)!.args;
  const handover = readFileSync(args[args.indexOf('--append-system-prompt-file') + 1]!, 'utf8');
  expect(handover, 'real pending proposal in handover').toContain(record.proposalId);
  const listed = await call<ProposalRecord[]>('proposal_list', { proposalId: record.proposalId });
  const approved = await call<{ state: string }>('proposal_decide', { proposalId: record.proposalId, decision: 'approve', revision: listed[0]!.revision });
  expect(approved.state, 'approval responds before performing').toBe('approved');
  await expect.poll(() => app!.services.proposals.list()[0]?.state, { message: 'module performs approved folder' }).toBe('performed');
});
it('enforces proposal capacity and hides cleanup results from the assistant', async () => {
  await boot(); const view = await ready();
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: view.state.sessionId!, folderId: view.state.folderId! } as const;
  app!.services.proposals.connectReaders(runId => ({ runId, readFrom: 'tab', placement: null, newFolderTitle: 'Quoted folder', taskTitle: null, launch: 'none' }));
  for (let i = 0; i < 10; i++) {
    const result = await app!.commands.invoke('assistant_suggestion_apply', { runId: 'run', use: ['newFolderTitle'] }, caller);
    expect(result.ok, 'proposal below cap accepted').toBe(true);
  }
  const denied = await app!.commands.invoke('assistant_suggestion_apply', { runId: 'run', use: ['newFolderTitle'] }, caller);
  expect(denied, 'extra proposal refused').toMatchObject({ ok: false, error: { code: 'limit_reached' } });
  expect(app!.services.proposals.list(), 'capacity refusal adds no row').toHaveLength(10);
  expect(app!.services.inbox.list().filter(item => item.origin === 'assistant:suggestion'), 'capacity refusal adds no item').toHaveLength(10);
  app!.services.proposals.register('cleanup', { preview: async () => ({ line: 'Clean up', facts: [], quotes: [], matches: [{ nodeId: 'match', line: 'Remove folder', facts: [], quotes: [] }] }), perform: async () => {} });
  const cleanup = await app!.services.proposals.create('cleanup', 'janitor', { ruleId: 'rule', subject: 'agent-tab', folderId: null, afterDays: 7, matches: [{ nodeId: 'match', removes: [], since: '' }] }, null);
  const hidden = await app!.commands.invoke('proposal_result', { proposalId: cleanup.proposalId, waitSeconds: 0 }, caller);
  expect(hidden, 'cleanup result hidden').toMatchObject({ ok: false, error: { code: 'not_found' } });
});
