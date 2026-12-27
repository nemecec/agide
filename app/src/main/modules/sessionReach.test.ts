import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { InMemoryHookEndpoint } from '../../core/hooks/index';
import { GrantStore } from '../../core/mcp/grants';
import { defaultPermissionSettings } from '../../core/permissions/defaults';
import { resolveSessionMode } from '../../core/permissions/modeRules';
import type { ModeRequest } from '../../core/permissions/types';
import type { SessionStore } from '../../core/session/SessionStore';
import { openStore } from '../../core/store/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { init } from './session';

/**
 * The session module over the in-memory tree and the grant store, with no process: which agents reach a session whose leaf lies at
 * the top level, and which stored mode a resume refuses. Every way to start a process throws.
 */

const { refuse } = vi.hoisted(() => ({
  refuse: (name: string) => () => {
    throw new Error(`this test starts no process, but ${name} was called`);
  },
}));
vi.mock('node-pty', () => ({ spawn: refuse('node-pty') }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  ...Object.fromEntries(['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync'].map((name) => [name, refuse(name)])),
}));

const SESSION = '33333333-3333-4333-8333-333333333333';
const PERMISSIONS = defaultPermissionSettings({ isDefaultProfile: true });

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'session-reach-'));
  const cwd = mkdtempSync(join(tmpdir(), 'session-reach-cwd-'));
  const db = openStore(':memory:');
  onTestFinished(() => {
    db.close();
    removeTrees(dataDir, cwd);
  });
  const tree = new InMemoryTreeService();
  const first = await boot(db, dataDir, tree);
  onTestFinished(() => first.handle.dispose?.());
  const folder = tree.createFolder({ titleSource: 'user', title: 'A' });
  const { leafId } = await first.handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: SESSION, folderId: folder.id, title: 'Private', cwd });
  /** The module of the next start of the app, over the same database and tree. */
  const restart = async () => {
    await first.handle.dispose?.();
    const next = await boot(db, dataDir, tree);
    onTestFinished(() => next.handle.dispose?.());
    return next;
  };
  return { tree, folder, leafId, restart, ...first };
}

async function boot(db: ReturnType<typeof openStore>, dataDir: string, tree: InMemoryTreeService) {
  const commands = new CommandRegistry();
  const grants = new GrantStore();
  const mcp = {
    start: async () => ({ port: 1 }),
    grant: (id: string, folder: string) => grants.issue(id, folder),
    rescope: (id: string, folder: string) => grants.rescope(id, folder),
    revoke: (id: string) => grants.revoke(id),
    configFor: () => ({ mcpServers: {} }),
  };
  const settings = { isolation: { provider: 'local', options: {} }, claudeConfig: { mode: 'shared' }, tools: { mode: 'shared' }, env: {} };
  const nothing = () => () => undefined;
  const handle = await init({ events: createAppEventBus(), commands, db, dataDir } as never, {
    tree,
    mcp,
    hooks: new InMemoryHookEndpoint(),
    approvals: { holdsDialog: () => false, subscribe: nothing, onClosed: nothing, connect: nothing, onDismissed: nothing, launched: () => undefined, forget: () => undefined, get: () => undefined },
    profile: { id: 'default', settings: () => settings, definition: () => ({ name: 'Default' }) },
    permissions: { settings: () => PERMISSIONS, networkPolicy: () => ({ mode: 'unrestricted' }), resolveMode: (request: ModeRequest) => resolveSessionMode(request, PERMISSIONS, undefined) },
    launch: { list: () => [] },
    registry: new AssistantRegistry({ db, tree }),
  } as never);
  const call = (id: string, input: object, folderId?: string) => commands.invoke(id, input, folderId === undefined ? { kind: 'ui' } : { kind: 'mcp', sessionId: 'agent', folderId });
  const seen = async (folderId?: string) => {
    const got = await call('session_get', { sessionId: SESSION }, folderId);
    const listed = await call('session_list', {}, folderId);
    return { get: got.ok ? 'answered' : got.error.code, listed: listed.ok && (listed.value as { id: string }[]).some((session) => session.id === SESSION) };
  };
  return { handle, grants, call, seen };
}

it('puts a session at the top level in the folder of no agent, and in the reach of the agents of its new folder when it returns', async () => {
  const m = await start();
  const other = m.tree.createFolder({ titleSource: 'user', title: 'B' });
  expect(await m.seen(m.folder.id), 'an agent of its folder').toEqual({ get: 'answered', listed: true });
  expect(m.handle.folderOf(SESSION), 'the folder of the session').toBe(m.folder.id);
  m.tree.move(m.leafId, { parentId: null });
  expect(await m.seen(m.folder.id), 'an agent of the folder it left').toEqual({ get: 'out_of_scope', listed: false });
  expect(await m.seen(), 'the user').toEqual({ get: 'answered', listed: true });
  expect(m.handle.folderOf(SESSION), 'a session at the top level has no folder').toBeUndefined();
  expect(await m.call('session_send_text', { sessionId: SESSION, text: 'hello' }, m.folder.id), 'a text of an agent of the folder it left').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  m.tree.move(m.leafId, { parentId: other.id });
  expect(await m.seen(other.id), 'an agent of the new folder').toEqual({ get: 'answered', listed: true });
  expect(await m.seen(m.folder.id), 'an agent of the first folder').toEqual({ get: 'out_of_scope', listed: false });
});

