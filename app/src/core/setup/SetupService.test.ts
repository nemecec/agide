import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import { registerTreeCommands } from '../commands/treeCommands';
import { createAppEventBus } from '../events/index';
import { removeTempDirs } from '../fixtures/tempTrees';
import { SURFACE_CLAUDE_SESSION, SURFACE_PROFILE_SETUP } from '../surfaces/types';
import { CopyEngine } from './copy/CopyEngine';
import { tempDir, write } from './copy/copyFixtures';
import { nodeCopyFs } from './copy/fsPort';
import { SetupError, SetupService } from './SetupService';
import { flush, SetupRig } from './setupRig';
import { FileSetupStateStore, MemorySetupStateStore } from './stateStore';
import { STEP_IDS, type StepId } from './types';

afterEach(() => removeTempDirs());

const stateOf = (service: SetupService, id: StepId): string | undefined => service.status().steps.find((step) => step.id === id)?.state;

describe('SetupService at start', () => {
  it('does nothing for a profile that uses the tool credentials of the environment', async () => {
    const rig = new SetupRig({ settings: { tools: { mode: 'inherit' } } });
    const service = await rig.start();
    const status = service.status();
    expect(status, 'no setup for the milestone 1 default').toEqual({ needed: false, steps: [], allSet: true });
    expect(rig.tree.list(), 'no folder or leaf').toEqual([]);
    expect(rig.items(), 'no reminder').toEqual([]);
    expect(rig.checksRun, 'no tool check runs').toEqual([]);
    expect(rig.state.read(), 'no marker written').toEqual({});
  });

  it('seeds the folder at the top, one leaf and one low reminder per open step, and writes the marker', async () => {
    const rig = new SetupRig();
    await rig.start();
    const [folder] = rig.tree.children(null);
    expect(folder?.title, 'folder title names the profile').toBe('Set up Work');
    const leaves = rig.tree.children(folder?.id ?? null);
    expect(leaves.map((leaf) => (leaf.kind === 'leaf' ? [leaf.surfaceType, leaf.surfaceId] : [])), 'leaves in table order').toEqual(
      ['login', 'git', 'copy', 'github', 'ssh'].map((id) => [SURFACE_PROFILE_SETUP, id]),
    );
    expect(leaves.map((leaf) => leaf.title), 'leaf titles are the step titles').toEqual([
      'Sign in to Claude',
      'Set the git identity',
      'Copy settings from a Claude folder',
      'Sign in to GitHub',
      'Choose an ssh key',
    ]);
    const items = rig.items();
    expect(items, 'one reminder per step').toHaveLength(5);
    for (const item of items) {
      expect({ kind: item.kind, urgency: item.urgency, source: item.source, folderId: item.folderId, textAuthor: item.textAuthor }, `${item.message} is a low app reminder at the top level`).toEqual({
        kind: 'reminder',
        urgency: 'low',
        source: 'app',
        folderId: null,
        textAuthor: 'app',
      });
      expect(item.dedupeKey, 'dedupe key per step').toBe(`setup:${(item.payload as { step: string }).step}`);
      expect(leaves.some((leaf) => leaf.id === item.linkNodeId), 'the reminder links to a step leaf').toBe(true);
    }
    expect(rig.state.read().seededAt, 'marker is an ISO time').toMatch(/^2026-12-07T10:\d\d:\d\d\.\d{3}Z$/);
    expect(rig.inbox.unreadCount(), 'low reminders never count as unread').toBe(0);
  });

  it('puts the new folder before the folders that exist', async () => {
    const rig = new SetupRig();
    rig.tree.createFolder({ titleSource: 'user', title: 'Existing' });
    await rig.start();
    expect(rig.folderTitles(), 'setup folder first').toEqual(['Set up Work', 'Existing']);
  });

  it('creates nothing for a step that is done and does not run the git or copy steps through a tool', async () => {
    const rig = new SetupRig({ login: { ok: true, detail: 'Signed in with claude.ai.' }, settings: { tools: { mode: 'isolated', git: { userName: 'A B', userEmail: 'a@b.test' } } } });
    const service = await rig.start();
    const status = service.status();
    expect(status.steps.map((step) => [step.id, step.state]), 'states after the checks').toEqual([
      ['login', 'done'],
      ['git', 'done'],
      ['copy', 'open'],
      ['github', 'open'],
      ['ssh', 'open'],
    ]);
    expect(status.steps[0]?.detail, 'sign-in detail passes through').toBe('Signed in with claude.ai.');
    expect(rig.openMessages(), 'reminders only for steps that are not done').toEqual(['Choose an ssh key', 'Copy settings from a Claude folder', 'Sign in to GitHub']);
    expect(status.allSet, 'the required steps are done').toBe(true);
    expect(status.steps.find((step) => step.id === 'login')?.leafId, 'a done step gets no leaf').toBeUndefined();
  });

  it('seeds nothing again with the marker present, even when leaves and reminders were deleted', async () => {
    const rig = new SetupRig();
    const first = await rig.start();
    rig.tree.remove(rig.tree.children(null)[0]!.id);
    first.dispose();
    const before = rig.items().length;
    const second = await rig.start();
    expect(rig.tree.list(), 'the folder is not recreated at a later start').toEqual([]);
    expect(rig.items(), 'no reminder is posted at a later start').toHaveLength(before);
    expect(rig.items().filter((item) => item.state !== 'done'), 'the dismissed reminders stay dismissed').toEqual([]);
    expect(second.status().steps.every((step) => step.state === 'skipped'), 'every step reads as skipped').toBe(true);
  });

  it('keeps a dismissed step skipped across starts and does not post it again', async () => {
    const rig = new SetupRig();
    const first = await rig.start();
    const ssh = first.status().steps.find((step) => step.id === 'ssh')!;
    rig.inbox.resolve(ssh.itemId!, 'dismissed');
    expect(stateOf(first, 'ssh'), 'dismissed is skipped').toBe('skipped');
    first.dispose();
    const second = await rig.start();
    expect(stateOf(second, 'ssh'), 'still skipped after a start').toBe('skipped');
    expect(rig.items().filter((item) => item.state !== 'done' && (item.payload as { step: string }).step === 'ssh'), 'no new ssh reminder').toEqual([]);
    expect(second.status().steps.find((step) => step.id === 'ssh')?.leafId, 'the leaf stays').toBeDefined();
  });

  it('emits setup.changed with the status only when it changed', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const count = rig.events.filter((event) => event.type === 'setup.changed').length;
    service.status();
    service.status();
    expect(rig.events.filter((event) => event.type === 'setup.changed'), 'unchanged status is not repeated').toHaveLength(count);
    expect(count, 'start announced the status').toBeGreaterThan(0);
  });
});

