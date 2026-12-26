import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { HeldApprovalBroker } from '../../core/hooks/approvals/HeldApprovalBroker';
import { InMemoryHookEndpoint } from '../../core/hooks/index';
import { HttpAppMcpServer } from '../../core/mcp/HttpAppMcpServer';
import { ContainerProvider } from '../../core/isolation/ContainerProvider';
import { buildIsolatingProvider } from '../../core/isolation/defaultProviders';
import { FakeProvider } from '../../core/isolation/FakeProvider';
import { IsolationProviders } from '../../core/isolation/providerRegistry';
import { HOOK_FILE_SUFFIX } from '../../core/session/hooks';
import { LaunchContributors } from '../../core/session/launchContributions';
import * as profileLaunch from '../../core/session/profileLaunch';
import { claudeConfigDirOf } from '../../core/profile/claudeLocation';
import { projectFolderOf } from '../../core/session/projectFolder';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/index';
import * as permissionsModule from './permissions';
import * as profileModule from './profile';
import { init } from './session';
import { removeTrees } from '../../core/fixtures/tempTrees';

let dir: string;
let work: string;
let close: (() => Promise<void>) | undefined;

const pty = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node-pty', () => pty);
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), readdirSync: vi.fn(fs.readdirSync) };
});
let exitProcess: (() => void) | undefined;

async function start(currentUid?: () => number, dataDir = dir) {
  const db = openStore(join(dir, 'test.db'));
  const ctx = { db, commands: new CommandRegistry(), events: createAppEventBus(), dataDir };
  const profile = await profileModule.init(ctx);
  const tree = new SqliteTreeService(db);
  const launch = new LaunchContributors();
  const permissions = permissionsModule.init(ctx, { profile: profile.service, launch });
  const hooks = new InMemoryHookEndpoint();
  const approvals = new HeldApprovalBroker({ endpoint: hooks, waitMinutes: () => 1 });
  const mcp = new HttpAppMcpServer(ctx.commands);
  vi.spyOn(mcp, 'start').mockResolvedValue({ port: 4321 });
  profile.service.store.updateSettings(profile.service.id, { hooks: { transport: 'inbox-dir' } } as never);
  const handle = await init(ctx, { tree, mcp, hooks, approvals, profile: profile.service, permissions: permissions.service, launch, ...(currentUid && { currentUid }), registry: new AssistantRegistry({ db, tree }) });
  close = async () => {
    exitProcess?.();
    await handle.dispose?.();
    approvals.dispose();
    await permissions.dispose?.();
    await profile.dispose?.();
    db.close();
    close = undefined;
  };
  return { handle, tree, ctx, profile: profile.service };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adopt-module-'));
  work = mkdtempSync(join(tmpdir(), 'adopt-work-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'config'));
  vi.useFakeTimers();
  vi.stubEnv('AGIDE_CLAUDE_BIN', process.execPath);
  const provider = new FakeProvider({
    sessionFilesDir: join(dir, 'sessions'),
    command: (launch, spec) => ({ file: process.execPath, args: launch.args, cwd: work, env: spec.profile.env }),
  });
  vi.spyOn(IsolationProviders.prototype, 'get').mockImplementation((id) => Object.assign(provider, { id }));
  pty.spawn.mockReturnValue({
    pid: 0,
    onData: vi.fn(),
    onExit: (callback: (event: { exitCode: number }) => void) => {
      exitProcess = () => {
        exitProcess = undefined;
        callback({ exitCode: 0 });
      };
    },
  });
});

afterEach(async () => {
  try {
    await close?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  } finally {
    removeTrees(dir, work);
  }
});

it('reopens the adopted row with its leaf and closes a row without a leaf', async () => {
  const { handle, tree } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imported' });
  const input = { id: 'copy', folderId, cwd: work, title: 'Prior work', forkFrom: 'source', importId: 'job' };
  const result = await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', ...input });
  expect(result, 'the adopted session and its leaf').toMatchObject({ sessionId: 'copy', status: 'exited' });
  handle.service.adopt({ ...input, id: 'orphan' });
  await close?.();
  const reopened = await start();
  expect(reopened.handle.service.get('copy'), 'the owned session after restart').toMatchObject({ ...input, cwd: realpathSync.native(work), status: 'exited' });
  expect(reopened.tree.get(result.leafId), 'the persisted session leaf').toMatchObject({ parentId: folderId, surfaceType: 'claude-session', surfaceId: 'copy' });
  expect(reopened.handle.service.get('orphan'), 'the row without a leaf').toBeUndefined();
});

it('forgets the adopted row if its leaf cannot be created', async () => {
  const { handle, tree } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  vi.spyOn(tree, 'createLeaf').mockImplementationOnce(() => { throw new Error('leaf failed'); });
  await expect(handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'copy', folderId, cwd: work, title: 'Work' }), 'leaf failure reaches the worker').rejects.toThrow('leaf failed');
  const replacement = { kind: 'adopt', titleSource: 'external', id: 'copy', folderId, cwd: work, title: 'Replacement', importId: 'replacement-job' } as const;
  const { leafId } = await handle.createSessionWithLeaf(replacement);
  await close?.();
  const reopened = await start();
  expect(reopened.handle.service.get('copy'), 'the replacement row on disk').toMatchObject({ title: replacement.title, importId: replacement.importId });
  expect(reopened.tree.get(leafId), 'the replacement leaf on disk').toMatchObject({ parentId: folderId, surfaceId: 'copy', title: replacement.title });
});

