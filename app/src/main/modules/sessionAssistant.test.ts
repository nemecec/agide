import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import { CommandRegistry, type Caller } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { HeldApprovalBroker } from '../../core/hooks/approvals/HeldApprovalBroker';
import { InMemoryHookEndpoint } from '../../core/hooks/index';
import { FakeProvider } from '../../core/isolation/FakeProvider';
import { IsolationProviders } from '../../core/isolation/providerRegistry';
import { HttpAppMcpServer } from '../../core/mcp/HttpAppMcpServer';
import { SqliteSessionStore } from '../../core/session/index';
import { LaunchContributors } from '../../core/session/launchContributions';
import { openStore } from '../../core/store/index';
import { SqliteTreeService, TreeSealedError } from '../../core/tree/index';
import * as permissionsModule from './permissions';
import * as profileModule from './profile';
import { init, type AssistantResume } from './session';

/**
 * The refusals of the session module around the sessions of the personal assistant (0054 section 6.2), over the real session
 * service with a mocked `node-pty`. Its processes have the pid 0, so every one of them exits by its callback before the module ends.
 */

const ui: Caller = { kind: 'ui' };

let dir: string;
let work: string;
let close: (() => Promise<void>) | undefined;

const pty = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node-pty', () => pty);
/** The exits of the processes that run. */
const running = new Set<() => void>();

/** With `listen` the app MCP server listens, so a launch gives its session a grant. */
async function start({ listen = false } = {}) {
  const db = openStore(join(dir, 'test.db'));
  const ctx = { db, commands: new CommandRegistry(), events: createAppEventBus(), dataDir: dir };
  const profile = await profileModule.init(ctx);
  const tree = new SqliteTreeService(db);
  const registry = new AssistantRegistry({ db, tree });
  const launch = new LaunchContributors();
  const permissions = permissionsModule.init(ctx, { profile: profile.service, launch });
  const hooks = new InMemoryHookEndpoint();
  const approvals = new HeldApprovalBroker({ endpoint: hooks, waitMinutes: () => 1 });
  const mcp = new HttpAppMcpServer(ctx.commands, { folderRefused: (_sessionId, folderId) => tree.get(folderId)?.sealedBy === 'assistant' });
  if (!listen) vi.spyOn(mcp, 'start').mockResolvedValue({ port: 4321 });
  profile.service.store.updateSettings(profile.service.id, { hooks: { transport: 'inbox-dir' } } as never);
  const handle = await init(ctx, { tree, mcp, hooks, approvals, profile: profile.service, permissions: permissions.service, launch, registry });
  close = async () => {
    for (const exit of [...running]) exit();
    await handle.dispose?.();
    await mcp.stop();
    approvals.dispose();
    await permissions.dispose?.();
    await profile.dispose?.();
    db.close();
    close = undefined;
  };
  return { handle, tree, registry, commands: ctx.commands, db, mcp };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'assistant-session-'));
  work = mkdtempSync(join(tmpdir(), 'assistant-work-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'config'));
  vi.stubEnv('AGIDE_CLAUDE_BIN', process.execPath);
  vi.useFakeTimers();
  const provider = new FakeProvider({
    sessionFilesDir: join(dir, 'sessions'),
    command: (launch, spec) => ({ file: process.execPath, args: launch.args, cwd: work, env: spec.profile.env }),
  });
  vi.spyOn(IsolationProviders.prototype, 'get').mockImplementation((id) => Object.assign(provider, { id }));
  pty.spawn.mockReset();
  pty.spawn.mockImplementation(() => ({
    pid: 0,
    onData: vi.fn(),
    onExit: (callback: (event: { exitCode: number }) => void) => {
      const exit = (): void => {
        running.delete(exit);
        callback({ exitCode: 0 });
      };
      running.add(exit);
    },
  }));
});

afterEach(async () => {
  try {
    await close?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  } finally {
    running.clear();
    removeTrees(dir, work);
  }
});

type SessionCase = 'the present session' | 'a former session' | 'a row without a session';

/** A rig whose registry holds the session `helper` as the case says. The launches are counted from its return on. */
async function rigWith(kind: SessionCase) {
  let rig = await start();
  const folderId = rig.tree.createFolder({ titleSource: 'user', title: 'Assistant' }).id;
  rig.registry.begin('helper', folderId);
  if (kind !== 'a row without a session') {
    await rig.handle.service.create({ id: 'helper', folderId, cwd: work });
    rig.registry.setLeaf('helper', rig.tree.createLeaf({ titleSource: 'user', title: 'Assistant', parentId: folderId, surfaceType: 'claude-session', surfaceId: 'helper' }).id);
  }
  if (kind === 'a former session') {
    await close?.();
    rig = await start();
    expect(rig.registry.current, 'no session is the present one after a restart').toBeUndefined();
    expect(rig.handle.service.get('helper')?.status, 'the session is stored with its leaf').toBe('exited');
  }
  pty.spawn.mockClear();
  return { ...rig, folderId };
}