describe('the held focus request', () => {
  it('focuses the login leaf once, at the first status call after seeding', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    expect(service.folder(), 'recorded setup folder').toBe(rig.tree.children(null)[0]?.id);
    await flush();
    expect(rig.focused(), 'nothing is focused before the renderer asks').toEqual([]);
    const status = service.status();
    await flush();
    expect(rig.focused(), 'the login leaf is focused').toEqual([status.steps[0]?.leafId]);
    service.status();
    await flush();
    expect(rig.focused(), 'a second call does not focus again').toHaveLength(1);
  });

  it('is emitted at the end of seeding when the renderer asked before', async () => {
    const rig = new SetupRig();
    const service = new SetupService(rig.deps());
    service.status();
    await service.started;
    await flush();
    expect(rig.focused(), 'focus follows the seeding').toHaveLength(1);
  });

  it('focuses the first open step when the login is done', async () => {
    const rig = new SetupRig({ login: { ok: true } });
    const service = await rig.start();
    const status = service.status();
    await flush();
    expect(rig.focused(), 'the git leaf is the first open step').toEqual([status.steps.find((step) => step.id === 'git')?.leafId]);
  });

  it('does not focus at a start with the marker', async () => {
    const rig = new SetupRig();
    (await rig.start()).dispose();
    rig.invoked.length = 0;
    const second = await rig.start();
    second.status();
    await flush();
    expect(rig.focused(), 'only the first start focuses').toEqual([]);
  });
});

describe('done steps and reminders', () => {
  it('resolves the reminder with acted when the settings make the step done', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const git = service.status().steps.find((step) => step.id === 'git')!;
    rig.settings = { ...rig.settings, tools: { mode: 'isolated', git: { userName: 'A B', userEmail: 'a@b.test' } } };
    const status = service.status();
    expect(status.steps.find((step) => step.id === 'git'), 'git is done and has no open reminder').toMatchObject({ state: 'done' });
    expect(status.steps.find((step) => step.id === 'git')?.itemId, 'no open reminder id').toBeUndefined();
    expect(rig.inbox.get(git.itemId!)).toMatchObject({ state: 'done', resolution: 'acted' });
  });

  it('marks the copy step done from the copy record and the ssh step from the key', async () => {
    const rig = new SetupRig();
    const service = await rig.start({ fs: { ...nodeCopyFs, stat: (path) => path === '/s' || path === '/k.pub' ? { kind: 'file', size: 0, mode: 0o600 } : nodeCopyFs.stat(path) } });
    rig.settings = { ...rig.settings, tools: { mode: 'isolated', ssh: { agentSocket: '/s', publicKeyFile: '/k.pub' } } };
    rig.state.update({ copy: { appliedAt: '2026-12-07T11:00:00.000Z', source: '/x' } });
    expect([stateOf(service, 'copy'), stateOf(service, 'ssh')], 'both done').toEqual(['done', 'done']);
    expect(rig.openMessages(), 'both reminders resolved').not.toContain('Choose an ssh key');
  });

  it('turns the login done when the check passes and resolves its reminder', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const itemId = service.status().steps[0]?.itemId;
    rig.login = { ok: true, detail: 'Signed in with claude.ai.' };
    const status = await service.check(['login']);
    expect(status.steps[0], 'login done').toMatchObject({ id: 'login', state: 'done' });
    expect(rig.inbox.get(itemId!), 'reminder acted').toMatchObject({ state: 'done', resolution: 'acted' });
    expect(rig.checksRun.filter((id) => id === 'github'), 'only the asked check ran after the start').toHaveLength(1);
  });

  it('keeps a done github step done by the check and resolves its reminder', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.github = { ok: true };
    const status = await service.check(['github']);
    expect(status.steps.find((step) => step.id === 'github')?.state, 'github done').toBe('done');
  });
});

describe('the login reminder after a lost sign-in', () => {
  it('posts "Sign in to Claude again" and recreates the leaf when the check fails after the step was done', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.login = { ok: true };
    await service.check(['login']);
    const loginLeaf = service.status().steps[0]?.leafId;
    expect(loginLeaf, 'a done login keeps its leaf').toBeDefined();
    rig.tree.remove(loginLeaf!);
    rig.login = { ok: false };
    const status = await service.check(['login']);
    expect(rig.openMessages(), 'the login reminder is back').toContain('Sign in to Claude again');
    expect(status.steps[0], 'login is open again').toMatchObject({ state: 'open' });
    expect(status.steps[0]?.leafId, 'the leaf was recreated').toBeDefined();
    expect(rig.folderTitles(), 'the leaf goes into the folder that exists').toEqual(['Set up Work']);
    expect(rig.inbox.get(status.steps[0]?.itemId ?? '')?.linkNodeId, 'the reminder links to the new leaf').toBe(status.steps[0]?.leafId);
    expect(rig.inbox.unreadCount(), 'still no unread item').toBe(0);
  });

  it('does not post twice for repeated failing checks', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.login = { ok: true };
    await service.check(['login']);
    rig.login = { ok: false };
    await service.check(['login']);
    await service.check(['login']);
    expect(rig.items().filter((item) => item.message === 'Sign in to Claude again' && item.state !== 'done'), 'one open reminder').toHaveLength(1);
  });

  it('posts nothing when the login was never done, and does not re-post a lost GitHub sign-in', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    await service.check(['login']);
    expect(rig.openMessages(), 'the first reminder stays the only login reminder').not.toContain('Sign in to Claude again');
    rig.github = { ok: true };
    await service.check(['github']);
    rig.github = { ok: false };
    const status = await service.check(['github']);
    expect(status.steps.find((step) => step.id === 'github')?.state, 'a lost GitHub sign-in is skipped, not re-posted').toBe('skipped');
    expect(rig.openMessages(), 'no GitHub reminder').not.toContain('Sign in to GitHub');
  });

  it('does not post again once the user dismissed the new reminder', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.login = { ok: true };
    await service.check(['login']);
    rig.login = { ok: false };
    const again = (await service.check(['login'])).steps[0]!;
    rig.inbox.resolve(again.itemId!, 'dismissed');
    const status = await service.check(['login']);
    expect(status.steps[0]?.state, 'dismissed re-post is skipped').toBe('skipped');
  });
});

describe('deleted leaves and folders', () => {
  it('dismisses the open reminder of a deleted leaf and shows the step as skipped', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const copy = service.status().steps.find((step) => step.id === 'copy')!;
    rig.tree.remove(copy.leafId!);
    expect(rig.inbox.get(copy.itemId!), 'reminder dismissed').toMatchObject({ state: 'done', resolution: 'dismissed' });
    const after = service.status().steps.find((step) => step.id === 'copy')!;
    expect(after.state, 'step is skipped').toBe('skipped');
    expect(after.leafId, 'the leaf is gone').toBeUndefined();
    expect(rig.openMessages(), 'the other reminders stay').toHaveLength(4);
  });

  it('dismisses every reminder when the folder is deleted', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.tree.remove(rig.tree.children(null)[0]!.id);
    expect(rig.openMessages(), 'no open reminder remains').toEqual([]);
    const status = service.status();
    expect(status.folderId, 'no folder').toBeUndefined();
    expect(status.steps.every((step) => step.state === 'skipped'), 'all steps skipped').toBe(true);
  });
});

