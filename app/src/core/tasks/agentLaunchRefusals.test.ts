import { expect, it, vi } from 'vitest';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import type { PermissionMode } from '../session/types';
import { TaskStartService, type TaskStartDeps } from './TaskStartService';

function rig(mode: PermissionMode, live: string[] = []) {
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Caller' });
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 'caller' });
  const createFolder = vi.spyOn(tree, 'createFolder');
  const invoke = vi.fn();
  const service = new TaskStartService({
    sessions: { get: (id: string) => ({ id, title: 'Caller', permissionMode: mode, status: 'idle', folderId: folder.id }) },
    tree, commands: { invoke },
    store: { repositories: () => ['/known'], agentSessionIds: () => live, depthOf: () => 0 },
  } as unknown as TaskStartDeps);
  return { service, createFolder, invoke, caller: { kind: 'mcp' as const, sessionId: 'caller', folderId: folder.id } };
}

it.each([
  ['plan', 'default'], ['plan', 'acceptEdits'], ['plan', 'auto'],
  ['default', 'acceptEdits'], ['default', 'auto'], ['acceptEdits', 'auto'],
] as const)('refuses a task in %s caller mode requesting %s before creating folders', async (mode, requested) => {
  const test = rig(mode);
  await expect(test.service.start({ source: 'Task', permissionMode: requested }, test.caller)).rejects.toMatchObject({ code: 'not_allowed', message: expect.stringContaining('while its own mode') });
  expect(test.createFolder).not.toHaveBeenCalled();
  expect(test.invoke).not.toHaveBeenCalled();
});

it.each(['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const)('refuses a bypass task requested by a %s agent', async (mode) => {
  const test = rig(mode);
  await expect(test.service.start({ source: 'Task', permissionMode: 'bypassPermissions' }, test.caller)).rejects.toMatchObject({ code: 'not_allowed', message: expect.stringContaining('cannot start a session in bypassPermissions') });
  expect(test.createFolder).not.toHaveBeenCalled();
});

it('refuses an agent supplying user bypass confirmation even with a strict requested mode', async () => {
  const test = rig('auto');
  await expect(test.service.start({ source: 'Task', permissionMode: 'plan', confirmBypassPermissions: true }, test.caller)).rejects.toMatchObject({ code: 'not_allowed' });
  expect(test.createFolder).not.toHaveBeenCalled();
});

it('refuses a repository the user has not used before creating folders', async () => {
  const test = rig('auto');
  await expect(test.service.start({ source: 'Task', repoPath: '/untrusted' }, test.caller)).rejects.toMatchObject({ code: 'not_allowed', message: expect.stringContaining('repository the user already used') });
  expect(test.createFolder).not.toHaveBeenCalled();
});
