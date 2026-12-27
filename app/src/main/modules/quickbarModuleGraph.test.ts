import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { checkParity } from '../../core/commands/parity';
import type { Caller } from '../../core/commands/index';
import type { AppEvent } from '../../core/events/index';
import { toolsFrom } from '../../core/mcp/tools';
import { ensureProfilesRoot, profilePaths } from '../../core/profile/index';
import { commandInputOf, QUICKBAR_ALLOW_LIST, type QuickbarResolveResult } from '../../core/quickbar/index';
import { ManualTimers } from '../../core/setup/setupRig';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The quick bar in the real module graph (0053): its commands and their exemptions, the allow-list against the real registry,
 * a local resolve over the real tree and shared context, the setting file beside settings.json, and a full resolve through a
 * stand-in CLI that records how it was started. No real `claude` runs: `AGIDE_CLAUDE_BIN` names the stand-in, and HOME is a
 * folder of the test.
 */

const ui: Caller = { kind: 'ui' };
const QUICKBAR_IDS = ['quickbar_open', 'quickbar_resolve', 'quickbar_cancel', 'quickbar_settings_get', 'quickbar_settings_set'];

let dir: string;
let out: string;
let app: AppModules | undefined;
const saved = { ...process.env };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'quickbar-module-')));
  out = join(dir, 'out');
  mkdirSync(out);
  mkdirSync(join(dir, 'home'));
  const stand = join(dir, 'claude');
  writeFileSync(
    stand,
    [
      '#!/bin/sh',
      `if [ "$1" = "auth" ]; then if [ -e '${out}/signed-out' ]; then exit 1; fi; printf '%s' '{"authMethod":"claude.ai"}'; exit 0; fi`,
      'input=$(cat)',
      `/usr/bin/env > '${out}/env'`,
      `printf '%s\\n' "$@" > '${out}/args'`,
      `printf '%s' "$input" > '${out}/input'`,
      `case "$input" in *hold-the-run*) : > '${out}/held'; exec /bin/sleep 30;; esac`,
      `case "$input" in *ignore-the-stop*) trap '' TERM; pwd > '${out}/cwd'; echo $$ > '${out}/pid'; : > '${out}/held'; n=0; while [ $n -lt 200 ]; do n=$((n+1)); /bin/sleep 0.1; done;; esac`,
      `case "$input" in *fail-the-run*) exit 3;; esac`,
      `cat '${out}/answer.json'`,
      '',
    ].join('\n'),
  );
  chmodSync(stand, 0o755);
  writeFileSync(join(out, 'answer.json'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ command: 'layout_switch', input: { layoutId: 'pair' }, reason: 'The pair layout.' }) }));
  process.env['AGIDE_CLAUDE_BIN'] = stand;
  process.env['AGIDE_SESSION_CWD'] = join(dir, 'work');
  process.env['AGIDE_TASK_BASE'] = join(dir, 'tasks');
  process.env['HOME'] = join(dir, 'home');
  delete process.env['CLAUDE_CONFIG_DIR'];
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir);
  }
});

async function boot(events?: AppEvent[]): Promise<{ running: AppModules; root: string }> {
  const root = join(dir, 'app-root');
  ensureProfilesRoot({ root, env: {} });
  const ok = async () => ({ ok: true });
  app = await startAppModules({
    dbPath: join(dir, 'default.db'),
    dataDir: profilePaths(root, 'default').data,
    profile: { root, id: 'default' },
    setup: { runners: { claude: ok, gh: ok }, timers: new ManualTimers(), home: join(dir, 'home'), accountHome: join(dir, 'account-home'), env: { HOME: join(dir, 'home') } },
  });
  if (events) app.events.onAny((event) => events.push(event));
  await app.services.setup.started;
  return { running: app, root };
}