describe('setup_open', () => {
  it('recreates the folder, the leaves and the reminders of steps that are not done, skipped ones included, and focuses the first', async () => {
    const rig = new SetupRig({ settings: { tools: { mode: 'isolated', git: { userName: 'A B', userEmail: 'a@b.test' } } } });
    const service = await rig.start();
    rig.tree.remove(rig.tree.children(null)[0]!.id);
    rig.invoked.length = 0;
    const result = await service.open();
    expect(rig.folderTitles(), 'folder is back').toEqual(['Set up Work']);
    expect(result.status.steps.map((step) => [step.id, step.state, step.leafId !== undefined]), 'git stays done without a leaf; the others are open with leaves').toEqual([
      ['login', 'open', true],
      ['git', 'done', false],
      ['copy', 'open', true],
      ['github', 'open', true],
      ['ssh', 'open', true],
    ]);
    expect(rig.openMessages(), 'reminders for the steps that are not done').toEqual(['Choose an ssh key', 'Copy settings from a Claude folder', 'Sign in to Claude', 'Sign in to GitHub']);
    expect(result.focusedNodeId, 'the login leaf is focused').toBe(result.status.steps[0]?.leafId);
    expect(rig.focused(), 'the focus command ran').toEqual([result.focusedNodeId]);
  });

  it('is a no-op the second time and writes the marker when the profile was never seeded', async () => {
    const rig = new SetupRig({ state: { seededAt: '2026-12-01T00:00:00.000Z' } });
    const service = await rig.start();
    expect(rig.tree.list(), 'a seeded profile starts without leaves').toEqual([]);
    await service.open();
    const count = rig.tree.list().length;
    const items = rig.items().length;
    await service.open();
    expect(rig.tree.list(), 'second call adds no node').toHaveLength(count);
    expect(rig.items(), 'second call adds no reminder').toHaveLength(items);
    expect(rig.state.read().seededAt, 'existing marker kept').toBe('2026-12-01T00:00:00.000Z');
  });

  it('does nothing for a profile without setup', async () => {
    const rig = new SetupRig({ settings: { tools: { mode: 'inherit' } } });
    const service = await rig.start();
    const result = await service.open();
    expect(result, 'no focus and no setup').toEqual({ status: { needed: false, steps: [], allSet: true } });
    expect(rig.tree.list(), 'nothing created').toEqual([]);
  });
});

describe('the login terminal', () => {
  it('creates the session in the setup folder, focuses the step leaf and opens the terminal beside it', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.invoked.length = 0;
    const status = service.status();
    const result = await service.loginStart();
    const create = rig.invoked.find((call) => call.id === 'session_create');
    expect(create?.input, 'session in the setup folder, in the login directory').toEqual({ folderId: status.folderId, cwd: '/cwd', title: 'Claude login', titleSource: 'app' });
    expect(result.reused, 'a new session').toBe(false);
    const after = rig.invoked.filter((call) => call.id === 'ui_focus_node' || call.id === 'ui_open_to_side').slice(-2);
    expect(after, 'step leaf in front, terminal beside it').toEqual([
      { id: 'ui_focus_node', input: { nodeId: status.steps[0]?.leafId } },
      { id: 'ui_open_to_side', input: { nodeId: result.leafId } },
    ]);
  });

  it('shows the login session that is still alive instead of starting another', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const first = await service.loginStart();
    const second = await service.loginStart();
    expect(second, 'same session and leaf').toEqual({ ...first, reused: true });
    expect(rig.invoked.filter((call) => call.id === 'session_create'), 'one session created').toHaveLength(1);
  });

  it('is not a session of an agent that runs in the setup folder', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const { folderId } = service.status();
    const agent = await rig.sessions.create({ folderId: folderId!, cwd: '/work', title: 'Agent' });
    rig.tree.createLeaf({ titleSource: 'user', title: 'Agent', parentId: folderId!, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: agent.id });
    await rig.sessions.create({ folderId: rig.tree.createFolder({ titleSource: 'user', title: 'Project' }).id, cwd: '/cwd', title: 'Agent in the login directory' });
    expect(rig.timers.pending.size, 'neither its session nor one in the login directory of another folder starts a poll of the login').toBe(0);
    const started = await service.loginStart();
    expect([started.reused, started.sessionId === agent.id], 'a login terminal is started beside the agent').toEqual([false, false]);
    expect(await service.loginStart(), 'the login terminal is shown again').toEqual({ ...started, reused: true });
    await rig.sessions.stop(started.sessionId);
    await flush();
    const runs = rig.checksRun.length;
    await rig.sessions.stop(agent.id);
    await flush();
    expect(rig.checksRun, 'the exit of the agent checks no login').toHaveLength(runs);
  });

  it('starts a new session when the earlier one has exited', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const first = await service.loginStart();
    await rig.sessions.stop(first.sessionId);
    const second = await service.loginStart();
    expect(second.reused, 'the exited session is not reused').toBe(false);
    expect(second.sessionId, 'new session').not.toBe(first.sessionId);
  });

  it('recreates the folder and the login leaf when they are missing', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.tree.remove(rig.tree.children(null)[0]!.id);
    const result = await service.loginStart();
    expect(rig.folderTitles(), 'folder recreated').toEqual(['Set up Work']);
    expect(rig.tree.get(result.leafId)?.parentId, 'terminal in the new folder').toBe(rig.tree.children(null)[0]?.id);
  });

  it('refuses for a profile without setup and reports a failing session start', async () => {
    const inherit = new SetupRig({ settings: { tools: { mode: 'inherit' } } });
    await expect((await inherit.start()).loginStart(), 'no setup').rejects.toThrow('environment');
    const rig = new SetupRig();
    const service = await rig.start({
      invoke: async () => ({ ok: false, error: { code: 'failed', message: 'launch refused' } }),
    });
    await expect(service.loginStart(), 'the command error reaches the caller').rejects.toThrow('launch refused');
  });
});

describe('polling while the login terminal runs', () => {
  it('checks the login every interval while a login session runs and stops once it is signed in', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    await service.loginStart();
    expect(rig.timers.pending.size, 'a poll is scheduled').toBe(1);
    const runs = rig.checksRun.filter((id) => id === 'login').length;
    rig.timers.fire();
    await flush();
    expect(rig.checksRun.filter((id) => id === 'login'), 'the tick ran the login check').toHaveLength(runs + 1);
    expect(rig.checksRun.filter((id) => id === 'github'), 'the tick runs no GitHub check').toHaveLength(1);
    expect(rig.timers.pending.size, 'the next tick is scheduled').toBe(1);
    rig.login = { ok: true };
    rig.timers.fire();
    await flush();
    expect(rig.timers.pending.size, 'no tick after the sign-in').toBe(0);
    expect(service.status().steps[0]?.state, 'login done').toBe('done');
  });

  it('stops polling when the login session exits and checks once more', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const login = await service.loginStart();
    const runs = rig.checksRun.length;
    rig.login = { ok: true };
    await rig.sessions.stop(login.sessionId);
    await flush();
    expect(rig.checksRun.length, 'a check ran at the exit').toBeGreaterThan(runs);
    expect(rig.timers.pending.size, 'no poll without a running session').toBe(0);
    expect(service.status().steps[0]?.state, 'the exit check turned the step done').toBe('done');
  });

  it('does not poll without a login session and stops on dispose', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    expect(rig.timers.pending.size, 'no session, no poll').toBe(0);
    await service.loginStart();
    service.dispose();
    expect(rig.timers.pending.size, 'dispose clears the poll').toBe(0);
  });
});