it.each(['adopt', 'create'] as const)('completes %s when a created subscriber throws', async (kind) => {
  const { handle, tree } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  const failure = new Error('subscriber failed');
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  handle.service.subscribe((event) => {
    if (event.type === 'session.created') throw failure;
  });
  const received = vi.fn();
  handle.service.subscribe(received);
  const { leafId } = await handle.createSessionWithLeaf({ titleSource: 'user', kind, id: 'copy', folderId, cwd: work, title: 'Work' });
  expect(logged, 'the subscriber error').toHaveBeenCalledWith(failure);
  expect(received, 'the next subscriber receives the creation once').toHaveBeenCalledTimes(1);
  expect(received.mock.calls[0]?.[0], 'the delivered session').toMatchObject({ type: 'session.created', session: { id: 'copy' } });
  expect(handle.service.get('copy'), 'the adopted or created row').toMatchObject({ id: 'copy' });
  expect(tree.get(leafId), 'the matching leaf').toMatchObject({ surfaceId: 'copy', parentId: folderId });
});

it('refuses the same app data directory before creating or adopting a row', async () => {
  const { handle, tree, ctx } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  const input = { folderId, cwd: dir, title: 'Work' };
  const events = vi.fn();
  handle.service.subscribe(events);
  expect(await ctx.commands.invoke('session_create', input, { kind: 'ui' }), 'create guard').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  await expect(handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'copy', ...input }), 'adoption guard').rejects.toMatchObject({ code: 'invalid_input', refusal: { kind: 'inside' } });
  expect(handle.service.list(), 'the session list is empty').toEqual([]);
  expect(events, 'subscribers receive no event').not.toHaveBeenCalled();
  expect([handle.insideAppData(dir), handle.insideAppData(work)], 'the check of the assistant directory follows the same rule').toEqual([true, false]);
});

it('asks for a provider only when an adopted directory holds the app data', async () => {
  const { handle, tree } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  const provider = vi.mocked(IsolationProviders.prototype.get);
  provider.mockClear();
  await expect(handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'inside', folderId, cwd: dir, title: 'Inside' })).rejects.toThrow('a session cannot run inside the data directory of the app');
  expect(provider).not.toHaveBeenCalled();
  await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'beside', folderId, cwd: work, title: 'Beside' });
  expect(provider).not.toHaveBeenCalled();
  provider.mockImplementationOnce(() => { throw new Error('provider requested'); });
  await expect(handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'above', folderId, cwd: dirname(dir), title: 'Above' })).rejects.toThrow('provider requested');
  expect(provider).toHaveBeenCalledOnce();
});