const call = async <T>(running: AppModules, id: string, input: unknown = {}, caller: Caller = ui): Promise<T> => {
  const result = await running.commands.invoke(id, input, caller);
  if (!result.ok) throw new Error(`${id}: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
};

const resolve = (running: AppModules, text: string, mode: 'local' | 'full', requestId = 'r1'): Promise<QuickbarResolveResult> => call<QuickbarResolveResult>(running, 'quickbar_resolve', { text, requestId, mode });

/** Makes the stand-in CLI answer a print run with this command. */
const modelSays = (command: string, input: Record<string, unknown>): void =>
  writeFileSync(join(out, 'answer.json'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ command, input, reason: 'It fits.' }) }));

const previewOf = (result: QuickbarResolveResult): string | undefined => (result.status === 'proposal' ? result.proposal.preview : undefined);

describe('the quick bar commands in the real module graph', () => {
  it('registers the commands with their reasons, UI-only, and parity reports no gap', async () => {
    const { running } = await boot();
    const report = checkParity(running.commands.list(), toolsFrom(running.commands, 'app', 'default').map((tool) => tool.name));
    const rows = new Map(report.rows.map((row) => [row.id, row]));
    for (const id of QUICKBAR_IDS) expect(rows.get(id), `${id} is UI-bound, no tool, and states why`).toMatchObject({ mcp: false, exposed: false, exempt: expect.any(String) });
    expect(rows.get('quickbar_open')?.ui, 'the accelerator of the bar').toBe('key CmdOrCtrl+T');
    expect(report.missing, 'no parity gap').toEqual([]);
    for (const set of ['default', 'worker'] as const) {
      expect(toolsFrom(running.commands, 'app', set).filter((tool) => tool.name.startsWith('quickbar')), `no quick bar tool for a ${set} session`).toEqual([]);
    }
  });

  it('answers not_found to an MCP caller', async () => {
    const { running } = await boot();
    const folder = await call<{ id: string }>(running, 'ui_create_folder', { title: 'A' });
    for (const id of QUICKBAR_IDS) {
      const result = await running.commands.invoke(id, {}, { kind: 'mcp', sessionId: 's1', folderId: folder.id });
      expect(result.ok ? 'ok' : result.error.code, `${id} from a session`).toBe('not_found');
    }
  });

  it('proposes only registered UI commands whose sample fits the registry command', async () => {
    const { running } = await boot();
    for (const entry of QUICKBAR_ALLOW_LIST) {
      const command = running.commands.get(entry.id);
      expect(command?.ui, `${entry.id} is registered with a UI binding`).toBeTruthy();
      const input = command!.input;
      const own = entry.action === 'dialog' && input instanceof z.ZodObject ? input.partial() : input;
      const sample = entry.id === 'layout_switch' ? { layoutId: running.services.layout.list()[0]?.id } : entry.sample;
      const parsed = own.safeParse(commandInputOf(entry.build(sample, { folderId: 'f1', nodeId: 'n1' })));
      expect(parsed.success, `${entry.id}: the sample fits the registry command`).toBe(true);
    }
  });
});

describe('a resolve in the real module graph', () => {
  it('reads the current node through ui_get_context in local mode', async () => {
    const { running } = await boot();
    const folder = await call<{ id: string; title: string }>(running, 'ui_create_folder', { title: 'Reviews' });
    await call(running, 'ui_focus_node', { nodeId: folder.id });
    expect(await resolve(running, 'octo/repo#5', 'local'), 'a pull request into the current folder').toMatchObject({
      status: 'proposal',
      proposal: { commandId: 'task_start', preview: 'Start a task from pull request octo/repo#5 (opens New task)', action: { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: folder.id, source: 'octo/repo#5' } } },
    });
    expect(await resolve(running, 'new claude session', 'local'), 'a session in the current folder').toMatchObject({ proposal: { preview: 'New Claude session in Reviews (opens the dialog)', action: { dialog: { kind: 'new-session', folderId: folder.id } } } });
    expect(await resolve(running, 'Remove', 'local'), 'a command outside the list').toMatchObject({ status: 'error', code: 'not_allowed' });
    expect(await resolve(running, 'switch to the pair layout', 'local'), 'free text in local mode').toEqual({ status: 'none', requestId: 'r1' });
  });

  it('writes quickbar.json and leaves settings.json as it is', async () => {
    const events: AppEvent[] = [];
    const { running, root } = await boot(events);
    const paths = profilePaths(root, 'default');
    const before = readFileSync(paths.settings);
    expect(await call(running, 'quickbar_settings_get'), 'on without a file').toEqual({ modelHelp: true });
    expect(await call(running, 'quickbar_settings_set', { modelHelp: false }), 'the change').toEqual({ modelHelp: false });
    expect(JSON.parse(readFileSync(paths.quickbar, 'utf8')), 'the file of the bar').toEqual({ schema: 1, modelHelp: false });
    expect(readFileSync(paths.settings).equals(before), 'settings.json byte for byte').toBe(true);
    expect(events.filter((event) => event.type === 'quickbar.settings_changed'), 'the change is announced').toHaveLength(1);
    expect(await resolve(running, 'switch to the pair layout', 'full'), 'model help off').toMatchObject({ status: 'error', code: 'model_off' });
    expect(existsSync(join(out, 'args')), 'no run started').toBe(false);
  });

  it('runs the CLI with the allow-listed environment of the profile and the summary arguments, and not the variables of the app', async () => {
    const { running, root } = await boot();
    const claudeDir = profilePaths(root, 'default').claude;
    running.services.profile.store.updateSettings('default', { claudeConfig: { mode: 'directory', path: claudeDir } });
    process.env['AGIDE_QUICKBAR_INJECTED'] = 'from-the-app';
    const result = await resolve(running, 'switch to the pair layout', 'full');
    expect(result, 'the stand-in answer').toMatchObject({ status: 'proposal', proposal: { commandId: 'layout_switch', origin: 'model', preview: 'Switch to the Pair layout' } });
    const env = readFileSync(join(out, 'env'), 'utf8');
    expect(env, 'no variable of the app beyond the allow list').not.toContain('AGIDE_QUICKBAR_INJECTED');
    expect(env, 'the profile folder of the login').toContain(`CLAUDE_CONFIG_DIR=${claudeDir}`);
    expect(readFileSync(join(out, 'args'), 'utf8').split('\n').slice(0, 3), 'print mode with the small model').toEqual(['-p', '--model', 'haiku']);
  });

  it('opens the bar with the opener tab on the bus', async () => {
    const events: AppEvent[] = [];
    const { running } = await boot(events);
    expect(await call(running, 'quickbar_open', { leafId: 'leaf-1' }), 'the answer').toEqual({ opened: true });
    await call(running, 'quickbar_open', {});
    expect(events.filter((event) => event.type === 'quickbar.open'), 'the open events').toEqual([{ type: 'quickbar.open', leafId: 'leaf-1' }]);
  });

  it('aborts a running resolve when the modules are disposed', async () => {
    const { running } = await boot();
    const pending = resolve(running, 'please hold-the-run now', 'full');
    await vi.waitFor(() => expect(existsSync(join(out, 'held')), 'the stand-in holds the run').toBe(true), { timeout: 10_000 });
    await running.close();
    app = undefined;
    expect(await pending, 'the run is cancelled').toMatchObject({ status: 'error', code: 'cancelled' });
  });

  it('has ended a run and removed its prompt file when the modules are disposed, also for a CLI that ignores SIGTERM', async () => {
    const { running } = await boot();
    const pending = resolve(running, 'please ignore-the-stop now', 'full');
    await vi.waitFor(() => expect(existsSync(join(out, 'held')), 'the stand-in holds the run').toBe(true), { timeout: 10_000 });
    const promptFile = join(readFileSync(join(out, 'cwd'), 'utf8').trim(), '..', 'prompt.txt');
    const pid = Number(readFileSync(join(out, 'pid'), 'utf8'));
    expect(pid, 'the stand-in wrote its process id').toBeGreaterThan(1);
    expect(existsSync(promptFile), 'the prompt file is there while the run goes on').toBe(true);
    app = undefined;
    await running.close();
    expect(() => process.kill(pid, 0), 'the CLI process has ended before the app exits').toThrow();
    expect(existsSync(promptFile), 'the prompt file is gone before the app exits').toBe(false);
    expect(await pending, 'the run is cancelled').toMatchObject({ status: 'error', code: 'cancelled' });
  });
});

describe('the facts of the module in a full resolve', () => {
  it('reads the URL of the focused tab through browser_tab_state and strips its query string', async () => {
    const { running } = await boot();
    const folder = await call<{ id: string }>(running, 'ui_create_folder', { title: 'Reviews' });
    const tab = await call<{ leafId: string }>(running, 'browser_new_tab', { folderId: folder.id, url: 'https://github.com/octo/repo/pull/12/files?diff=split' });
    await call(running, 'ui_focus_node', { nodeId: tab.leafId });
    modelSays('task_start', { source: '@focused-page' });
    expect(await resolve(running, 'start a task from this pull request', 'full'), 'the page of the current tab').toMatchObject({
      status: 'proposal',
      proposal: {
        commandId: 'task_start',
        preview: 'Start a task from pull request octo/repo#12 (opens New task)',
        action: { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: folder.id, source: 'https://github.com/octo/repo/pull/12/files' } },
      },
    });
    const other = await call<{ leafId: string }>(running, 'browser_new_tab', { folderId: folder.id, url: 'https://example.test/docs' });
    await call(running, 'ui_focus_node', { nodeId: other.leafId });
    expect(await resolve(running, 'start a task from this page', 'full', 'r2'), 'a page that is no pull request or issue').toMatchObject({ status: 'error', code: 'no_focused_source' });
    await call(running, 'ui_focus_node', { nodeId: folder.id });
    expect(await resolve(running, 'start a task from this folder', 'full', 'r3'), 'a folder has no page').toMatchObject({ status: 'error', code: 'no_focused_source' });
  });

  it('uses the tab the bar opened from when the resolve names it', async () => {
    const { running } = await boot();
    const folder = await call<{ id: string }>(running, 'ui_create_folder', { title: 'Reviews' });
    const opener = await call<{ leafId: string }>(running, 'browser_new_tab', { folderId: folder.id, url: 'https://github.com/octo/repo/pull/21' });
    const current = await call<{ leafId: string }>(running, 'browser_new_tab', { folderId: folder.id, url: 'https://github.com/octo/repo/pull/22' });
    await call(running, 'ui_focus_node', { nodeId: current.leafId });
    await call(running, 'quickbar_open', { leafId: opener.leafId });
    modelSays('task_start', { source: '@focused-page' });
    const result = await call<QuickbarResolveResult>(running, 'quickbar_resolve', { text: 'start a task from this pull request', requestId: 'r1', mode: 'full', leafId: opener.leafId });
    expect(previewOf(result), 'the tab the keyboard was in, not the selected one').toBe('Start a task from pull request octo/repo#21 (opens New task)');
  });

  it('names the profile and the setup step in the preview', async () => {
    const { running } = await boot();
    const profileName = running.services.profile.definition().name;
    modelSays('setup_open', {});
    expect(previewOf(await resolve(running, 'set up my profile', 'full')), 'no step').toBe(`Open Set up ${profileName}`);
    modelSays('setup_open', { step: 'github' });
    expect(previewOf(await resolve(running, 'sign in to github', 'full', 'r2')), 'a step').toBe('Open the setup step Sign in to GitHub');
  });

  it('proposes the New task dialog for the title of the command, naming the current folder', async () => {
    const { running } = await boot();
    const folder = await call<{ id: string }>(running, 'ui_create_folder', { title: 'Reviews' });
    expect(previewOf(await resolve(running, 'Start a task', 'local')), 'nothing is current').toBe('New task in the top level (opens the dialog)');
    await call(running, 'ui_focus_node', { nodeId: folder.id });
    expect(previewOf(await resolve(running, 'Start a task', 'local', 'r2')), 'a folder is current').toBe('New task in Reviews (opens the dialog)');
  });

  it('sends the layouts of the profile in the catalogue and accepts only those', async () => {
    const { running } = await boot();
    const layouts = running.services.layout.list();
    expect(layouts.length, 'the profile has layouts').toBeGreaterThan(0);
    modelSays('layout_switch', { layoutId: layouts[0]!.id });
    expect(previewOf(await resolve(running, 'please change the layout', 'full')), 'a layout of the profile').toBe(`Switch to the ${layouts[0]!.title} layout`);
    const sent = readFileSync(join(out, 'input'), 'utf8');
    const catalogue = JSON.parse(/BEGIN CATALOGUE (\w+)\n([\s\S]*?)\nEND CATALOGUE \1/.exec(sent)?.[2] ?? 'null') as { id: string; input: { properties: { layoutId?: { enum?: string[] } } } }[];
    expect(catalogue.find((item) => item.id === 'layout_switch')?.input.properties.layoutId?.enum, 'the ids of the profile, as the enum of the input').toEqual(layouts.map((layout) => layout.id));
    modelSays('layout_switch', { layoutId: 'no-such-layout' });
    expect(await resolve(running, 'please change the layout', 'full', 'r2'), 'a layout the profile does not have').toMatchObject({ status: 'error', code: 'invalid_input' });
  });
});

describe('a failed run in the real module graph', () => {
  it('answers not_signed_in when the CLI fails and its login check says signed out, and failed when it says signed in', async () => {
    const { running } = await boot();
    writeFileSync(join(out, 'signed-out'), '');
    expect(await resolve(running, 'please fail-the-run', 'full'), 'the run exits non-zero and auth status exits 1').toMatchObject({ status: 'error', code: 'not_signed_in' });
    rmSync(join(out, 'signed-out'));
    expect(await resolve(running, 'please fail-the-run', 'full', 'r2'), 'the run exits non-zero and auth status confirms the login').toMatchObject({ status: 'error', code: 'failed' });
  });

  it('answers no_cli with the purpose of the bar when the CLI is not found', async () => {
    const { running } = await boot();
    process.env['AGIDE_CLAUDE_BIN'] = join(dir, 'no-such-claude');
    const result = await resolve(running, 'switch to the pair layout', 'full');
    expect(result, 'the host tools refuse the start').toMatchObject({ status: 'error', code: 'no_cli', message: expect.stringContaining('the Claude CLI for the quick bar') });
  });
});

describe('probe P6', () => {
  it('note_create from the UI with a folderId puts the note in that folder', async () => {
    const { running } = await boot();
    const folder = await call<{ id: string }>(running, 'ui_create_folder', { title: 'Notes' });
    const other = await call<{ id: string }>(running, 'ui_create_folder', { title: 'Other' });
    await call(running, 'ui_focus_node', { nodeId: other.id });
    const created = await call<{ nodeId: string }>(running, 'note_create', { folderId: folder.id, title: 'Ideas' });
    expect(running.services.tree.get(created.nodeId)?.parentId, 'the note leaf is in the given folder').toBe(folder.id);
  });
});