describe('ssh, copy and the GitHub command', () => {
  it('stores the ssh key after checking the paths and the file', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    expect(() => service.setSsh({ agentSocket: 'rel', publicKeyFile: '/etc/hosts' }), 'relative socket').toThrow('absolute');
    expect(() => service.setSsh({ agentSocket: '/s', publicKeyFile: '/definitely/missing.pub' }), 'missing key file').toThrow('does not exist');
    expect(() => service.setSsh({ agentSocket: '/s\n', publicKeyFile: '/etc/hosts' }), 'control character').toThrow('control character');
    service.setSsh({ agentSocket: '/run/agent.sock', publicKeyFile: '/etc/hosts' });
    expect(rig.settings.tools, 'stored').toMatchObject({ mode: 'isolated', ssh: { agentSocket: '/run/agent.sock', publicKeyFile: '/etc/hosts' } });
    expect(stateOf(service, 'ssh'), 'a missing socket needs attention').toBe('open');
  });

  it('refuses ssh for a profile that uses the tools of the environment', async () => {
    const rig = new SetupRig({ settings: { tools: { mode: 'inherit' } } });
    expect(() => (new SetupService(rig.deps())).setSsh({ agentSocket: '/s', publicKeyFile: '/etc/hosts' }), 'inherit').toThrow('environment');
  });

  it('gives the command with the profile gh folder, quoted for a path with a space and a quote', async () => {
    const rig = new SetupRig();
    const service = await rig.start({ githubConfigDir: () => "/p/it's here/tools/gh" });
    expect(service.githubInfo().command, 'quoted folder and the insecure storage flag').toBe(`GH_CONFIG_DIR='/p/it'\\''s here/tools/gh' GIT_CONFIG_GLOBAL='/p/tools/gitconfig' gh auth login --insecure-storage`);
    expect(service.githubInfo().inAppLogin, 'no spawner in this rig').toBe(false);
  });

  it('answers the in-app sign-in as unavailable without a spawner', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    expect(service.githubLoginStart(), 'failed with a plain message').toMatchObject({ state: 'failed' });
    expect(rig.events.at(-1), 'the event carries it').toMatchObject({ type: 'setup.github_login', state: 'failed' });
  });
});

describe('the in-app GitHub sign-in', () => {
  it('runs gh with the profile environment, shows the code, and resolves the reminder when the check passes', async () => {
    const rig = new SetupRig({ withSpawn: true });
    const service = await rig.start();
    const github = service.status().steps.find((step) => step.id === 'github')!;
    expect(service.githubInfo().inAppLogin, 'the sign-in is available').toBe(true);
    expect(service.githubLoginStart(), 'waiting').toEqual({ state: 'waiting' });
    expect(rig.spawned[0]?.env, 'profile tools, the profile gh folder, no browser opened by gh').toMatchObject({ PATH: '/bin', GH_CONFIG_DIR: '/p/tools/gh', GH_BROWSER: '/usr/bin/true', BROWSER: '/usr/bin/true', GH_PROMPT_DISABLED: '1' });
    rig.processes[0]?.print('! One-time code (4DB4-08D2) copied to clipboard\nOpen this URL to continue in your web browser: https://github.com/login/device\n');
    expect(rig.events.at(-1), 'the code reaches the renderer through the event').toEqual({ type: 'setup.github_login', state: 'waiting', code: '4DB4-08D2', url: 'https://github.com/login/device' });
    rig.github = { ok: true };
    rig.processes[0]?.exit(0);
    await flush();
    expect(rig.events.at(-1), 'the sign-in ended as done').toEqual({ type: 'setup.github_login', state: 'done' });
    expect(rig.inbox.get(github.itemId!), 'the reminder was resolved as acted').toMatchObject({ state: 'done', resolution: 'acted' });
    expect(rig.events.filter((event) => event.type === 'setup.changed').at(-1), 'the status was announced').toMatchObject({ status: { steps: expect.arrayContaining([expect.objectContaining({ id: 'github', state: 'done' })]) } });
  });

  it('leaves the reminder open when gh exits with an error, and cancels only its own child', async () => {
    const rig = new SetupRig({ withSpawn: true });
    const service = await rig.start();
    service.githubLoginStart();
    rig.processes[0]?.exit(1);
    await flush();
    expect(rig.events.at(-1), 'failed').toMatchObject({ type: 'setup.github_login', state: 'failed' });
    expect(service.status().steps.find((step) => step.id === 'github')?.state, 'the step stays open').toBe('open');
    service.githubLoginStart();
    expect(service.githubLoginCancel(), 'cancelled').toEqual({ cancelled: true });
    expect(rig.processes.map((process) => process.killed), 'only the running child was killed').toEqual([0, 1]);
    expect(service.githubLoginCancel(), 'nothing to cancel').toEqual({ cancelled: false });
  });

  it('kills a running sign-in when the service is disposed', async () => {
    const rig = new SetupRig({ withSpawn: true });
    const service = await rig.start();
    service.githubLoginStart();
    service.dispose();
    expect(rig.processes[0]?.killed, 'child ended at dispose').toBe(1);
  });
});

describe('the setup state and the profile settings', () => {
  it('seeds without changing the settings of the profile', async () => {
    const rig = new SetupRig();
    const before = rig.settings;
    await rig.start();
    expect(rig.settings, 'the settings are the very object they were: no update was made').toBe(before);
    expect(rig.state.read().seededAt, 'the marker went to the state store').toBeDefined();
  });

  it('writes the copy record to the state store with the real path of the source, and marks the step done', async () => {
    const root = tempDir('state');
    const source = join(root, 'src');
    const target = join(root, 'target');
    write(join(source, 'CLAUDE.md'), 'notes');
    write(join(root, 'x', 'keep'), '');
    const rig = new SetupRig();
    const before = rig.settings;
    const engine = new CopyEngine({ fs: nodeCopyFs, home: join(root, 'home'), env: {}, now: () => new Date('2026-12-07T12:00:00.000Z'), target: () => target, others: () => [], hasRunningSession: () => false });
    const service = await rig.start({ copy: engine });
    const result = service.copyApply({ source: `${root}/x/../src`, items: ['CLAUDE.md'], mcpServers: [], replace: false });
    expect(result.copied, 'copied').toEqual(['CLAUDE.md']);
    expect(rig.state.read().copy, 'the record names the real source and the time').toEqual({ appliedAt: '2026-12-07T12:00:00.000Z', source });
    expect(rig.settings, 'the settings are untouched').toBe(before);
    expect(stateOf(service, 'copy'), 'the step is done').toBe('done');
    expect(Object.keys(result), 'the record time and path stay out of the result').not.toContain('appliedAt');
  });
});