it.each(['create', 'adopt'] as const)('checks both real paths for %s', async (kind) => {
  const rootAlias = join(work, 'root');
  const otherAlias = join(work, 'other');
  const inner = join(dir, '..internal');
  mkdirSync(inner);
  symlinkSync(dir, rootAlias);
  symlinkSync(dir, otherAlias);
  symlinkSync(inner, join(work, 'inner'));
  const { handle, tree, ctx } = await start(undefined, rootAlias);
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  for (const cwd of [dir, otherAlias, inner, join(work, 'inner'), otherAlias + '/.', otherAlias + '/..internal/..', join(work, 'inner') + '/..']) {
    const input = { cwd, folderId, title: 'Work' };
    if (kind === 'create') {
      expect(await ctx.commands.invoke('session_create', input, { kind: 'ui' }), cwd).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    } else {
      await expect(handle.createSessionWithLeaf({ titleSource: 'user', kind, id: 'copy', ...input }), cwd).rejects.toMatchObject({ code: 'invalid_input' });
    }
  }
  expect(handle.service.list(), 'the session list is empty').toEqual([]);
  expect(tree.list().filter((node) => node.kind === 'leaf'), 'the tree has no leaf').toEqual([]);
});

it.each(['absolute', 'relative'])('refuses a session whose lexical directory lies inside app data (%s)', async (form) => {
  const { tree, ctx } = await start();
  const target = join(work, 'child');
  mkdirSync(target);
  const link = join(realpathSync.native(dir), 'link');
  symlinkSync(target, link);
  const cwd = (form === 'relative' ? relative(process.cwd(), link) : link) + '/..';
  expect(realpathSync.native(cwd)).toBe(realpathSync.native(work));
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Work' });
  expect(await ctx.commands.invoke('session_create', { folderId, cwd }, { kind: 'ui' })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
});

it('refuses trailing slashes and filesystem aliases of the app data directory', async () => {
  const { tree, ctx } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Work' });
  const path = realpathSync.native(dir);
  const candidates = [path + '/', path.replace('adopt-module-', 'ADOPT-MODULE-')];
  if (process.platform === 'darwin') candidates.push('/System/Volumes/Data' + path);
  for (const cwd of candidates.filter(existsSync)) {
    expect(await ctx.commands.invoke('session_create', { folderId, cwd }, { kind: 'ui' }), cwd)
      .toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
});

it('refuses a default directory under app data before making it', async () => {
  const { tree, ctx } = await start();
  const cwd = join(dir, 'missing', 'default');
  vi.stubEnv('AGIDE_SESSION_CWD', cwd);
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Work' });
  expect(await ctx.commands.invoke('session_create', { folderId }, { kind: 'ui' })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  expect(existsSync(join(dir, 'missing'))).toBe(false);
});

it('stores an absolute canonical working directory at admission', async () => {
  const rig = await start();
  const link = join(work, 'alias');
  symlinkSync(work, link);
  await adoptFork(rig, relative(process.cwd(), link) + '/.');
  expect(rig.handle.service.get('copy')?.cwd, 'the stored directory').toBe(realpathSync.native(work));
});

it.each(['missing', 'file'])('refuses a %s working directory before storing an import', async (kind) => {
  const rig = await start();
  const cwd = join(work, kind);
  if (kind === 'file') writeFileSync(cwd, '');
  await expect(adoptFork(rig, cwd)).rejects.toMatchObject({ code: 'invalid_input' });
  expect(rig.handle.service.list(), 'the session list is empty').toEqual([]);
  expect(rig.tree.list().filter((node) => node.kind === 'leaf'), 'the tree has no leaf').toEqual([]);
});

it('creates the default working directory for an ordinary session', async () => {
  const { tree, ctx } = await start();
  const cwd = join(work, 'default', 'session');
  vi.stubEnv('AGIDE_SESSION_CWD', cwd);
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Work' });
  expect(await ctx.commands.invoke('session_create', { folderId }, { kind: 'ui' })).toMatchObject({ ok: true });
  expect(existsSync(cwd), 'the default directory exists').toBe(true);
});

it('publishes the same bounded plain title in the row, leaf, tree event and session details', async () => {
  const { tree, ctx, handle } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  const title = 'A\tB\u202e' + 'x'.repeat(4095);
  const prefix = 'A B\\u{202E}';
  const expected = prefix + 'x'.repeat(4096 - prefix.length);
  const created = vi.fn();
  tree.subscribe(created);
  const { leafId } = await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'copy', folderId, cwd: work, title });
  expect(handle.service.get('copy')?.title, 'the row title').toBe(expected);
  expect(tree.get(leafId)?.title, 'the leaf title').toBe(expected);
  expect(created).toHaveBeenCalledWith(expect.objectContaining({ node: expect.objectContaining({ title: expected }) }));
  expect(await ctx.commands.invoke('session_get', { sessionId: 'copy' }, { kind: 'ui' })).toMatchObject({ ok: true, value: { title: expected } });
});

it.each([
  ['lone surrogate', 'A\ud800B', 'A\ufffdB'],
  ['ANSI only', '\x1b[31m\x1b[0m', 'Claude session'],
  ['whitespace only', '  \t\n', 'Claude session'],
])('publishes the same title throughout adoption for %s', async (_label, title, expected) => {
  const { tree, ctx, handle } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  const events = vi.fn();
  handle.service.subscribe(events);
  const { leafId } = await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'copy', folderId, cwd: work, title });
  expect(events).toHaveBeenCalledTimes(1);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'session.created', session: expect.objectContaining({ title: expected }) }));
  expect(ctx.db.prepare('SELECT title FROM sessions WHERE id = ?').get('copy')).toEqual({ title: expected });
  expect(tree.get(leafId)?.title).toBe(expected);
  expect(await ctx.commands.invoke('session_get', { sessionId: 'copy' }, { kind: 'ui' })).toMatchObject({ ok: true, value: { title: expected } });
});