describe('the grant of a session whose leaf moves', () => {
  async function movableRig() {
    const rig = await start({ listen: true });
    const source = rig.tree.createFolder({ titleSource: 'user', title: 'Source' }).id;
    const target = rig.tree.createFolder({ titleSource: 'user', title: 'Target' }).id;
    await rig.handle.service.create({ id: 'ordinary', folderId: source, cwd: work });
    const leaf = rig.tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: source, surfaceType: 'claude-session', surfaceId: 'ordinary' });
    expect(() => rig.mcp.configFor('ordinary'), 'the launch gave the session a grant').not.toThrow();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return { ...rig, leafId: leaf.id, source, target, logged };
  }

  it('goes with the leaf into another folder', async () => {
    const { handle, tree, mcp, leafId, target, logged } = await movableRig();
    const rescope = vi.spyOn(mcp, 'rescope');
    tree.move(leafId, { parentId: target });
    expect(handle.service.get('ordinary')?.folderId, 'the session follows its leaf').toBe(target);
    expect(rescope.mock.calls, 'the grant gets the folder of the leaf').toEqual([['ordinary', target]]);
    expect(() => mcp.configFor('ordinary'), 'the session keeps its grant').not.toThrow();
    expect(logged, 'nothing fails').not.toHaveBeenCalled();
  });

  it('is revoked when the new folder is sealed', async () => {
    const { handle, tree, mcp, leafId, source, target, logged } = await movableRig();
    // Only the handle of the sealed folder moves a leaf into it, and only from a place inside it.
    tree.move(source, { parentId: target });
    tree.seal(target, 'assistant').move(leafId, { parentId: target });
    expect(handle.service.get('ordinary')?.folderId, 'the session follows its leaf').toBe(target);
    expect(() => mcp.configFor('ordinary'), 'the grant of the folder it left is gone').toThrow('has no grant');
    expect(logged, 'the refusal is logged').toHaveBeenCalledTimes(1);
  });

  it('is revoked when the new folder of the session cannot be stored', async () => {
    const { tree, mcp, leafId, target, logged } = await movableRig();
    const failure = new Error('the disk is full');
    vi.spyOn(SqliteSessionStore.prototype, 'save').mockImplementationOnce(() => {
      throw failure;
    });
    tree.move(leafId, { parentId: target });
    expect(tree.get(leafId)?.parentId, 'the leaf is in the new folder').toBe(target);
    expect(() => mcp.configFor('ordinary'), 'the grant of the folder it left is gone').toThrow('has no grant');
    expect(logged.mock.calls, 'the failure is logged').toEqual([[failure]]);
  });
});

describe('commands on a session of the assistant', () => {
  it('are out of scope for another session, also when the session lies in its folder', async () => {
    const { commands, folderId } = await rigWith('the present session');
    const agent: Caller = { kind: 'mcp', sessionId: 'agent', folderId };
    for (const caller of [agent, { ...agent, toolSet: 'default' as const }]) {
      expect(await commands.invoke('session_get', { sessionId: 'helper' }, caller), 'its details').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
      expect(await commands.invoke('session_send_text', { sessionId: 'helper', text: 'hello' }, caller), 'text for its terminal').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
    }
  });

  it('stay out of scope for another session once the session is a former one', async () => {
    const { commands, folderId } = await rigWith('a former session');
    const agent: Caller = { kind: 'mcp', sessionId: 'agent', folderId };
    expect(await commands.invoke('session_get', { sessionId: 'helper' }, agent), 'the row decides, not the present session').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  });

  it('pass for the assistant and for the user', async () => {
    const { commands, folderId } = await rigWith('the present session');
    for (const caller of [{ kind: 'mcp', sessionId: 'helper', folderId, toolSet: 'assistant' } as const, ui]) {
      expect(await commands.invoke('session_get', { sessionId: 'helper' }, caller), `session_get by ${caller.kind}`).toMatchObject({ ok: true, value: { id: 'helper', folderId } });
    }
  });

  it('leave an ordinary session of the folder in scope', async () => {
    const { commands, folderId, handle } = await rigWith('the present session');
    await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'other', folderId, cwd: work, title: 'Work' });
    expect(await commands.invoke('session_get', { sessionId: 'other' }, { kind: 'mcp', sessionId: 'agent', folderId }), 'a session without a row').toMatchObject({ ok: true, value: { id: 'other' } });
  });
});

describe('session_set_mode', () => {
  it('refuses a session of the assistant and keeps its stored mode', async () => {
    const { commands, handle } = await rigWith('the present session');
    expect(await commands.invoke('session_set_mode', { sessionId: 'helper', mode: 'plan' }, ui), 'the refusal').toMatchObject({
      ok: false,
      error: { code: 'refused', message: 'The assistant runs in the mode "default"; its mode does not change' },
    });
    expect(handle.service.get('helper')?.permissionMode, 'the mode of the next launch').toBe('default');
  });
});