describe('setup_open with a step', () => {
  it('recreates only that step: its leaf and the folder, its reminder, and shows the leaf', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.tree.remove(rig.tree.children(null)[0]!.id);
    rig.invoked.length = 0;
    const result = await service.open('github');
    const github = result.status.steps.find((step) => step.id === 'github')!;
    expect(rig.folderTitles(), 'the folder is back').toEqual(['Set up Work']);
    expect(result.status.steps.filter((step) => step.leafId !== undefined).map((step) => step.id), 'only the leaf of that step exists').toEqual(['github']);
    expect(rig.openMessages(), 'only that reminder is open').toEqual(['Sign in to GitHub']);
    expect(github.state, 'the step reads as open').toBe('open');
    expect([result.focusedNodeId, rig.focused()], 'the leaf is focused and named in the result').toEqual([github.leafId, [github.leafId]]);
    expect(result.status.steps.filter((step) => step.id !== 'github').every((step) => step.state === 'skipped'), 'the other steps stay skipped').toBe(true);
  });

  it('does not post a skipped step again when another step is opened', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const ssh = service.status().steps.find((step) => step.id === 'ssh')!;
    rig.inbox.resolve(ssh.itemId!, 'dismissed');
    const items = rig.items().length;
    const leaves = rig.tree.list().length;
    const result = await service.open('github');
    expect(rig.items(), 'no reminder is posted').toHaveLength(items);
    expect(rig.tree.list(), 'no leaf is created').toHaveLength(leaves);
    expect(result.status.steps.find((step) => step.id === 'ssh')?.state, 'the skipped step stays skipped').toBe('skipped');
    expect(rig.openMessages(), 'its reminder stays dismissed').not.toContain('Choose an ssh key');
  });

  it('posts the reminder of the opened step when it was dismissed and leaves the other dismissed step alone', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    for (const id of ['github', 'ssh'] as const) rig.inbox.resolve(service.status().steps.find((step) => step.id === id)!.itemId!, 'dismissed');
    const result = await service.open('github');
    expect(result.status.steps.map((step) => [step.id, step.state]).filter(([id]) => id === 'github' || id === 'ssh'), 'github open again, ssh skipped').toEqual([['github', 'open'], ['ssh', 'skipped']]);
    expect(rig.openMessages(), 'github is posted again, ssh is not').toContain('Sign in to GitHub');
    expect(rig.openMessages(), 'ssh is not posted').not.toContain('Choose an ssh key');
  });

  it('creates nothing for a step that has its leaf and reminder, and shows its leaf', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const login = service.status().steps[0]!;
    const items = rig.items().length;
    const nodes = rig.tree.list().length;
    const result = await service.open('login');
    expect([rig.items().length, rig.tree.list().length], 'nothing created').toEqual([items, nodes]);
    expect(result.focusedNodeId, 'the existing leaf is focused').toBe(login.leafId);
  });

  it('creates the leaf of a done step and no reminder for it', async () => {
    const rig = new SetupRig({ login: { ok: true } });
    const service = await rig.start();
    expect(service.status().steps[0]?.leafId, 'a done step has no leaf after seeding').toBeUndefined();
    const result = await service.open('login');
    expect(result.status.steps[0], 'leaf, done, no reminder').toMatchObject({ id: 'login', state: 'done' });
    expect(result.focusedNodeId, 'the leaf is focused').toBe(result.status.steps[0]?.leafId);
    expect(result.status.steps[0]?.itemId, 'no open reminder').toBeUndefined();
  });

  it('shows nothing for a step the profile does not have', async () => {
    const rig = new SetupRig({ settings: { claudeConfig: { mode: 'cli-default' } } });
    const service = await rig.start();
    const nodes = rig.tree.list().length;
    const result = await service.open('copy');
    expect(result.focusedNodeId, 'no leaf to show').toBeUndefined();
    expect(rig.tree.list(), 'nothing created').toHaveLength(nodes);
  });
});

describe('a profile that uses the Claude folder of the CLI', () => {
  const cli = { claudeConfig: { mode: 'cli-default' } } as const;

  it('has no copy step: no leaf, no reminder, not in the status and not in allSet', async () => {
    const rig = new SetupRig({ settings: cli, login: { ok: true }, state: {} });
    const service = await rig.start();
    const status = service.status();
    expect(status.steps.map((step) => step.id), 'the other steps').toEqual(['login', 'git', 'github', 'ssh']);
    const folder = rig.tree.children(null)[0]!;
    expect(rig.tree.children(folder.id).map((leaf) => (leaf.kind === 'leaf' ? leaf.surfaceId : '')), 'no copy leaf').toEqual(['git', 'github', 'ssh']);
    expect(rig.items().map((item) => (item.payload as { step: string }).step), 'no copy reminder').not.toContain('copy');
    rig.settings = { ...rig.settings, tools: { mode: 'isolated', git: { userName: 'A B', userEmail: 'a@b.test' } } };
    expect(service.status().allSet, 'the required steps decide').toBe(true);
  });

  it('answers the copy commands with a plain refusal', async () => {
    const rig = new SetupRig({ settings: cli });
    const service = await rig.start();
    for (const [name, work] of [
      ['sources', () => service.copySources()],
      ['preview', () => service.copyPreview('/x')],
      ['apply', () => service.copyApply({ source: '/x', items: ['CLAUDE.md'], mcpServers: [], replace: false })],
    ] as const) {
      expect(work, `${name} is refused`).toThrow(SetupError);
      try {
        work();
      } catch (error) {
        expect((error as SetupError).code, `${name} code`).toBe('not_applicable');
      }
    }
    expect(rig.state.read().copy, 'nothing recorded').toBeUndefined();
  });

  it('reproduces the review finding: a profile switched to the CLI folder dismisses the open copy reminder and keeps its leaf', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const copy = service.status().steps.find((step) => step.id === 'copy')!;
    rig.settings = { ...rig.settings, claudeConfig: { mode: 'cli-default' } };
    expect(service.status().steps.map((step) => step.id), 'no copy step').toEqual(['login', 'git', 'github', 'ssh']);
    expect(rig.inbox.get(copy.itemId!), 'the copy reminder is dismissed').toMatchObject({ state: 'done', resolution: 'dismissed' });
    expect(rig.tree.get(copy.leafId!), 'the leaf stays').toBeDefined();
    await service.open();
    expect(rig.openMessages(), 'setup_open does not post it again').not.toContain('Copy settings from a Claude folder');
    expect(rig.openMessages(), 'the other reminders stay open').toEqual(['Choose an ssh key', 'Set the git identity', 'Sign in to Claude', 'Sign in to GitHub']);
  });

  it('reproduces the review finding: a profile switched to the tools of the environment dismisses every open reminder and keeps the leaves', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const before = service.status().steps;
    expect(rig.openMessages(), 'every step has an open reminder').toHaveLength(5);
    rig.settings = { ...rig.settings, tools: { mode: 'inherit' } };
    expect(service.status(), 'no steps').toMatchObject({ needed: false, steps: [] });
    expect(rig.openMessages(), 'every reminder is dismissed').toEqual([]);
    for (const step of before) {
      expect(rig.inbox.get(step.itemId!), `the reminder of ${step.id}`).toMatchObject({ state: 'done', resolution: 'dismissed' });
      expect(rig.tree.get(step.leafId!), `the leaf of ${step.id} stays`).toBeDefined();
    }
    await service.check();
    await service.open();
    expect(rig.openMessages(), 'nothing is posted again').toEqual([]);
  });
});

