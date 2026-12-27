import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../core/commands/index';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { ensureProfilesRoot, FileProfileStore, profilePaths } from '../../core/profile/index';
import { flush, FakeGithubProcess, ManualTimers } from '../../core/setup/setupRig';
import { hostRunners, type CheckResult, type SetupStatus } from '../../core/setup/index';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

/** The setup module in the real module graph, on a fresh app root, with fake tools and timers. */

const ui: Caller = { kind: 'ui' };

let dir: string;
let work: string;
let app: AppModules | undefined;
const saved = { ...process.env };
const timers = new ManualTimers();
const checks: { login: CheckResult; github: CheckResult; ran: string[] } = { login: { ok: false }, github: { ok: false }, ran: [] };
const processes: FakeGithubProcess[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'setup-module-')));
  work = realpathSync(mkdtempSync(join(tmpdir(), 'setup-module-work-')));
  // An isolated profile drops variables outside its allow-list, so the stand-in records what it was given in a file whose path is in its text.
  const stand = join(dir, 'claude');
  writeFileSync(stand, `#!/bin/sh\nprintf '%s\\n%s\\n' "$CLAUDE_CONFIG_DIR" "$PWD" > '${join(dir, 'launch.txt')}'\nexec cat\n`);
  chmodSync(stand, 0o755);
  process.env['AGIDE_CLAUDE_BIN'] = stand;
  process.env['AGIDE_SESSION_CWD'] = work;
  process.env['AGIDE_TASK_BASE'] = join(dir, 'tasks');
  delete process.env['CLAUDE_CONFIG_DIR'];
  checks.login = { ok: false };
  checks.github = { ok: false };
  checks.ran = [];
  processes.length = 0;
  timers.pending.clear();
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir, work);
  }
});

const runners = {
  claude: async () => (checks.ran.push('login'), checks.login),
  gh: async () => (checks.ran.push('github'), checks.github),
};

interface BootOptions {
  root?: string;
  /** The profile of the root this process runs as. Default `default`. */
  profile?: string;
  home?: string;
  /** The home folder of the account. Default: a folder of the test, so no test reads the real one. */
  accountHome?: string;
  events?: AppEvent[];
  /** Starts the stand-in `gh` of the search path through the module's own spawner and runs its `gh auth status`; the timeout ends the child. */
  realGh?: { timeoutMs?: number };
}

async function boot(options: BootOptions = {}): Promise<{ app: AppModules; root: string }> {
  const root = options.root ?? join(dir, 'app-root');
  const profile = options.profile ?? 'default';
  ensureProfilesRoot({ root, env: {} });
  const events = createAppEventBus();
  events.onAny((event) => options.events?.push(event));
  const running = await startAppModules({
    events,
    dbPath: join(dir, `${profile}.db`),
    dataDir: profilePaths(root, profile).data,
    profile: { root, id: profile },
    setup: {
      runners: options.realGh === undefined ? runners : { claude: runners.claude, gh: hostRunners(() => 'unused').gh },
      timers,
      home: options.home ?? join(dir, 'home'),
      accountHome: options.accountHome ?? join(dir, 'account-home'),
      env: { HOME: options.home ?? join(dir, 'home') },
      ...(options.realGh === undefined
        ? {
            githubSpawn: () => {
              const child = new FakeGithubProcess();
              processes.push(child);
              return child;
            },
          }
        : options.realGh.timeoutMs === undefined
          ? {}
          : { githubTimeoutMs: options.realGh.timeoutMs }),
    },
  });
  app = running;
  await running.services.setup.started;
  return { app: running, root };
}