describe('session_resume', () => {
  const cases = ['the present session', 'a former session', 'a row without a session'] as const;

  it.each(cases)('refuses %s of the assistant and starts nothing while no assistant module takes it', async (kind) => {
    const { commands } = await rigWith(kind);
    expect(await commands.invoke('session_resume', { sessionId: 'helper' }, ui), 'the refusal').toMatchObject({
      ok: false,
      error: { code: 'refused', message: 'This is a former assistant session; turn the assistant on to start it fresh' },
    });
    expect(pty.spawn, 'no process starts').not.toHaveBeenCalled();
  });

  it.each(cases)('hands %s of the assistant to the assistant module and answers the fresh session', async (kind) => {
    const { commands, handle } = await rigWith(kind);
    const resume = vi.fn<AssistantResume>(async () => ({ sessionId: 'fresh', leafId: 'fresh-leaf', status: 'starting' }));
    handle.setAssistantResume(resume);
    expect(await commands.invoke('session_resume', { sessionId: 'helper' }, ui), 'the answer names the fresh session').toEqual({
      ok: true,
      value: { status: 'starting', sessionId: 'fresh', leafId: 'fresh-leaf' },
    });
    expect(resume.mock.calls, 'the module is asked once, with the session of the leaf').toEqual([['helper']]);
    expect(pty.spawn, 'the session module starts no process itself').not.toHaveBeenCalled();
  });

  it('resumes an ordinary session itself', async () => {
    const { commands, handle, folderId } = await rigWith('the present session');
    const resume = vi.fn<AssistantResume>();
    handle.setAssistantResume(resume);
    await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'other', folderId, cwd: work, title: 'Work' });
    expect(await commands.invoke('session_resume', { sessionId: 'other' }, ui), 'the answer holds the status alone').toEqual({ ok: true, value: { status: 'starting' } });
    expect(resume, 'the assistant module is not asked').not.toHaveBeenCalled();
    expect(pty.spawn, 'one process starts').toHaveBeenCalledTimes(1);
    expect(pty.spawn.mock.lastCall?.[1], 'the process resumes the session').toEqual(expect.arrayContaining(['--resume', 'other']));
  });
});

describe('a session in a sealed folder', () => {
  async function sealedRig() {
    const rig = await start();
    const sealed = rig.tree.createFolder({ titleSource: 'user', title: 'Assistant' }).id;
    const nested = rig.tree.createFolder({ titleSource: 'user', title: 'Nested', parentId: sealed }).id;
    rig.db.prepare("UPDATE tree_nodes SET sealed_by = 'assistant' WHERE id = ?").run(sealed);
    return { ...rig, folders: { 'the sealed folder': sealed, 'a folder inside it': nested } };
  }

  it.each(['the sealed folder', 'a folder inside it'] as const)('is not created in %s: no process, no directory, no row', async (where) => {
    const { commands, handle, tree, folders } = await sealedRig();
    const missing = join(work, 'missing');
    vi.stubEnv('AGIDE_SESSION_CWD', join(missing, 'session'));
    expect(await commands.invoke('session_create', { folderId: folders[where] }, ui), 'the refusal carries the text of the tree').toEqual({
      ok: false,
      error: { code: 'refused', message: new TreeSealedError().message },
    });
    expect(pty.spawn, 'no process starts').not.toHaveBeenCalled();
    expect(existsSync(missing), 'no working directory is made').toBe(false);
    expect(handle.service.list(), 'no session is stored').toEqual([]);
    expect(tree.list().filter((node) => node.kind === 'leaf'), 'the tree has no leaf').toEqual([]);
  });

  it.each(['the sealed folder', 'a folder inside it'] as const)('is not adopted in %s', async (where) => {
    const { handle, folders } = await sealedRig();
    await expect(handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'copy', folderId: folders[where], cwd: work, title: 'Work' }), 'the refusal of the seal').rejects.toBeInstanceOf(TreeSealedError);
    expect(handle.service.list(), 'no session is stored').toEqual([]);
  });
});


it.each([
  [{}, 'app'],
  [{ titleSource: 'agent' }, 'app'],
  [{ title: 'Typed title' }, 'user'],
  [{ title: 'Task title', titleSource: 'external' }, 'external'],
] as const)('stores the source of a created session title: %j', async (input, expected) => {
  const { tree, commands } = await start();
  const folderId = tree.createFolder({ title: 'Work', titleSource: 'user' }).id;
  const result = await commands.invoke('session_create', { folderId, cwd: work, ...input }, ui);
  expect(result.ok, 'session starts').toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  const { leafId } = result.value as { leafId: string };
  expect(tree.get(leafId)?.titleSource, 'created leaf source').toBe(expected);
});

it('stores the supplied source on an adopted session leaf', async () => {
  const { tree, handle } = await start();
  const folderId = tree.createFolder({ title: 'Imports', titleSource: 'user' }).id;
  const { leafId } = await handle.createSessionWithLeaf({ kind: 'adopt', id: 'copy', folderId, cwd: work, title: 'Imported', titleSource: 'external' });
  expect(tree.get(leafId)?.titleSource, 'adopted leaf source').toBe('external');
});