describe('the GitHub commands of a profile with the tools of the environment', () => {
  it('refuse the command text and the in-app sign-in', async () => {
    const rig = new SetupRig({ settings: { tools: { mode: 'inherit' } }, withSpawn: true });
    const service = await rig.start();
    expect(() => service.githubInfo(), 'command text').toThrow('environment');
    expect(() => service.githubLoginStart(), 'in-app sign-in').toThrow('environment');
    expect(rig.spawned, 'gh was not started').toEqual([]);
  });
});

describe('dispose while work is in flight', () => {
  const held = (): { gate: Promise<void>; release: () => void } => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  };

  it('does not write to the inbox, schedule a timer or run a check after a held check finishes', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    await service.loginStart();
    const login = service.status().steps[0]!;
    const { gate, release } = held();
    rig.runners.claude = async () => {
      rig.checksRun.push('login');
      await gate;
      return { ok: true };
    };
    rig.timers.fire();
    await flush();
    const events = rig.events.length;
    service.dispose();
    expect(rig.timers.pending.size, 'nothing pending right after dispose').toBe(0);
    release();
    await flush();
    await flush();
    expect(rig.inbox.get(login.itemId!), 'the login reminder was not resolved by the late result').toMatchObject({ state: 'new' });
    expect(rig.events.length, 'nothing was announced').toBe(events);
    expect(rig.timers.pending.size, 'no timer was scheduled').toBe(0);
    const runs = rig.checksRun.length;
    await service.check();
    expect(rig.checksRun, 'a check asked after dispose runs no tool').toHaveLength(runs);
  });

  it('does not start the poll when the login terminal finishes starting after dispose', async () => {
    const rig = new SetupRig();
    const { gate, release } = held();
    const service = await rig.start({
      invoke: async (id, input) => {
        if (id === 'ui_open_to_side') await gate;
        return rig.deps().invoke(id, input);
      },
    });
    const starting = service.loginStart();
    await flush();
    service.dispose();
    release();
    await starting;
    expect(rig.timers.pending.size, 'no poll after dispose').toBe(0);
  });

  it('does not seed when the start checks finish after dispose', async () => {
    const rig = new SetupRig();
    const { gate, release } = held();
    rig.runners.claude = async () => {
      await gate;
      return { ok: false };
    };
    const service = new SetupService(rig.deps());
    await flush();
    service.dispose();
    release();
    await service.started;
    expect(rig.tree.list(), 'no folder was created').toEqual([]);
    expect(rig.state.read(), 'no marker was written').toEqual({});
  });

  it('reproduces the review finding: setup_open queued behind a held check does nothing after dispose', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    for (const step of service.status().steps) if (step.itemId !== undefined) rig.inbox.resolve(step.itemId, 'dismissed');
    const { gate, release } = held();
    rig.runners.claude = async () => {
      await gate;
      return { ok: false };
    };
    const checking = service.check(['login']);
    const opening = service.open();
    await flush();
    service.dispose();
    const focused = rig.focused().length;
    release();
    await checking;
    const opened = await opening;
    expect(rig.openMessages(), 'no reminder was posted again').toEqual([]);
    expect(rig.focused(), 'nothing was focused').toHaveLength(focused);
    expect(opened.focusedNodeId, 'the answer names no focus').toBeUndefined();
  });

  it('neither focuses the step nor opens the terminal when the session starts after dispose', async () => {
    const rig = new SetupRig();
    const { gate, release } = held();
    const service = await rig.start({
      invoke: async (id, input) => {
        if (id === 'session_create') await gate;
        return rig.deps().invoke(id, input);
      },
    });
    const starting = service.loginStart();
    await flush();
    service.dispose();
    release();
    const started = await starting;
    expect(started.sessionId, 'the session that was started is named').toBeTruthy();
    expect(rig.invoked.map((call) => call.id), 'only the session was created').toEqual(['ui_get_context', 'session_create']);
  });

  it('does not open the terminal beside the leaf when dispose comes while the leaf is focused', async () => {
    const rig = new SetupRig();
    const { gate, release } = held();
    const service = await rig.start({
      invoke: async (id, input) => {
        if (id === 'ui_focus_node') await gate;
        return rig.deps().invoke(id, input);
      },
    });
    const starting = service.loginStart();
    await flush();
    service.dispose();
    release();
    await starting;
    expect(rig.invoked.map((call) => call.id), 'no terminal beside the leaf').toEqual(['ui_get_context', 'session_create', 'ui_focus_node']);
  });

  it('announces no result of a GitHub sign-in whose check finishes after dispose', async () => {
    const rig = new SetupRig({ withSpawn: true });
    const service = await rig.start();
    const { gate, release } = held();
    rig.runners.gh = async () => {
      await gate;
      return { ok: true };
    };
    service.githubLoginStart();
    rig.processes[0]?.exit(0);
    await flush();
    service.dispose();
    const events = rig.events.length;
    release();
    await flush();
    await flush();
    expect(rig.events.slice(events), 'no done or failed after dispose').toEqual([]);
  });
});