it('reaches a session whose new folder could not be stored through the folder of its leaf, before and after a restart', async () => {
  const m = await start();
  const other = m.tree.createFolder({ titleSource: 'user', title: 'B' });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  onTestFinished(() => logged.mockRestore());
  const { store } = m.handle.service as unknown as { store: SessionStore };
  const save = vi.spyOn(store, 'save').mockImplementation(() => {
    throw new Error('disk full');
  });
  m.tree.move(m.leafId, { parentId: other.id });
  save.mockRestore();
  expect(m.handle.folderOf(SESSION), 'the folder of the session before the restart').toBe(other.id);
  expect(await m.seen(m.folder.id), 'an agent of the folder it left, before the restart').toEqual({ get: 'out_of_scope', listed: false });
  expect(await m.seen(other.id), 'an agent of the folder of its leaf, before the restart').toEqual({ get: 'answered', listed: true });

  const next = await m.restart();
  expect(next.handle.service.get(SESSION)?.folderId, 'the stored folder').toBe(m.folder.id);
  expect(next.handle.folderOf(SESSION), 'the folder of the session').toBe(other.id);
  expect(await next.seen(m.folder.id), 'an agent of the folder it left').toEqual({ get: 'out_of_scope', listed: false });
  expect(await next.call('session_send_text', { sessionId: SESSION, text: 'hello' }, m.folder.id), 'a text of an agent of the folder it left').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  expect(await next.seen(other.id), 'an agent of the folder of its leaf').toEqual({ get: 'answered', listed: true });
  expect(await next.seen(), 'the user').toEqual({ get: 'answered', listed: true });

  m.tree.move(m.leafId, { parentId: null });
  expect(next.handle.folderOf(SESSION), 'the folder of the session at the top level').toBeUndefined();
  expect(await next.seen(m.folder.id), 'an agent of the stored folder while the leaf lies at the top level').toEqual({ get: 'out_of_scope', listed: false });
  expect(await next.seen(other.id), 'an agent of the folder that the leaf left for the top level').toEqual({ get: 'out_of_scope', listed: false });
  m.tree.move(m.leafId, { parentId: other.id });
  expect(await next.seen(other.id), 'an agent of the folder after a move that is stored').toEqual({ get: 'answered', listed: true });
});

it('ends the grant of a session at the top level, and gives none back at the return', async () => {
  const m = await start();
  m.grants.issue(SESSION, m.folder.id);
  m.tree.move(m.leafId, { parentId: null });
  expect(m.grants.get(SESSION), 'the grant at the top level').toBeUndefined();
  m.tree.move(m.leafId, { parentId: m.folder.id });
  expect(m.grants.get(SESSION), 'the grant after the return, before the next start').toBeUndefined();
});

it('refuses to resume a session in bypass under a provider without limits, names the mode and the way out, and starts nothing', async () => {
  const m = await start();
  m.handle.service.setPermissionMode(SESSION, 'bypassPermissions');
  const resumed = await m.call('session_resume', { sessionId: SESSION });
  expect(resumed, 'the resume').toMatchObject({ ok: false, error: { message: expect.stringContaining('the session is set to the mode bypassPermissions and does not start') } });
  expect(resumed, 'the way out').toMatchObject({ error: { message: expect.stringContaining('Use profile default and resume') } });
  expect(m.handle.service.get(SESSION)?.status, 'the session').toBe('exited');
  expect(m.grants.get(SESSION), 'no grant was issued').toBeUndefined();
});

it('names no resume action for a refused new session', async () => {
  const m = await start();
  const error = await m.handle.service.create({ folderId: m.folder.id, cwd: m.handle.service.get(SESSION)!.cwd, permissionMode: 'bypassPermissions' }).catch((error: Error) => error);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('the session is set to the mode bypassPermissions and does not start');
  expect((error as Error).message).not.toContain('resume');
});

it('checks leaf placement before starting a session', async () => {
  const m = await start();
  let folderId = m.folder.id;
  for (let i = 1; i < 64; i++) folderId = m.tree.createFolder({ title: 'parent', titleSource: 'user', parentId: folderId }).id;
  const create = vi.spyOn(m.handle.service, 'create').mockRejectedValue(new Error('launch reached'));
  await expect(m.handle.createSessionWithLeaf({ kind: 'create', titleSource: 'app', folderId, cwd: '/made-up-session-work' }), 'placement is refused before launch').rejects.toThrow(/top level/);
  expect(create, 'the session process is never started').not.toHaveBeenCalled();
});