const call = async <T>(running: AppModules, id: string, input: unknown = {}, caller: Caller = ui): Promise<T> => {
  const result = await running.commands.invoke(id, input, caller);
  if (!result.ok) throw new Error(`${id}: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
};

describe('seeding in the real module graph', () => {
  it('shows the folder, the leaves and low reminders of a fresh isolated default profile, and counts no unread item', async () => {
    const events: AppEvent[] = [];
    const { app: running } = await boot({ events });
    const status = await call<SetupStatus>(running, 'setup_status');
    expect(status.needed, 'a fresh root has isolated tools').toBe(true);
    const folder = running.services.tree.get(status.folderId ?? '');
    expect([folder?.title, folder?.parentId], 'folder at the top, titled with the profile name').toEqual(['Set up Default', null]);
    expect(running.services.tree.children(status.folderId ?? '').map((node) => (node.kind === 'leaf' ? `${node.surfaceType}:${node.surfaceId}` : '')), 'one leaf per step').toEqual(
      ['login', 'git', 'copy', 'github', 'ssh'].map((id) => `profile-setup:${id}`),
    );
    const items = running.services.inbox.list({ kinds: ['reminder'] });
    expect(items.map((item) => item.urgency), 'every reminder is low').toEqual(['low', 'low', 'low', 'low', 'low']);
    expect(running.services.inbox.unreadCount(), 'low reminders do not count as unread').toBe(0);
    expect(events.flatMap((event) => (event.type === 'inbox.unread_changed' ? [event.count] : [])), 'the inbox announces its count once, at the start').toEqual([0]);
    expect(events.filter((event) => event.type === 'setup.changed').length, 'the status was announced on the bus').toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(profilePaths(join(dir, 'app-root'), 'default').setup, 'utf8')), 'marker in the state file').toMatchObject({ schema: 1, seededAt: expect.stringMatching(/^\d{4}-/) });
    expect(Object.keys(JSON.parse(readFileSync(profilePaths(join(dir, 'app-root'), 'default').settings, 'utf8'))), 'the settings file has no setup key').not.toContain('setup');
    await flush();
    expect(events.filter((event) => event.type === 'ui.focus_node').map((event) => (event as { nodeId: string }).nodeId), 'the login leaf is focused once').toEqual([status.steps[0]?.leafId]);
  });

  it('leaves the focus on a node that got it before the window asked for the status', async () => {
    const events: AppEvent[] = [];
    const { app: running } = await boot({ events });
    const folder = running.services.tree.createFolder({ title: 'Own work', titleSource: 'user' });
    await call(running, 'ui_focus_node', { nodeId: folder.id });
    await call<SetupStatus>(running, 'setup_status');
    await flush();
    expect(events.filter((event) => event.type === 'ui.focus_node'), 'the one focus is the one that was asked for').toEqual([{ type: 'ui.focus_node', nodeId: folder.id }]);
  });

  it('seeds nothing at a second start with the marker, and the checks still resolve what is done', async () => {
    const first = await boot();
    const before = first.app.services.tree.list().length;
    await first.app.close();
    app = undefined;
    checks.login = { ok: true };
    const { app: second } = await boot();
    expect(second.services.tree.list(), 'no node added').toHaveLength(before);
    const status = await call<SetupStatus>(second, 'setup_status');
    expect(status.steps[0]?.state, 'the login check resolved the step at start').toBe('done');
    expect(second.services.inbox.list({ kinds: ['reminder'], states: ['new', 'seen', 'snoozed'] }).map((item) => item.message).sort(), 'login reminder resolved, the rest stay').toEqual([
      'Choose an ssh key',
      'Copy settings from a Claude folder',
      'Set the git identity',
      'Sign in to GitHub',
    ]);
  });

  it('has no setup for the in-memory default profile of a run without an app root', async () => {
    app = await startAppModules({ dataDir: dir, setup: { runners, timers } });
    expect(await call<SetupStatus>(app, 'setup_status'), 'not needed').toEqual({ needed: false, steps: [], allSet: true });
    expect(app.services.tree.list(), 'nothing in the tree').toEqual([]);
    expect(checks.ran, 'no tool ran').toEqual([]);
  });
});

describe('the commands', () => {
  it('are none of them MCP tools, each states why, and an agent cannot call them', async () => {
    const { app: running } = await boot();
    const setup = running.commands.list().filter((command) => command.id.startsWith('setup_'));
    expect(setup.map((command) => command.id).sort(), 'the commands of the record and the GitHub sign-in').toEqual([
      'setup_check',
      'setup_copy_apply',
      'setup_copy_preview',
      'setup_copy_sources',
      'setup_github_info',
      'setup_github_login_cancel',
      'setup_github_login_start',
      'setup_login_start',
      'setup_open',
      'setup_set_ssh',
      'setup_status',
    ]);
    for (const command of setup) {
      expect([command.mcp, typeof command.mcpExempt], `${command.id} is not a tool and says why`).toEqual([false, 'string']);
    }
    expect(setup.find((command) => command.id === 'setup_open')?.ui, 'the app menu entry').toEqual({ menu: 'app' });
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };
    expect(await running.commands.invoke('setup_status', {}, agent), 'an agent gets not_found').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('recreates what is missing for setup_open and focuses the first step', async () => {
    const { app: running } = await boot();
    const status = await call<SetupStatus>(running, 'setup_status');
    running.services.tree.remove(status.folderId ?? '');
    expect((await call<SetupStatus>(running, 'setup_status')).steps.every((step) => step.state === 'skipped'), 'everything dismissed by the removal').toBe(true);
    const events: AppEvent[] = [];
    running.events.onAny((event) => events.push(event));
    const opened = await call<{ focusedNodeId?: string; status: SetupStatus }>(running, 'setup_open');
    expect(opened.status.steps.map((step) => step.state), 'open again').toEqual(['open', 'open', 'open', 'open', 'open']);
    expect(events.filter((event) => event.type === 'ui.focus_node'), 'the first step is focused').toEqual([{ type: 'ui.focus_node', nodeId: opened.status.steps[0]?.leafId }]);
    expect(running.services.inbox.unreadCount(), 'still no unread item').toBe(0);
  });

  it('checks again on request and turns the login done', async () => {
    const { app: running } = await boot();
    checks.login = { ok: true, detail: 'Signed in with claude.ai.' };
    const status = await call<SetupStatus>(running, 'setup_check', { steps: ['login'] });
    expect(status.steps[0], 'login done with its detail').toMatchObject({ state: 'done', detail: 'Signed in with claude.ai.' });
    expect(status.steps[0]?.itemId, 'no open reminder').toBeUndefined();
    expect(await running.commands.invoke('setup_check', { steps: ['git'] }, ui), 'only the tool checks can be asked').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('records the ssh key in the settings and the ssh file, and the git step through profile_set_git', async () => {
    const { app: running, root } = await boot();
    const key = join(dir, 'id.pub');
    writeKey(key);
    expect(await running.commands.invoke('setup_set_ssh', { agentSocket: '/run/agent.sock', publicKeyFile: join(dir, 'missing.pub') }, ui), 'missing key file').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const socket = join(dir, 'agent.sock'); writeFileSync(socket, '');
    await call(running, 'setup_set_ssh', { agentSocket: socket, publicKeyFile: key });
    expect(readFileSync(profilePaths(root, 'default').tools.sshConfig, 'utf8'), 'the generated ssh file names the key').toContain(key);
    await call(running, 'profile_set_git', { userName: 'A B', userEmail: 'a@b.test' });
    const status = await call<SetupStatus>(running, 'setup_status');
    expect(status.steps.map((step) => step.state), 'git and ssh done, the status call resolved their reminders').toEqual(['open', 'done', 'open', 'open', 'done']);
  });
});

const writeKey = (path: string): void => {
  writeFileSync(path, 'public key');
};

describe('the login terminal in the real module graph', () => {
  it('starts the login session in the setup folder with the profile Claude folder, and shows the terminal beside the login leaf', async () => {
    const { app: running, root } = await boot();
    const status = await call<SetupStatus>(running, 'setup_status');
    const result = await call<{ sessionId: string; leafId: string; reused: boolean }>(running, 'setup_login_start');
    expect(result.reused, 'a new session').toBe(false);
    expect(running.services.tree.get(result.leafId)?.parentId, 'the terminal leaf is in the setup folder').toBe(status.folderId);
    expect(running.services.sessions.get(result.sessionId), 'the session belongs to the setup folder and runs in the login directory').toMatchObject({ folderId: status.folderId, title: 'Claude login', cwd: work });
    const context = await call<Record<string, unknown>>(running, 'ui_get_context');
    expect([context['node.current'], context['node.secondary']], 'step leaf in front, terminal beside it').toEqual([status.steps[0]?.leafId, result.leafId]);
    await vi.waitFor(() => expect(existsSync(join(dir, 'launch.txt')), 'the launch was recorded').toBe(true));
    expect(readFileSync(join(dir, 'launch.txt'), 'utf8').trim().split('\n'), 'the terminal runs with the Claude folder of the profile, outside the app root').toEqual([profilePaths(root, 'default').claude, work]);
    const again = await call<{ reused: boolean; sessionId: string }>(running, 'setup_login_start');
    expect([again.reused, again.sessionId], 'the running session is shown again').toEqual([true, result.sessionId]);
  });

  it('makes the login directory beside the app data, and none inside it, where no session runs', async () => {
    const { app: running, root } = await boot();
    process.env['AGIDE_SESSION_CWD'] = join(root, 'logins', 'default');
    expect(await running.commands.invoke('setup_login_start', {}, ui), 'the start inside the app data').toMatchObject({ ok: false, error: { code: 'failed', message: 'a session cannot run inside the data directory of the app' } });
    expect(existsSync(join(root, 'logins')), 'a directory inside the app data').toBe(false);
    const beside = join(work, 'logins', 'default');
    process.env['AGIDE_SESSION_CWD'] = beside;
    await call(running, 'setup_login_start');
    expect(existsSync(beside), 'the directory beside the app data').toBe(true);
  });

  it('polls while the terminal runs and ends the poll when the sign-in is seen', async () => {
    const { app: running } = await boot();
    await call(running, 'setup_login_start');
    expect(timers.pending.size, 'a poll is scheduled').toBe(1);
    checks.login = { ok: true };
    timers.fire();
    await flush();
    expect(timers.pending.size, 'the poll stopped').toBe(0);
    expect((await call<SetupStatus>(running, 'setup_status')).steps[0]?.state, 'login done').toBe('done');
  });

  it('refuses a copy that merges servers while the login terminal runs, and copies files all the same', async () => {
    const { app: running } = await boot();
    const source = join(dir, 'src-claude');
    mkdirSync(source);
    writeFileSync(join(source, 'CLAUDE.md'), 'notes');
    writeFileSync(join(source, '.claude.json'), JSON.stringify({ mcpServers: { one: { command: 'x' } } }));
    await call(running, 'setup_login_start');
    expect(await running.commands.invoke('setup_copy_apply', { source, items: ['CLAUDE.md'], mcpServers: ['one'], replace: false }, ui), 'merge refused with a reason').toMatchObject({
      ok: false,
      error: { code: 'refused', details: { reason: 'session_running' } },
    });
    expect(existsSync(join(profilePaths(join(dir, 'app-root'), 'default').claude, 'CLAUDE.md')), 'nothing was copied by the refused call').toBe(false);
    await call(running, 'setup_copy_apply', { source, items: ['CLAUDE.md'], mcpServers: [], replace: false });
    expect(readFileSync(join(profilePaths(join(dir, 'app-root'), 'default').claude, 'CLAUDE.md'), 'utf8'), 'files copy while a session runs').toBe('notes');
  });
});

describe('the copy in the real module graph', () => {
  it('lists the sources, previews with names only, applies, writes the record and resolves the reminder', async () => {
    const home = join(dir, 'home');
    const source = join(home, '.claude');
    mkdirSync(join(source, 'skills', 'one'), { recursive: true });
    writeFileSync(join(source, 'skills', 'one', 'SKILL.md'), 'skill');
    const { app: running, root } = await boot({ home });
    const listing = await call<{ sources: { path: string; origin: string }[] }>(running, 'setup_copy_sources');
    expect(listing.sources.map((entry) => [entry.origin, entry.path]), 'the default folder').toEqual([['home', source]]);
    const preview = await call<{ items: { id: string; files: number }[] }>(running, 'setup_copy_preview', { source });
    expect(preview.items, 'the skills item with its count').toMatchObject([{ id: 'skills', files: 1 }]);
    const before = await call<SetupStatus>(running, 'setup_status');
    const itemId = before.steps.find((step) => step.id === 'copy')?.itemId;
    const result = await call<{ copied: string[] }>(running, 'setup_copy_apply', { source, items: ['skills'], mcpServers: [], replace: false });
    expect(result.copied, 'copied file').toEqual(['skills/one/SKILL.md']);
    const record = JSON.parse(readFileSync(profilePaths(root, 'default').setup, 'utf8')) as { copy: { source: string; appliedAt: string } };
    expect(record.copy.source, 'the record names the source').toBe(source);
    expect(running.services.inbox.get(itemId ?? '')).toMatchObject({ state: 'done', resolution: 'acted' });
    expect((await call<SetupStatus>(running, 'setup_status')).steps.find((step) => step.id === 'copy')?.state, 'copy done').toBe('done');
  });

  it('answers a source that is not a folder with invalid_input or not_found', async () => {
    const { app: running } = await boot();
    expect(await running.commands.invoke('setup_copy_preview', { source: 'relative' }, ui), 'relative path').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await running.commands.invoke('setup_copy_preview', { source: join(dir, 'missing') }, ui), 'missing folder').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('the GitHub sign-in in the real module graph', () => {
  it('gives the fallback command with the profile gh folder', async () => {
    const { app: running, root } = await boot();
    const info = await call<{ command: string; configDir: string; inAppLogin: boolean }>(running, 'setup_github_info');
    expect(info.configDir, 'the gh folder of the profile').toBe(profilePaths(root, 'default').tools.gh);
    expect(info.command, 'command with the folder').toBe(`GH_CONFIG_DIR='${info.configDir}' GIT_CONFIG_GLOBAL='${profilePaths(root, 'default').tools.gitconfig}' gh auth login --insecure-storage`);
    expect(info.inAppLogin, 'a spawner is present in this run').toBe(true);
  });

  it('runs the sign-in, sends the code on the bus, and resolves the reminder on exit 0', async () => {
    const events: AppEvent[] = [];
    const { app: running } = await boot({ events });
    const before = await call<SetupStatus>(running, 'setup_status');
    expect(await call(running, 'setup_github_login_start'), 'waiting').toEqual({ state: 'waiting' });
    processes[0]?.print('! One-time code (4DB4-08D2) copied to clipboard\nOpen this URL to continue: https://github.com/login/device\n');
    expect(events.filter((event) => event.type === 'setup.github_login').at(-1), 'code and address on the bus').toEqual({ type: 'setup.github_login', state: 'waiting', code: '4DB4-08D2', url: 'https://github.com/login/device' });
    checks.github = { ok: true };
    processes[0]?.exit(0);
    await flush();
    expect(events.filter((event) => event.type === 'setup.github_login').at(-1), 'done').toEqual({ type: 'setup.github_login', state: 'done' });
    expect(running.services.inbox.get(before.steps.find((step) => step.id === 'github')?.itemId ?? ''), 'reminder resolved').toMatchObject({ state: 'done', resolution: 'acted' });
  });

  it('cancels the running sign-in and ends it with the app', async () => {
    const { app: running } = await boot();
    await call(running, 'setup_github_login_start');
    expect(await call(running, 'setup_github_login_cancel'), 'cancelled').toEqual({ cancelled: true });
    expect(processes[0]?.killed, 'child killed').toBe(1);
    await call(running, 'setup_github_login_start');
    await running.close();
    app = undefined;
    expect(processes[1]?.killed, 'the second child is killed at dispose').toBe(1);
  });
});

describe('the GitHub sign-in through the real spawner', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** Ends the stand-in by the pid it recorded, whatever the test reached; the only process signalled is the one the stand-in itself wrote down. */
  const endStandIn = (): void => {
    const file = join(dir, 'gh.pid');
    if (!existsSync(file)) return;
    const pid = Number(readFileSync(file, 'utf8'));
    if (Number.isInteger(pid) && pid > 1 && alive(pid)) process.kill(pid);
  };

  /** A `gh` on the search path: `auth status` is signed in once `signed-in` exists; `auth login` records its pid, arguments and standard input, prints the code and the address, and finishes when `finish` exists, else sleeps. */
  const standInGh = (): { pid: () => number; read: (name: string) => string } => {
    const bin = join(dir, 'gh-bin');
    mkdirSync(bin);
    const script = join(bin, 'gh');
    writeFileSync(
      script,
      `#!/bin/sh
case "$1 $2" in
  "auth status") [ -e '${dir}/signed-in' ] && exit 0; exit 1;;
  "auth login")
    echo $$ > '${dir}/gh.pid'
    printf '%s\n' "$@" > '${dir}/gh.args'
    printf '%s\n' "$GH_CONFIG_DIR" > '${dir}/gh.config'
    cat > '${dir}/gh.stdin'
    printf '! First copy your one-time code: 4DB4-08D2\nOpen this URL to continue in your web browser: https://github.com/login/device\n' >&2
    if [ -e '${dir}/finish' ]; then touch '${dir}/signed-in'; exit 0; fi
    exec sleep 300;;