describe('the folder of the setup', () => {
  const seededAt = '2026-12-01T00:00:00.000Z';
  const createdIn = (rig: SetupRig): unknown => (rig.invoked.find((call) => call.id === 'session_create')?.input as { folderId?: string } | undefined)?.folderId;
  const addLeaf = (rig: SetupRig, parentId: string | null, step: StepId): string => rig.tree.createLeaf({ titleSource: 'user', title: step, parentId, surfaceType: SURFACE_PROFILE_SETUP, surfaceId: step }).id;

  /** A folder at the top level that its own agent gives the title of the setup folder, through the command the agent has. */
  const lookalike = async (rig: SetupRig): Promise<string> => {
    const { id } = rig.tree.createFolder({ titleSource: 'user', title: 'Project', index: 0 });
    const registry = new CommandRegistry();
    registerTreeCommands(registry, { tree: rig.tree, events: createAppEventBus() });
    const renamed = await registry.invoke('ui_rename_node', { nodeId: id, title: 'Set up Work' }, { kind: 'mcp', sessionId: 's1', folderId: id });
    expect(renamed, 'the agent renames the folder of its own scope').toMatchObject({ ok: true });
    return id;
  };

  it.each([
    ['the sign-in', (service: SetupService) => service.loginStart()],
    ['setup_open', (service: SetupService) => service.open()],
    ['setup_open with a step', (service: SetupService) => service.open('login')],
  ])('is not a folder that an agent gave its title: %s goes into a folder of its own', async (_name, act) => {
    const rig = new SetupRig();
    const service = await rig.start();
    rig.tree.remove(service.status().folderId!);
    const project = await lookalike(rig);
    rig.invoked.length = 0;
    await act(service);
    const own = service.status().folderId;
    expect(rig.tree.children(project), 'the folder of the agent holds no step leaf and no terminal').toEqual([]);
    expect([own === project, rig.tree.get(own!)?.parentId], 'the setup has another folder at the top level').toEqual([false, null]);
    expect([undefined, own], 'a login session runs in the setup folder only').toContain(createdIn(rig));
  });

  it('is not a folder that an agent gave its title when a lost sign-in is posted again', async () => {
    const rig = new SetupRig({ login: { ok: false } });
    const service = await rig.start();
    rig.login = { ok: true };
    await service.check(['login']);
    rig.tree.remove(service.status().folderId!);
    const project = await lookalike(rig);
    rig.login = { ok: false };
    const status = await service.check(['login']);
    expect(rig.openMessages(), 'the reminder is back').toEqual(['Sign in to Claude again']);
    expect(rig.tree.children(project), 'the folder of the agent holds no step leaf').toEqual([]);
    expect(rig.tree.get(status.steps[0]!.leafId!)?.parentId, 'the login leaf is in the setup folder').toBe(status.folderId);
  });

  it('is not a folder that an agent gave its title before the first seeding', async () => {
    const rig = new SetupRig();
    const project = await lookalike(rig);
    const service = await rig.start();
    expect(rig.tree.children(project), 'the folder of the agent stays empty').toEqual([]);
    expect(rig.tree.children(service.status().folderId!), 'the leaves are in the folder the service made').toHaveLength(5);
  });

  it('stays the same without its leaves, after a rename, a move below another folder and a restart', async () => {
    const rig = new SetupRig();
    const first = await rig.start();
    const folderId = first.status().folderId!;
    for (const leaf of rig.tree.children(folderId)) rig.tree.remove(leaf.id);
    rig.tree.rename(folderId, 'My setup', 'user');
    rig.tree.move(folderId, { parentId: rig.tree.createFolder({ titleSource: 'user', title: 'Archive' }).id });
    expect(first.status().folderId, 'found in the same run').toBe(folderId);
    first.dispose();
    const second = await rig.start();
    const nodes = rig.tree.list().length;
    await second.loginStart();
    expect(createdIn(rig), 'the login session goes into the folder the service made').toBe(folderId);
    expect(rig.tree.list(), 'the login leaf and the terminal are the only new nodes').toHaveLength(nodes + 2);
  });

  it('is made again after its removal, and the new one is known after a restart', async () => {
    const rig = new SetupRig();
    const first = await rig.start();
    const deleted = first.status().folderId!;
    rig.tree.remove(deleted);
    expect(first.status().folderId, 'no folder after the removal').toBeUndefined();
    const made = (await first.open('login')).status.folderId!;
    expect(made, 'another folder').not.toBe(deleted);
    first.dispose();
    rig.tree.remove(rig.tree.children(made)[0]!.id);
    const second = await rig.start();
    expect(second.status().folderId, 'the folder made last').toBe(made);
  });

  it('does not follow a step leaf that the user moves into another folder', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const { folderId, steps } = service.status();
    const project = rig.tree.createFolder({ titleSource: 'user', title: 'Project', index: 0 }).id;
    rig.tree.move(steps[4]!.leafId!, { parentId: project });
    await service.loginStart();
    expect(createdIn(rig), 'the login session goes into the setup folder').toBe(folderId);
    expect(rig.tree.children(project).map((node) => node.id), 'the moved leaf stays where the user put it').toEqual([steps[4]!.leafId]);
    rig.tree.remove(folderId!);
    expect(service.status().folderId, 'the folder with the moved leaf does not take its place').toBeUndefined();
    service.dispose();
    expect((await rig.start()).status().folderId, 'nor after a restart').toBeUndefined();
  });

  it.each([
    ['the sign-in', (service: SetupService) => service.loginStart()],
    ['setup_open', (service: SetupService) => service.open()],
    ['setup_open with a step', (service: SetupService) => service.open('login')],
  ])('gets the leaf of a step back that the user moved into another folder: %s makes no second one', async (_name, act) => {
    const rig = new SetupRig();
    const service = await rig.start();
    const { folderId, steps } = service.status();
    const leafId = steps[0]!.leafId!;
    rig.tree.move(leafId, { parentId: rig.tree.createFolder({ titleSource: 'user', title: 'Project', index: 0 }).id });
    await act(service);
    expect(rig.tree.list().filter((node) => node.kind === 'leaf' && node.surfaceId === 'login').map((node) => node.id), 'one login leaf, the one that the reminder links').toEqual([leafId]);
    expect(rig.tree.children(folderId!)[0]?.id, 'it is the first leaf of the setup folder').toBe(leafId);
    expect(rig.focused().at(-1), 'and it is shown').toBe(leafId);
  });

  it('keeps the reminder of a step whose leaf it holds when another leaf of the step is deleted', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    const project = rig.tree.createFolder({ titleSource: 'user', title: 'Project' }).id;
    for (const step of ['login', 'git'] as const) addLeaf(rig, project, step);
    const open = rig.openMessages();
    rig.tree.remove(project);
    expect(rig.openMessages(), 'every reminder stays open').toEqual(open);
    rig.tree.remove(service.status().steps[0]!.leafId!);
    expect(service.status().steps.map((step) => step.state), 'the leaf in the setup folder takes its reminder along').toEqual(['skipped', 'open', 'open', 'open', 'open']);
  });

  it('is, in a profile without a recorded folder, the one that holds the step leaves, whatever its title and place', async () => {
    const rig = new SetupRig({ state: { seededAt } });
    const folderId = rig.tree.createFolder({ titleSource: 'user', title: 'Renamed', parentId: rig.tree.createFolder({ titleSource: 'user', title: 'Archive' }).id }).id;
    const leaves = STEP_IDS.map((step) => addLeaf(rig, folderId, step));
    rig.tree.move(leaves[4]!, { parentId: null });
    const first = await rig.start();
    expect(first.status().folderId, 'the folder of the leaves').toBe(folderId);
    expect(rig.state.read(), 'its id is not recorded').toEqual({ seededAt });
    first.dispose();
    expect((await rig.start()).status().folderId, 'found again after a restart').toBe(folderId);
  });

  it('is not a folder of an agent once the user has removed the step leaf that lay there', async () => {
    const rig = new SetupRig({ state: { seededAt } });
    const project = rig.tree.createFolder({ titleSource: 'user', title: 'Project' }).id;
    const leaf = addLeaf(rig, project, 'login');
    const first = await rig.start();
    expect(first.status().folderId, 'the folder counts while it holds the leaf').toBe(project);
    rig.tree.remove(leaf);
    expect(first.status().folderId, 'and no more without it').toBeUndefined();
    const made = (await first.open('git')).status.folderId!;
    expect(rig.tree.children(project), 'the next step leaf goes elsewhere').toEqual([]);
    first.dispose();
    const second = await rig.start();
    await second.loginStart();
    expect(createdIn(rig), 'after a restart the login terminal goes into the folder that the service made').toBe(made);
    expect(rig.tree.children(project), 'the folder of the agent stays empty').toEqual([]);
  });

  it('takes in the step leaves of other folders when it is made, so that a step has one leaf', async () => {
    const rig = new SetupRig();
    const first = await rig.start();
    const earlier = first.status().folderId!;
    const leaves = first.status().steps.map((step) => step.leafId);
    const project = rig.tree.createFolder({ titleSource: 'user', title: 'Project' }).id;
    rig.tree.move(leaves[1]!, { parentId: project });
    rig.tree.move(leaves[4]!, { parentId: null });
    first.dispose();
    const second = await rig.start({ state: new MemorySetupStateStore({ seededAt }) });
    expect(second.status().folderId, 'no folder is known with leaves in two').toBeUndefined();
    const moved: string[] = [];
    rig.tree.subscribe((event) => event.type === 'tree.node_moved' && moved.push(event.node.id));
    const { folderId } = (await second.open('login')).status;
    expect(moved, 'each leaf moves once').toEqual(leaves);
    expect(rig.tree.children(folderId!).map((node) => node.id), 'the leaves of every step, in the order of the steps').toEqual(leaves);
    expect(rig.tree.list().filter((node) => node.kind === 'leaf'), 'no leaf is made').toHaveLength(5);
    rig.tree.remove(earlier);
    expect(second.status().steps.map((step) => step.state), 'the removal of the earlier folder dismisses no reminder').toEqual(['open', 'open', 'open', 'open', 'open']);
  });

  it('is, in a profile without a recorded folder, a new one when no single folder holds step leaves', async () => {
    for (const parents of [0, 2]) {
      const rig = new SetupRig({ state: { seededAt } });
      const folders = ['Set up Work', 'Project'].map((title) => rig.tree.createFolder({ titleSource: 'user', title }).id);
      for (const folderId of folders.slice(0, parents)) addLeaf(rig, folderId, 'login');
      const service = await rig.start();
      expect([service.status().folderId, rig.state.read()], `no folder is taken with leaves in ${parents} folders`).toEqual([undefined, { seededAt }]);
      const made = (await service.open('login')).status.folderId!;
      expect(folders, `another folder is made with leaves in ${parents} folders`).not.toContain(made);
      expect(rig.tree.children(made), `it holds one login leaf with leaves in ${parents} folders`).toHaveLength(1);
    }
  });

  it('is used for the whole run when its id cannot be stored, and is found by its leaves after a restart', async () => {
    const rig = new SetupRig({ state: { seededAt } });
    const full = { read: () => ({ seededAt }), update: () => { throw new Error('disk full'); } };
    const first = await rig.start({ state: full });
    await first.open();
    await first.loginStart();
    expect(rig.folderTitles(), 'one folder is made').toEqual(['Set up Work']);
    expect(rig.errors, 'the failed write is reported').toEqual([new Error('disk full')]);
    const { folderId } = first.status();
    first.dispose();
    const second = await rig.start();
    expect(second.status().folderId, 'the folder of the leaves').toBe(folderId);
  });

  it('is recorded again when the state file can be written again, so that the next start does not know the deleted one', async () => {
    const path = join(tempDir('setup-state'), 'setup.json');
    const stored = (): unknown => (JSON.parse(readFileSync(path, 'utf8')) as { folderId?: string }).folderId;
    const rig = new SetupRig();
    const first = await rig.start({ state: new FileSetupStateStore(path) });
    const deleted = first.status().folderId!;
    first.dispose();
    const second = await rig.start({ state: new FileSetupStateStore(path) });
    expect(second.status().folderId, 'known from the file').toBe(deleted);
    rig.tree.remove(deleted);
    // A directory in the place of the file refuses the write.
    renameSync(path, `${path}.kept`);
    mkdirSync(path);
    const made = (await second.open('login')).status.folderId!;
    expect(second.status().folderId, 'the new folder holds for the run').toBe(made);
    expect(rig.errors, 'the failed write is reported once').toHaveLength(1);
    rmdirSync(path);
    renameSync(`${path}.kept`, path);
    expect(stored(), 'the file names the deleted folder').toBe(deleted);
    second.status();
    expect(stored(), 'the file names the new folder').toBe(made);
    const file = statSync(path).ino;
    second.status();
    expect(statSync(path).ino, 'the file is not written again without a change').toBe(file);
    second.dispose();
    for (const leaf of rig.tree.children(made)) rig.tree.remove(leaf.id);
    const third = await rig.start({ state: new FileSetupStateStore(path) });
    await third.loginStart();
    expect(createdIn(rig), 'the login terminal goes into the folder made last').toBe(made);
    expect(rig.folderTitles(), 'no other folder is made').toEqual(['Set up Work']);
  });

  it('has a title of the app, and so have the leaves of its steps', async () => {
    const rig = new SetupRig();
    const { folderId } = (await rig.start()).status();
    const nodes = [rig.tree.get(folderId!)!, ...rig.tree.children(folderId!)];
    expect(nodes.map((node) => node.titleSource), 'the source of the titles of the folder and its leaves').toEqual(nodes.map(() => 'app'));
  });
});

