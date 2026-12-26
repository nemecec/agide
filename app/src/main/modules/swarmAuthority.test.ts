import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, onTestFinished } from 'vitest';
import { z } from 'zod';
import { AssistantRegistry, derivedCaller, requireAssistant } from '../../core/assistant/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { SwarmWorkspaces } from '../../core/swarm/workspace/SwarmWorkspaces';
import { init as swarmInit } from './swarm';
import { init as tasksInit } from './tasks';

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('process forbidden'); } }));
vi.mock('../../core/isolation/hostTools', () => ({ systemExecFileSync: () => { throw new Error('process forbidden'); } }));
vi.mock('../../core/isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('signal forbidden'); }, signalProcessGroup: () => { throw new Error('signal forbidden'); } }));
vi.mock('../../core/tasks/claudeTrust', () => ({ isFolderTrusted: () => false, claudeJsonPath: () => '/unused' }));
async function rig() {
  vi.stubEnv('AGIDE_SWARM_RUNTIME', 'fake');
  const dir = mkdtempSync(join(tmpdir(), 'swarm-authority-')), db = openStore(':memory:');
  vi.spyOn(SwarmWorkspaces.prototype, 'prepare').mockResolvedValue({ kind: 'scratch', cwd: dir, inputsDir: dir, conflicts: [] });
  const tree = new SqliteTreeService(db), sessions = new FakeSessionService(), commands = new CommandRegistry();
  const folder = tree.createFolder({ titleSource: 'user', title: 'mine' }).id;
  const session = await sessions.create({ folderId: folder, cwd: dir, launchPath: 'stream-json', permissionMode: 'auto' });
  let currentFolder: string | undefined = folder;
  const post = vi.fn();
  const deps = { tree, sessions, folderOf: () => currentFolder,
    profile: { id: 'default', settings: () => ({ claudeConfig: { mode: 'shared' }, tools: { mode: 'shared' }, env: {} }) }, permissions: { settings: () => ({ trustAppCreatedFolders: false }) },
    inbox: { post, list: () => [], resolveByDedupeKey: () => {} },
    agents: { controller: { appStartedRunning: () => 0, trackAppStarted: () => {}, streamMessage: () => {}, streamExited: () => {} }, store: { list: () => [] } },
    browser: { openTab: async () => ({}) }, launch: { register: () => () => {} }, streams: {},
  };
  const ctx = { db, dataDir: dir, events: createAppEventBus(), commands };
  const tasks = tasksInit(ctx as never, deps as never);
  const swarm = swarmInit(ctx as never, { ...deps, tasks: tasks.service } as never);
  onTestFinished(async () => { await swarm.dispose?.(); await tasks.dispose?.(); db.close(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  return { db, dir, folder, tree, session, sessions, commands, post, move: (id?: string) => { currentFolder = id; } };
}
it.each(['folder', 'top', 'closed', 'mode', 'abort'] as const)('uses current session authority at swarm registration: %s', async change => {
  const r = await rig(), controller = new AbortController();
  const call = r.commands.invoke('swarm_start', { definition: { version: 1, goal: 'task', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt: '/sleep 10000', workspace: 'scratch' }] }, parentFolderId: r.folder }, { kind: 'mcp', sessionId: r.session.id, folderId: r.folder }, controller.signal);
  if (change === 'folder') r.move(r.tree.createFolder({ titleSource: 'user', title: 'other' }).id);
  if (change === 'top') r.move();
  if (change === 'closed') await r.sessions.close(r.session.id);
  if (change === 'mode') r.sessions.setPermissionMode(r.session.id, 'plan');
  if (change === 'abort') controller.abort();
  const result = await call;
  if (change === 'mode') {
    expect(result.ok).toBe(true);
    const id = (result as { ok: true; value: { swarmId: string } }).value.swarmId;
    const status = await r.commands.invoke('swarm_status', { swarmId: id }, { kind: 'ui' });
    expect(status).toMatchObject({ ok: true, value: { agents: [{ permissionMode: 'plan' }] } });
  } else if (change === 'top') expect(result).toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  else expect(result.ok).toBe(false);
});
it('posts the trust notice with no folder for a top-level session', async () => {
  const r = await rig();
  // Stream sessions bypass trust watching; the terminal session supplies the dialog frame.
  const session = await r.sessions.create({ folderId: r.folder, cwd: r.dir });
  r.move();
  const fixture = JSON.parse(readFileSync(new URL('../../core/tasks/fixtures/trust-dialog.json', import.meta.url), 'utf8')) as { frame: string };
  r.sessions.write(session.id, fixture.frame);
  expect(r.post).toHaveBeenCalledWith(expect.objectContaining({ folderId: null, sessionId: session.id, origin: 'tasks:trust' }));
});
it('refuses task_start from a session whose leaf is at the top level', async () => {
  const r = await rig();
  r.move();
  const result = await r.commands.invoke('task_start', { source: 'task' }, { kind: 'mcp', sessionId: r.session.id, folderId: r.folder });
  expect(result).toMatchObject({ ok: false, error: { message: 'the caller session must have a folder' } });
});
it.each(['task_start', 'swarm_start'] as const)('places a launch of the assistant in the folder that the user approved: %s', async (id) => {
  const r = await rig();
  const registry = new AssistantRegistry({ db: r.db, tree: r.tree });
  registry.begin(r.session.id, r.folder);
  const chosen = r.tree.createFolder({ titleSource: 'user', title: 'chosen' }).id;
  r.commands.register({
    id: 'session_create', title: 'create', description: 'create', input: z.any(), ui: false, mcp: false, mcpExempt: 'test',
    run: async ({ folderId }: { folderId: string }) => {
      const { id: surfaceId } = await r.sessions.create({ folderId, cwd: r.dir, launchPath: 'stream-json' });
      return { sessionId: surfaceId, leafId: r.tree.createLeaf({ titleSource: 'user', title: 'task', parentId: folderId, surfaceType: 'claude-session', surfaceId }).id };
    },
  } as never);
  const own = { kind: 'mcp', sessionId: r.session.id, folderId: r.folder, toolSet: 'assistant' } as const;
  const input = id === 'task_start' ? { source: 'task' } : { definition: { version: 1, goal: 'task', budget: { usdTotal: 2 }, agents: [{ name: 'a', prompt: '/sleep 10000', workspace: 'scratch' }] }, parentFolderId: chosen };
  expect(await r.commands.invoke(id, input, derivedCaller(requireAssistant(own, registry), chosen)), 'the start in the chosen folder').toMatchObject({ ok: true });
  expect(r.tree.children(chosen), 'the folder of the start').toHaveLength(1);
  expect(r.tree.children(r.folder), 'the folder of the assistant').toEqual([]);
});