esac
exit 2
`,
    );
    chmodSync(script, 0o755);
    process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;
    return { pid: () => Number(readFileSync(join(dir, 'gh.pid'), 'utf8')), read: (name) => readFileSync(join(dir, name), 'utf8') };
  };

  const githubEvents = (events: AppEvent[]) => events.filter((event) => event.type === 'setup.github_login');

  it('shows the code and the address, passes the arguments and the profile gh folder, and ends the child by its own pid on cancel', async () => {
    const stand = standInGh();
    const events: AppEvent[] = [];
    const { app: running, root } = await boot({ events, realGh: {} });
    try {
      expect(await call(running, 'setup_github_login_start'), 'waiting at start').toEqual({ state: 'waiting' });
      await vi.waitFor(() => expect(githubEvents(events).at(-1), 'code and address arrived from standard error').toEqual({ type: 'setup.github_login', state: 'waiting', code: '4DB4-08D2', url: 'https://github.com/login/device' }), { timeout: 5000 });
      const pid = stand.pid();
      expect(alive(pid), 'the stand-in waits for the browser').toBe(true);
      expect(stand.read('gh.args').trim().split('\n'), 'the arguments of the browser flow').toEqual(['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--insecure-storage', '--skip-ssh-key', '--clipboard=false']);
      expect(stand.read('gh.config').trim(), 'the gh folder of the profile').toBe(profilePaths(root, 'default').tools.gh);
      expect(stand.read('gh.stdin'), 'standard input was closed, so cat ended with nothing').toBe('');
      expect(await call(running, 'setup_github_login_cancel'), 'cancel found a running sign-in').toEqual({ cancelled: true });
      await vi.waitFor(() => expect(alive(pid), 'the stand-in ended').toBe(false), { timeout: 5000 });
      expect(githubEvents(events).at(-1), 'cancelled').toEqual({ type: 'setup.github_login', state: 'cancelled' });
    } finally {
      endStandIn();
    }
  });

  it('resolves the github reminder when gh exits 0 and gh auth status passes', async () => {
    standInGh();
    writeFileSync(join(dir, 'finish'), '');
    const events: AppEvent[] = [];
    const { app: running } = await boot({ events, realGh: {} });
    const before = await call<SetupStatus>(running, 'setup_status');
    const itemId = before.steps.find((step) => step.id === 'github')?.itemId ?? '';
    expect(running.services.inbox.get(itemId)?.state, 'the reminder is open before the sign-in').toBe('new');
    await call(running, 'setup_github_login_start');
    await vi.waitFor(() => expect(githubEvents(events).at(-1), 'the sign-in finished').toEqual({ type: 'setup.github_login', state: 'done' }), { timeout: 5000 });
    expect(running.services.inbox.get(itemId), 'reminder resolved by the check').toMatchObject({ state: 'done', resolution: 'acted' });
  });

  it('ends the child when its timeout passes', async () => {
    const stand = standInGh();
    const events: AppEvent[] = [];
    const { app: running } = await boot({ events, realGh: { timeoutMs: 500 } });
    try {
      await call(running, 'setup_github_login_start');
      await vi.waitFor(() => expect(existsSync(join(dir, 'gh.pid')), 'the stand-in started').toBe(true), { timeout: 5000 });
      const pid = stand.pid();
      await vi.waitFor(() => expect(githubEvents(events).at(-1)?.state, 'the timeout of the child ended the sign-in').toBe('failed'), { timeout: 5000 });
      expect(alive(pid), 'the stand-in is gone').toBe(false);
    } finally {
      endStandIn();
    }
  });
});

/** Keys of the profile settings of the build before the setup slice. A build with a strict settings schema refuses any other key. */
const SETTINGS_KEYS_OF_AN_OLDER_BUILD = ['schema', 'claudeConfig', 'tools', 'isolation', 'showBadge', 'shareUnread', 'permissions', 'agents', 'swarm', 'review', 'hooks', 'access', 'inbox', 'notes', 'editor', 'browserExtensions', 'coord'];

describe('seeding leaves the settings of every profile as they were', () => {
  it('on a root with milestone 1 data: default (CLI login, environment tools) has no setup, work is seeded, and no settings.json changes by a byte', async () => {
    const root = join(dir, 'app-root');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'app.db'), '');
    ensureProfilesRoot({ root, env: {} });
    new FileProfileStore({ root, ownerId: 'work' }).create({ id: 'work', name: 'Work', colour: '#336699' });
    const settingsOf = (id: string): string => readFileSync(profilePaths(root, id).settings, 'utf8');
    const before = { default: settingsOf('default'), work: settingsOf('work') };
    expect(JSON.parse(before.default), 'the default profile of this root uses the CLI login and the tools of the environment').toMatchObject({ claudeConfig: { mode: 'cli-default' }, tools: { mode: 'inherit' } });

    const { app: asDefault } = await boot({ root });
    expect(await call<SetupStatus>(asDefault, 'setup_status'), 'default has no setup').toEqual({ needed: false, steps: [], allSet: true });
    await asDefault.close();
    app = undefined;

    const { app: asWork } = await boot({ root, profile: 'work' });
    const status = await call<SetupStatus>(asWork, 'setup_status');
    expect(status.needed, 'work has its own folder and isolated tools').toBe(true);
    const folder = asWork.services.tree.get(status.folderId ?? '');
    expect(folder?.title, 'the folder of work').toBe('Set up Work');
    expect(asWork.services.tree.children(status.folderId ?? '').length, 'leaves of every step').toBe(5);
    expect(asWork.services.inbox.list({ kinds: ['reminder'] }).length, 'a reminder per step').toBe(5);
    await asWork.close();
    app = undefined;

    expect(settingsOf('default'), 'default settings.json is byte for byte as before').toBe(before.default);
    expect(settingsOf('work'), 'work settings.json is byte for byte as before').toBe(before.work);
    expect(Object.keys(JSON.parse(settingsOf('work'))).filter((key) => !SETTINGS_KEYS_OF_AN_OLDER_BUILD.includes(key)), 'an older build with a strict schema still parses it').toEqual([]);
    expect(JSON.parse(readFileSync(profilePaths(root, 'work').setup, 'utf8')), 'the marker is in setup.json').toMatchObject({ schema: 1, seededAt: expect.stringMatching(/^\d{4}-/) });
    expect(existsSync(profilePaths(root, 'default').setup), 'default has no setup file').toBe(false);
  });

  it('writes the copy record to setup.json and leaves settings.json alone after a copy', async () => {
    const { app: running, root } = await boot();
    const before = readFileSync(profilePaths(root, 'default').settings, 'utf8');
    const source = join(dir, 'copy-source');
    mkdirSync(source);
    writeFileSync(join(source, 'CLAUDE.md'), 'notes');
    await call(running, 'setup_copy_apply', { source, items: ['CLAUDE.md'], mcpServers: [], replace: false });
    expect(readFileSync(profilePaths(root, 'default').settings, 'utf8'), 'settings.json unchanged by the copy').toBe(before);
    expect(JSON.parse(readFileSync(profilePaths(root, 'default').setup, 'utf8')), 'marker and record in setup.json').toMatchObject({ schema: 1, seededAt: expect.any(String), copy: { source } });
  });

  it('seeds again when setup.json cannot be read, and does not touch settings.json', async () => {
    const { app: first, root } = await boot();
    const before = readFileSync(profilePaths(root, 'default').settings, 'utf8');
    await first.close();
    app = undefined;
    writeFileSync(profilePaths(root, 'default').setup, 'not json');
    const { app: second } = await boot({ root });
    expect(second.services.inbox.list({ kinds: ['reminder'] }).filter((item) => item.state !== 'done').length, 'the reminders of the steps are there').toBeGreaterThan(0);
    expect(readFileSync(profilePaths(root, 'default').settings, 'utf8'), 'settings.json unchanged').toBe(before);
    expect(JSON.parse(readFileSync(profilePaths(root, 'default').setup, 'utf8')), 'the broken file was replaced at the write').toMatchObject({ schema: 1 });
  });
});

describe('a setup.json written by a newer build', () => {
  it('seeds nothing, brings no reminder back, and stays byte for byte the same after the start and after a copy', async () => {
    const { app: first, root } = await boot();
    for (const item of first.services.inbox.list({ kinds: ['reminder'], states: ['new', 'seen', 'snoozed'] })) first.services.inbox.resolve(item.id, 'dismissed');
    await first.close();
    app = undefined;
    const path = profilePaths(root, 'default').setup;
    const text = `${JSON.stringify({ schema: 2, seededAt: '2026-12-07T10:00:00.000Z', copy: { appliedAt: '2026-12-07T10:05:00.000Z', source: '/x', kind: 'later' }, more: { a: 1 } })}\n`;
    writeFileSync(path, text);
    const { app: second } = await boot({ root });
    expect(second.services.inbox.list({ kinds: ['reminder'], states: ['new', 'seen', 'snoozed'] }), 'no reminder comes back').toEqual([]);
    expect(readFileSync(path, 'utf8'), 'unchanged after the start').toBe(text);
    const source = join(dir, 'copy-source');
    mkdirSync(source);
    writeFileSync(join(source, 'CLAUDE.md'), 'notes');
    await call(second, 'setup_copy_apply', { source, items: ['CLAUDE.md'], mcpServers: [], replace: false });
    expect((await call<SetupStatus>(second, 'setup_status')).steps.find((step) => step.id === 'copy')?.state, 'the copy is done for this run').toBe('done');
    expect(readFileSync(path, 'utf8'), 'unchanged after a copy').toBe(text);
  });
});

describe('setup_open with a step in the real module graph', () => {
  it('shows only that step: its leaf and reminder come back, the other dismissed steps stay dismissed', async () => {
    const { app: running } = await boot();
    const status = await call<SetupStatus>(running, 'setup_status');
    running.services.tree.remove(status.folderId ?? '');
    const opened = await call<{ focusedNodeId?: string; status: SetupStatus }>(running, 'setup_open', { step: 'github' });
    expect(opened.status.steps.map((step) => [step.id, step.state]), 'github open again, the rest skipped').toEqual([
      ['login', 'skipped'],
      ['git', 'skipped'],
      ['copy', 'skipped'],
      ['github', 'open'],
      ['ssh', 'skipped'],
    ]);
    expect(opened.focusedNodeId, 'the leaf of the step is focused').toBe(opened.status.steps.find((step) => step.id === 'github')?.leafId);
    expect(running.services.inbox.list({ kinds: ['reminder'], states: ['new', 'seen', 'snoozed'] }).map((item) => item.message), 'one open reminder').toEqual(['Sign in to GitHub']);
    expect(await running.commands.invoke('setup_open', { step: 'nothing' }, ui), 'an unknown step').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });
});

describe('a profile that uses the CLI Claude folder with isolated tools', () => {
  it('has no copy step and refuses the copy commands', async () => {
    const root = join(dir, 'app-root');
    ensureProfilesRoot({ root, env: {} });
    new FileProfileStore({ root, ownerId: 'default' }).updateSettings('default', { claudeConfig: { mode: 'cli-default' } });
    const { app: running } = await boot({ root });
    const status = await call<SetupStatus>(running, 'setup_status');
    expect(status.steps.map((step) => step.id), 'no copy step').toEqual(['login', 'git', 'github', 'ssh']);
    expect(running.services.inbox.list({ kinds: ['reminder'] }).map((item) => item.message), 'no copy reminder').not.toContain('Copy settings from a Claude folder');
    for (const [id, input] of [
      ['setup_copy_sources', {}],
      ['setup_copy_preview', { source: dir }],
      ['setup_copy_apply', { source: dir, items: ['CLAUDE.md'], mcpServers: [], replace: false }],
    ] as const) {
      expect(await running.commands.invoke(id, input, ui), `${id} is refused`).toMatchObject({ ok: false, error: { code: 'refused' } });
    }
  });
});

describe('the GitHub commands of a profile with the tools of the environment', () => {
  it('refuse the fallback command and the in-app sign-in', async () => {
    const root = join(dir, 'app-root');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'app.db'), '');
    const { app: running } = await boot({ root });
    expect(await running.commands.invoke('setup_github_info', {}, ui), 'command text').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await running.commands.invoke('setup_github_login_start', {}, ui), 'sign-in').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(processes, 'no gh was started').toEqual([]);
  });
});

describe('links out of the copy source in the real module graph', () => {
  const layout = (home: string) => {
    const source = join(home, '.claude');
    mkdirSync(join(source, 'skills'), { recursive: true });
    mkdirSync(join(home, '.agents', 'skills', 'x'), { recursive: true });
    writeFileSync(join(home, '.agents', 'skills', 'x', 'SKILL.md'), 'shared');
    symlinkSync('../../.agents/skills/x', join(source, 'skills', 'x'));
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'id_test'), 'stand-in');
    symlinkSync(join(home, '.ssh'), join(source, 'skills', 'keys'));
    return source;
  };

  it('lists them in the preview, copies the ticked one as content, and refuses the ssh link and an unknown id', async () => {
    const home = join(dir, 'home');
    const source = layout(home);
    const { app: running, root } = await boot({ home });
    const preview = await call<{ outsideLinks: { id: string; targetDir: string; refused?: string }[] }>(running, 'setup_copy_preview', { source });
    expect(preview.outsideLinks, 'both links with their folders from ~').toEqual([
      { id: 'skills/keys', item: 'skills', name: 'keys', targetDir: '~/.ssh', refused: 'sensitive' },
      { id: 'skills/x', item: 'skills', name: 'x', targetDir: '~/.agents/skills/x' },
    ]);
    const claude = profilePaths(root, 'default').claude;
    expect((await call<{ outsideLinks: { id: string }[] }>(running, 'setup_copy_preview', { source })).outsideLinks.map((link) => link.id), 'before the app data link exists').toEqual(['skills/keys', 'skills/x']);
    symlinkSync(profilePaths(root, 'default').tools.gh, join(source, 'skills', 'app-data'));
    const withAppData = await call<{ outsideLinks: { id: string; refused?: string }[] }>(running, 'setup_copy_preview', { source });
    expect(withAppData.outsideLinks.find((link) => link.id === 'skills/app-data'), 'a link into the app root is refused').toMatchObject({ refused: 'sensitive' });
    await call(running, 'setup_copy_apply', { source, items: ['skills'], mcpServers: [], replace: false });
    expect(existsSync(join(claude, 'skills', 'x')), 'a link out of the source is not copied by default').toBe(false);
    expect(await running.commands.invoke('setup_copy_apply', { source, items: ['skills'], mcpServers: [], outsideLinks: ['skills/keys'], replace: false }, ui), 'the ssh link cannot be ticked').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await running.commands.invoke('setup_copy_apply', { source, items: ['skills'], mcpServers: [], outsideLinks: ['skills/none'], replace: false }, ui), 'an unknown id').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const result = await call<{ copied: string[] }>(running, 'setup_copy_apply', { source, items: ['skills'], mcpServers: [], outsideLinks: ['skills/x'], replace: false });
    expect(result.copied, 'the ticked link arrives as content').toEqual(['skills/x/SKILL.md']);
    expect(existsSync(join(claude, 'skills', 'keys')), 'the ssh content never arrives').toBe(false);
  });

  it('refuses a link into the ssh folder of the account home when HOME names another folder', async () => {
    const home = join(dir, 'home');
    const accountHome = join(dir, 'account-home');
    const source = join(home, '.claude');
    mkdirSync(join(source, 'skills'), { recursive: true });
    mkdirSync(join(accountHome, '.ssh'), { recursive: true });
    writeFileSync(join(accountHome, '.ssh', 'id_test'), 'stand-in');
    symlinkSync(join(accountHome, '.ssh'), join(source, 'skills', 'keys'));
    const { app: running } = await boot({ home, accountHome });
    const preview = await call<{ outsideLinks: { id: string; refused?: string }[] }>(running, 'setup_copy_preview', { source });
    expect(preview.outsideLinks, 'refused through the home of the account').toMatchObject([{ id: 'skills/keys', refused: 'sensitive' }]);
  });
});

it('previews selected settings links and accepts the engine link limit', async () => {
  const { app: running } = await boot();
  const source = join(dir, 'linked-settings'); mkdirSync(source);
  const outside = join(dir, 'selected-settings.json'); writeFileSync(outside, JSON.stringify({ env: { EDITOR: 'editor' } }));
  symlinkSync(outside, join(source, 'settings.json'));
  const outsideLinks = Array.from({ length: 5000 }, () => 'settings.json');
  const preview = await call<{ settings: { envNames: { name: string }[] } }>(running, 'setup_copy_preview', { source, outsideLinks });
  expect(preview.settings.envNames.map((entry) => entry.name)).toEqual(['EDITOR']);
  const result = await call<{ copied: string[] }>(running, 'setup_copy_apply', { source, outsideLinks, items: ['settings.json'], mcpServers: [], replace: false });
  expect(result.copied).toContain('settings.json');
});
