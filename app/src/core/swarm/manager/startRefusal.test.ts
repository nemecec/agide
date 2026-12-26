import { expect, it, vi } from 'vitest';
import { InMemoryAgentRuntime } from '../runtime/InMemoryAgentRuntime';
import { InMemorySwarmFolders, InMemorySwarmManager } from './InMemorySwarmManager';
import { swarmCallerOf } from './callerView';
import { scratchSwarm } from './swarmManagerContract';
import { createRig } from './testRig';

it('passes the command caller check through the swarm adapter', () => {
  const startRefusal = () => 'Refused';
  const caller = swarmCallerOf({ kind: 'mcp', sessionId: 's', folderId: 'f', startRefusal }, { depth: () => 0, permissionMode: () => 'default', swarmAgent: () => undefined });
  expect(caller.kind === 'session' && caller.startRefusal, 'same callback reaches the manager').toBe(startRefusal);
});

it('refuses a persistent swarm after repository validation without a folder, session or row', async () => {
  const r = createRig({ overrides: { knownRepositories: () => ['/repo'] } });
  try {
    r.folders.add('parent', null);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(r.workspaces, 'resolveRepository').mockImplementation(async () => { entered(); await gate; return { root: '/repo', commit: 'abc' }; });
    vi.spyOn(r.workspaces, 'trackedFiles').mockResolvedValue([]);
    vi.spyOn(r.workspaces, 'prepare').mockRejectedValue(new Error('Workspace creation is outside this test'));
    const create = vi.spyOn(r.folders, 'create');
    const start = vi.spyOn(r.runtime, 'launch');
    let reason: string | undefined;
    const startRefusal = vi.fn(() => reason);
    const pending = r.manager.start({ definition: { ...scratchSwarm([{ name: 'worker', prompt: 'Work' }]), repository: { path: '/repo' } } }, { kind: 'session', sessionId: 's', folderId: 'parent', depth: 0, permissionMode: 'default', startRefusal });
    await waiting;
    expect(startRefusal, 'check follows repository validation').not.toHaveBeenCalled();
    reason = 'Start refused'; release();
    await expect(pending, 'start refuses after validation').rejects.toMatchObject({ message: reason });
    expect(startRefusal, 'one check before creation').toHaveBeenCalledOnce();
    expect(create, 'no folder').not.toHaveBeenCalled();
    expect(start, 'no session').not.toHaveBeenCalled();
    expect(r.db.prepare('SELECT * FROM swarms').all(), 'no swarm row').toEqual([]);
  } finally { await r.close(); }
});

it('gives the refusal of the starter when the caller loses its folder during validation', async () => {
  const r = createRig({});
  try {
    r.folders.add('parent', null);
    const callerNow = vi.fn(() => { throw new Error('The caller has no folder'); });
    const caller = { kind: 'session', sessionId: 's', folderId: 'parent', depth: 0, permissionMode: 'default', startRefusal: () => 'The folder is gone' } as const;
    await expect(r.manager.start({ definition: scratchSwarm([{ name: 'worker', prompt: 'Work' }]) }, caller, { callerNow }), 'the reason of the starter').rejects.toMatchObject({ message: 'The folder is gone' });
    expect(callerNow, 'the refusal comes first').not.toHaveBeenCalled();
  } finally { await r.close(); }
});

it('refuses an in-memory swarm before creating a folder or session', async () => {
  const runtime = new InMemoryAgentRuntime();
  const folders = new InMemorySwarmFolders(); folders.add('parent', null);
  const manager = new InMemorySwarmManager({ runtime, folders, cap: () => 4 });
  const create = vi.spyOn(folders, 'create');
  const start = vi.spyOn(runtime, 'launch');
  try {
    await expect(manager.start({ definition: scratchSwarm([{ name: 'worker', prompt: 'Work' }]) }, { kind: 'session', sessionId: 's', folderId: 'parent', depth: 0, permissionMode: 'default', startRefusal: () => 'Start refused' }), 'start refusal').rejects.toMatchObject({ message: 'Start refused' });
    expect(create, 'no folder').not.toHaveBeenCalled();
    expect(start, 'no session').not.toHaveBeenCalled();
    expect(manager.list({}, { kind: 'ui' }), 'no swarm entry').toEqual([]);
  } finally { await runtime.dispose(); }
});