function idle() {
  writeFileSync(join(dir, 'session-events', 'copy', 'start' + HOOK_FILE_SUFFIX), JSON.stringify({ hook_event_name: 'SessionStart' }));
  vi.advanceTimersByTime(50);
}

function childPath(config: string, cwd: string) {
  const project = join(config, 'projects', projectFolderOf(realpathSync(cwd)));
  mkdirSync(project, { recursive: true });
  return join(project, 'copy.jsonl');
}

async function adoptFork({ handle, tree }: Awaited<ReturnType<typeof start>>, cwd = work) {
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Imports' });
  await handle.createSessionWithLeaf({ titleSource: 'user', kind: 'adopt', id: 'copy', forkFrom: 'source', importId: 'job', folderId, cwd, title: 'Work' });
  return folderId;
}

it('refuses a child name that resolves to an existing transcript in the admission folder', async () => {
  const rig = await start();
  const file = childPath(join(dir, 'config'), work);
  writeFileSync(join(dirname(file), 'CoPy.jsonl'), '');
  if (!existsSync(file)) writeFileSync(file, '');
  await expect(adoptFork(rig)).rejects.toMatchObject({ code: 'invalid_input' });
  expect(rig.handle.service.list()).toEqual([]);
});

it('checks the child path without listing a directory during fork admission', async () => {
  const rig = await start();
  const file = childPath(join(dir, 'config'), work);
  vi.mocked(readdirSync).mockClear();
  vi.mocked(lstatSync).mockClear();
  await adoptFork(rig);
  expect(readdirSync, 'directory listings during admission').not.toHaveBeenCalled();
  expect(vi.mocked(lstatSync).mock.calls.map(([path]) => path), 'paths checked during admission').toContain(file);
});

