import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentEnvironment, IsolationProvider } from '../isolation/types';
import { PtySessionService } from '../session/PtySessionService';
import { MemorySessionStore } from '../session/SessionStore';
import { ACTION_CLASSES } from './classTable';
import { defaultPermissionSettings } from './defaults';
import { PermissionLaunchContributor } from './launchContributor';
import { DefaultPolicyBuilder } from './policyBuilder';

vi.mock('node-pty', () => ({ spawn: vi.fn(() => { throw new Error('unexpected process start'); }) }));
vi.mock('../isolation/LocalProvider', () => ({ LocalProvider: class {} }));

it('refuses a stored bypass session on resume before requesting a process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'permission-resume-'));
  const ptyCommand = vi.fn(() => { throw new Error('unexpected process command'); });
  const environment = {
    mcpEndpoint: () => ({ url: 'http://localhost', hostHeader: 'localhost' }),
    hookDelivery: () => ({ kind: 'inbox-dir', dir }),
    writeSessionFile: async () => join(dir, 'gate.json'),
    dispose: async () => {},
    releaseSession: async () => {},
    ptyCommand,
  } as unknown as AgentEnvironment;
  const provider = {
    id: 'local', capabilities: { filesystem: 'host-user', network: 'none', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' },
    check: async () => ({ ok: true }), prepare: async () => environment,
  } as IsolationProvider;
  const store = new MemorySessionStore();
  store.insert({ id: 'stored-session', folderId: 'folder', title: 'Stored', cwd: dir, launchPath: 'pty', permissionMode: 'bypassPermissions', createdAt: '2026-01-01' });
  const contributor = new PermissionLaunchContributor({ settings: () => defaultPermissionSettings({ isDefaultProfile: true }), table: ACTION_CLASSES, builder: new DefaultPolicyBuilder(), inspectorCommand: () => 'inspect-gate' });
  const service = new PtySessionService({ eventsDir: join(dir, 'events'), provider, store, claudeBinary: '/test/claude', profileLaunch: () => ({ claudeConfigDir: undefined, env: {}, toolFiles: [] }), contributors: () => [contributor] });
  try {
    await expect(service.resume('stored-session')).rejects.toMatchObject({ message: expect.stringContaining('Start a new session in another permission mode') });
    expect(service.get('stored-session')).toMatchObject({ status: 'exited', permissionMode: 'bypassPermissions' });
    expect(ptyCommand).not.toHaveBeenCalled();
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
