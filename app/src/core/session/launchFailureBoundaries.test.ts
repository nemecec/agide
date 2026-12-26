import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as pty from 'node-pty';
import type { AgentEnvironment, IsolationProvider } from '../isolation/types';
import type { LaunchContributor } from './launchContributions';
import { PtySessionService } from './PtySessionService';
import { MemorySessionStore } from './SessionStore';

vi.mock('node-pty', () => ({ spawn: vi.fn(() => { throw new Error('spawn sentinel'); }) }));
vi.mock('../isolation/LocalProvider', () => ({ LocalProvider: class {} }));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.clearAllMocks(); });

function rig(contributors: readonly LaunchContributor[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'launch-refusal-'));
  const release = vi.fn(async () => {});
  const write = vi.fn(async (_id: string, name: string) => join(dir, name));
  const command = vi.fn(async () => ({ file: '/test/claude', args: [], cwd: dir, env: {} }));
  const environment = { mcpEndpoint: () => ({ url: 'http://localhost', hostHeader: 'localhost' }), hookDelivery: () => ({ kind: 'inbox-dir', dir }), paths: { toEnv: (path: string) => path }, writeSessionFile: write, ptyCommand: command, releaseSession: release, dispose: async () => {} } as unknown as AgentEnvironment;
  const check = vi.fn(async (): Promise<{ ok: true } | { ok: false; reason: string }> => ({ ok: true }));
  const prepare = vi.fn(async () => environment);
  const provider = { id: 'local', capabilities: { filesystem: 'host-user', network: 'none', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' }, check, prepare } as IsolationProvider;
  const store = new MemorySessionStore();
  const failed = vi.fn();
  const service = new PtySessionService({ eventsDir: join(dir, 'events'), provider, store, claudeBinary: '/test/claude', profileLaunch: () => ({ claudeConfigDir: undefined, env: {}, toolFiles: [] }), contributors: () => contributors, onLaunchFailed: failed, mcpConfig: () => ({ mcpServers: { app: {} } }) });
  cleanups.push(async () => { await service.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const input = { id: 'session', folderId: 'folder', cwd: dir };
  const stored = { ...input, title: 'Stored', launchPath: 'pty' as const, permissionMode: 'plan' as const, createdAt: '2026-01-01' };
  return { service, store, check, prepare, write, release, command, failed, input, stored };
}

it('refuses a failed provider check before preparing its environment', async () => {
  const test = rig();
  test.check.mockResolvedValue({ ok: false, reason: 'provider unavailable' });
  await expect(test.service.create(test.input)).rejects.toThrow('provider unavailable');
  expect(test.prepare).not.toHaveBeenCalled();
  expect(pty.spawn).not.toHaveBeenCalled();
  expect(test.store.load()).toEqual([]);
});

it('stops at a rejected contributor and releases the prepared environment', async () => {
  const later = vi.fn(() => ({}));
  const test = rig([{ id: 'permissions', contribute: async () => { throw new Error('policy unavailable'); } }, { id: 'later', contribute: later }]);
  await expect(test.service.create(test.input)).rejects.toThrow('policy unavailable');
  expect(later).not.toHaveBeenCalled();
  expect(test.command).not.toHaveBeenCalled();
  expect(pty.spawn).not.toHaveBeenCalled();
  expect(test.release).toHaveBeenCalledWith('session');
  expect(test.failed).toHaveBeenCalledWith(expect.objectContaining({ id: 'session' }));
  expect(test.service.list()).toEqual([]);
  expect(test.store.load()).toEqual([]);
});

it('refuses conflicting contributor variables before requesting a process', async () => {
  const test = rig(['first', 'second'].map((id) => ({ id, contribute: () => ({ env: { POLICY: id } }) })));
  await expect(test.service.create(test.input)).rejects.toThrow('both set env POLICY');
  expect(test.command).not.toHaveBeenCalled();
  expect(test.release).toHaveBeenCalledWith('session');
});

it('refuses an unwritable MCP configuration before requesting a process', async () => {
  const test = rig();
  test.write.mockRejectedValue(new Error('session file unavailable'));
  await expect(test.service.create(test.input)).rejects.toThrow('session file unavailable');
  expect(test.command).not.toHaveBeenCalled();
  expect(test.release).toHaveBeenCalledWith('session');
});

it('refuses a relative provider executable before spawning', async () => {
  const test = rig();
  test.command.mockResolvedValue({ file: 'claude', args: [], cwd: test.input.cwd, env: {} });
  await expect(test.service.create(test.input)).rejects.toMatchObject({ code: 'launch_failed' });
  expect(test.command).toHaveBeenCalledOnce();
  expect(pty.spawn).not.toHaveBeenCalled();
  expect(test.release).toHaveBeenCalledWith('session');
});

it('keeps a failed resumed session exited with its stored mode', async () => {
  const test = rig([{ id: 'permissions', contribute: async () => { throw new Error('policy unavailable'); } }]);
  test.service.adopt(test.stored);
  await expect(test.service.resume('session')).rejects.toThrow('policy unavailable');
  expect(test.service.get('session')).toMatchObject({ status: 'exited', permissionMode: 'plan' });
  expect(test.store.load()).toHaveLength(1);
  expect(test.command).not.toHaveBeenCalled();
});

it('refuses another resume while the first provider check waits', async () => {
  const test = rig();
  test.service.adopt(test.stored);
  let finish!: (value: { ok: false; reason: string }) => void;
  test.check.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const first = test.service.resume('session');
  const rejection = expect(first).rejects.toThrow('test end');
  try {
    await expect(test.service.resume('session')).rejects.toMatchObject({ code: 'already_running' });
    expect(test.check).toHaveBeenCalledOnce();
  } finally { finish({ ok: false, reason: 'test end' }); await rejection; }
});