it.skipIf(process.getuid?.() === 0)('refuses a fork when the child directory is inaccessible', async () => {
  const rig = await start();
  const project = dirname(childPath(join(dir, 'config'), work));
  chmodSync(project, 0);
  try {
    await expect(adoptFork(rig)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(rig.handle.service.list(), 'stored sessions').toEqual([]);
  } finally {
    chmodSync(project, 0o700);
  }
});

it('checks the launch folder at exit after the profile folder changes at idle', async () => {
  const rig = await start();
  const cwd = join(work, 'link');
  const real = join(work, 'actual');
  mkdirSync(real);
  symlinkSync(real, cwd);
  await adoptFork(rig, cwd);
  await rig.handle.service.resume('copy');
  idle();
  expect(rig.handle.service.get('copy'), 'idle without a child file').toMatchObject({ status: 'idle', forkFrom: 'source' });
  rig.profile.store.updateSettings(rig.profile.id, { claudeConfig: { mode: 'directory', path: join(dir, 'elsewhere') } });
  writeFileSync(childPath(join(dir, 'config'), real), '');
  exitProcess!();
  expect(rig.handle.service.get('copy')?.forkFrom, 'the durable child in the launch folder').toBeUndefined();
});

it.each(['resume', 'idle', 'exit'])('uses the launch configuration for the %s transcript check', async (when) => {
  const rig = await start();
  await adoptFork(rig);
  const settings = rig.profile.settings();
  let reads = 0;
  vi.spyOn(rig.profile, 'settings').mockImplementation(() => {
    const path = join(dir, 'config-' + ++reads);
    if (when === 'resume' && reads % 2 === 1) writeFileSync(childPath(path, work), '');
    return { ...settings, claudeConfig: { mode: 'directory', path } };
  });
  await rig.handle.service.resume('copy');
  const [, args, options] = pty.spawn.mock.lastCall!;
  const child = childPath(options.env.CLAUDE_CONFIG_DIR, work);
  if (when === 'resume') {
    const expected = existsSync(child) ? ['--resume', 'copy'] : ['--resume', 'source'];
    expect(args.slice(0, 2), 'the transcript in the process configuration selects the arguments').toEqual(expected);
  } else {
    if (when === 'idle') writeFileSync(child, '');
    idle();
    if (when === 'exit') {
      writeFileSync(child, '');
      exitProcess!();
    }
    expect(rig.handle.service.get('copy')?.forkFrom, 'the process configuration contains the child').toBeUndefined();
  }
});

it.each(['create', 'resume'])('selects the provider, configuration, hook and coordination arguments from one revision on %s', async (action) => {
  const rig = await start();
  const folderId = await adoptFork(rig);
  const settings = rig.profile.settings();
  const path = join(dir, 'revision-1');
  writeFileSync(childPath(path, work), '');
  let revision = 0;
  vi.spyOn(rig.profile, 'settings').mockImplementation(() => {
    revision++;
    return {
      ...settings, claudeConfig: { mode: 'directory', path: join(dir, 'revision-' + revision) },
      isolation: { ...settings.isolation, provider: revision === 1 ? 'srt' : 'local' },
      hooks: { transport: 'http', approvalWaitMinutes: revision },
      coord: { cliCrossSession: revision === 1 },
    };
  });
  const lookup = vi.mocked(IsolationProviders.prototype.get);
  lookup.mockClear();
  if (action === 'resume') await rig.handle.service.resume('copy');
  else await rig.handle.service.create({ id: 'new', folderId, cwd: work });
  const [, args, options] = pty.spawn.mock.lastCall!;
  expect(lookup.mock.calls).toEqual([['srt']]);
  expect(options.env.CLAUDE_CONFIG_DIR).toBe(path);
  expect(args.slice(0, 3)).toEqual([...(action === 'resume' ? ['--resume', 'copy'] : ['--session-id', 'new']), '--permission-mode']);
  const launch = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
  expect(launch.hooks.PermissionRequest[0].hooks[0].timeout).toBe(120);
  expect(launch.crossSessionInbound).toBeUndefined();
  expect(launch.permissions.deny).not.toContain('ListAgents');
});

it('uses the profile mount directory for the container and transcript lookup', () => {
  const paths = { profileData: dir, home: work };
  const expected = join(dir, 'fixture-mount');
  vi.spyOn(profileLaunch, 'containerClaudeDir').mockImplementation((dataDir) => join(dataDir, 'fixture-mount'));
  const container = buildIsolatingProvider('container', {
    dataDir: paths.profileData, sessionFilesDir: join(dir, 'sessions'), options: () => ({}), appState: { root: '/nonexistent/app' },
  }, {});
  if (!(container instanceof ContainerProvider)) throw new Error('expected the container provider');
  expect(container.options.claudeConfigDir).toBe(expected);
  expect(claudeConfigDirOf({ ok: true, provider: 'container', claudeConfig: { mode: 'cli-default' } }, paths)).toBe(expected);
});

it.each(['container', 'ssh', 'openshell'] as const)('checks the unnamed profile host transcript location for %s', async (provider) => {
  vi.stubEnv('AGIDE_USER_DATA', dir);
  const rig = await start();
  rig.profile.store.updateSettings(rig.profile.id, { isolation: { provider } });
  await adoptFork(rig);
  const container = buildIsolatingProvider('container', {
    dataDir: rig.ctx.dataDir, sessionFilesDir: join(rig.ctx.dataDir, 'sessions'), options: () => ({}), appState: { root: '/nonexistent/app' },
  }, {});
  if (!(container instanceof ContainerProvider)) throw new Error('expected the container provider');
  writeFileSync(childPath(join(dir, 'config'), work), '');
  await rig.handle.service.resume('copy');
  idle();
  expect(rig.handle.service.get('copy')?.forkFrom, 'the configured host folder cannot complete the fork').toBe('source');
  writeFileSync(childPath(container.options.claudeConfigDir, work), '');
  exitProcess!();
  expect(rig.handle.service.get('copy')?.forkFrom, 'only a container can use its mounted transcript').toBe(provider === 'container' ? undefined : 'source');
});

it.each(['another owner', 'link', 'directory'])('keeps the fork for a child with %s', async (kind) => {
  const rig = await start(kind === 'another owner' ? () => process.getuid!() + 1 : undefined);
  await adoptFork(rig);
  const child = childPath(join(dir, 'config'), work);
  if (kind === 'directory') mkdirSync(child);
  else if (kind === 'link') {
    writeFileSync(join(work, 'target'), '');
    symlinkSync(join(work, 'target'), child);
  } else writeFileSync(child, '');
  await rig.handle.service.resume('copy');
  idle();
  exitProcess!();
  expect(rig.handle.service.get('copy')?.forkFrom, 'the child must be an owned regular file').toBe('source');
});

it('excludes import fields from public commands and events', async () => {
  const rig = await start();
  const events: unknown[] = [];
  rig.ctx.events.onAny((event) => { if ('session' in event) events.push(event.session); });
  const folderId = await adoptFork(rig);
  const internal = rig.handle.service.get('copy')!;
  expect(internal, 'the worker reads both import fields').toMatchObject({ forkFrom: 'source', importId: 'job' });
  const { forkFrom: _parent, importId: _job, ...visible } = internal;
  const { commands } = rig.ctx;
  for (const caller of [{ kind: 'ui' }, { kind: 'mcp', sessionId: 'agent', folderId }] as const) {
    expect(await commands.invoke('session_get', { sessionId: 'copy' }, caller), 'public session details').toEqual({ ok: true, value: visible });
    expect(await commands.invoke('session_list', {}, caller), 'public session list').toEqual({ ok: true, value: [visible] });
  }
  expect(await commands.invoke('session_read_output', { sessionId: 'copy' }, { kind: 'ui' }), 'terminal output metadata').toEqual({
    ok: true, value: { session: visible, data: '' },
  });
  await rig.handle.service.resume('copy');
  idle();
  exitProcess!();
  expect(events, 'created, starting, idle, exited and process exit').toHaveLength(5);
  for (const session of events) {
    expect(session, 'public event identifies the session').toMatchObject({ id: 'copy' });
    expect(session, 'public event omits the fork parent').not.toHaveProperty('forkFrom');
    expect(session, 'public event omits the import job').not.toHaveProperty('importId');
  }
});

it.runIf(process.getuid!() !== 0)('starts although a session without a leaf cannot be closed, and closes it at the first start that can', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { handle, tree } = await start();
  const { id: folderId } = tree.createFolder({ titleSource: 'user', title: 'Project' });
  handle.service.adopt({ id: 'alone', folderId, cwd: work, title: 'No leaf' });
  const locked = join(dir, 'session-events', 'alone', 'locked');
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, 'file'), '');
  chmodSync(locked, 0o000);
  try {
    await close?.();
    for (const attempt of ['first', 'second']) {
      const again = await start();
      expect(again.handle.service.get('alone'), `the ${attempt} start keeps the session that it cannot close`).toBeDefined();
      expect(errors, `the ${attempt} start logs the error`).toHaveBeenCalled();
      errors.mockClear();
      await close?.();
    }
  } finally { chmodSync(locked, 0o700); }
  const last = await start();
  expect(last.handle.service.get('alone'), 'the session goes once its inbox can be removed').toBeUndefined();
});