it('reads only the recorded setup folder, excluding a user folder holding a moved step', async () => {
  const empty = new SetupRig({ settings: { tools: { mode: 'inherit' } } });
  expect((await empty.start()).folder(), 'profile without setup').toBeUndefined();
  const rig = new SetupRig(); const service = await rig.start(); const folder = service.folder()!;
  const user = rig.tree.createFolder({ title: 'User', titleSource: 'user' });
  const leaf = rig.tree.children(folder)[0]!;
  rig.tree.move(leaf.id, { parentId: user.id });
  expect(service.folder(), 'moved leaf does not change setup identity').toBe(folder);
  rig.tree.remove(folder);
  expect(service.folder(), 'removed setup folder is absent').toBeUndefined();
});

it('keeps the selection made while setup checks run', async () => {
  const rig = new SetupRig();
  let selected = 'first';
  const focused: unknown[] = [];
  const service = new SetupService(rig.deps({ invoke: async (id, input) => {
    if (id === 'ui_get_context') return { ok: true, value: { 'node.current': selected } };
    if (id === 'ui_focus_node') focused.push(input);
    return { ok: true, value: {} };
  } }));
  selected = 'chosen';
  await service.started;
  service.status();
  await flush();
  expect(focused, 'setup leaves the user selection in place').toEqual([]);
  service.dispose();
});

it('checks login at exit after the unrecorded setup folder loses its step leaves', async () => {
  const rig = new SetupRig();
  const first = await rig.start();
  first.dispose();
  const { folderId: _folder, ...state } = rig.state.read();
  rig.state.read = () => state;
  const service = await rig.start();
  const login = await service.loginStart();
  for (const step of service.status().steps) if (step.leafId) rig.tree.remove(step.leafId);
  const before = rig.checksRun.length;
  rig.login = { ok: true };
  await rig.sessions.stop(login.sessionId);
  await flush();
  expect(rig.checksRun.length).toBeGreaterThan(before);
  expect(stateOf(service, 'login')).toBe('done');
});
