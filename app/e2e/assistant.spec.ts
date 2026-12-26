import { existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { McpConfigJson } from '../src/core/mcp/types';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';
import { connectAsSession, toolJson, recordedLaunches, flag, type RecordedLaunch } from './sessionMcp';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude-m3.mjs');
let root: string;
let home: string;
let app: ElectronApplication | undefined;
let page: Page;
test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agide-assistant-'));
  home = join(root, 'home');
  for (const dir of [home, join(root, 'data'), join(root, 'cwd'), join(root, 'claude')]) mkdirSync(dir);
  await launch();
});
test.afterEach(async () => {
  try { await app?.close(); app = undefined; }
  finally { removeTrees(root); }
});
async function launch(offered = true) {
  const env = { ...process.env };
  delete env['AGIDE_ASSISTANT'];
  app = await electron.launch({ args: [MAIN], env: { ...env, ...(offered ? { AGIDE_ASSISTANT: 'on' } : {}), AGIDE_HIDDEN: '1', AGIDE_USER_DATA: join(root, 'data'), AGIDE_CLAUDE_BIN: FAKE, AGIDE_SESSION_CWD: join(root, 'cwd'), HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), FAKE_CLAUDE_ROOT: join(root, 'claude'), FAKE_CLAUDE_RECORD: join(root, 'launches.jsonl'), FAKE_CLAUDE_INPUT: join(root, 'inputs.jsonl') } });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'window rendered').toBeVisible();
}
async function invoke<T>(id: string, input: unknown = {}): Promise<T> {
  const result = await page.evaluate(([command, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(command, args), [id, input] as const) as CommandResult<T>;
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
}
const launches = () => recordedLaunches(join(root, 'launches.jsonl')) as (RecordedLaunch & { cwd: string })[];
const folder = () => page.locator('.tree-item[data-kind="folder"]').filter({ has: page.getByText('Assistant', { exact: true }) });
const leaf = () => page.locator('.tree-item[data-kind="leaf"]').filter({ has: page.getByText('Assistant', { exact: true }) });
async function settings() {
  await page.getByTestId('tree-pane').click({ button: 'right', position: { x: 200, y: 400 } });
  await page.getByRole('menuitem', { name: 'Profile settings…', exact: true }).click();
  await expect(page.getByTestId('assistant-switch'), 'assistant setting visible').toBeVisible();
}
async function expand() {
  if (await folder().getAttribute('aria-expanded') === 'false') await folder().dblclick();
  await expect(leaf(), 'assistant leaf visible').toBeVisible();
}
async function enable() {
  await settings();
  await page.getByTestId('assistant-switch').click();
  await expect(page.getByTestId('assistant-status'), 'assistant starts').toContainText('On.');
  await expect.poll(() => launches().length, 'launch recorded').toBe(1);
  await page.keyboard.press('Escape');
  await expand();
}
async function menu(target: ReturnType<typeof folder>, label: string) {
  await target.click({ button: 'right' });
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}
async function treeShape(): Promise<unknown> {
  const { nodes } = await invoke<{ nodes: TreeNode[] }>('ui_list_tree');
  const below = (parentId: string | null): unknown[] => nodes.filter(n => n.parentId === parentId).sort((a, b) => a.order - b.order).map(n => n.kind === 'folder' ? { [n.title]: below(n.id) } : n.title);
  return below(null);
}
test('a new profile has the assistant off and no launch or folder', async () => {
  expect((await invoke<{ nodes: TreeNode[] }>('ui_list_tree')).nodes.some(n => n.sealedBy === 'assistant'), 'no assistant folder').toBe(false);
  await settings();
  await expect(page.getByTestId('assistant-switch'), 'switch off').toHaveAttribute('aria-checked', 'false');
  expect(launches(), 'no assistant launch').toEqual([]);
});
test('turning on creates the assistant and launches with restricted arguments', async () => {
  await enable();
  const { nodes } = await invoke<{ nodes: TreeNode[] }>('ui_list_tree');
  const assistant = nodes.find(n => n.sealedBy === 'assistant')!;
  expect(assistant.order, 'assistant first at top level').toBe(0);
  expect(assistant.parentId, 'assistant at top level').toBeNull();
  expect(nodes.filter(n => n.parentId === assistant.id).map(n => n.title).sort(), 'leaf and preferences note created').toEqual(['Assistant', 'Preferences']);
  const launch = launches()[0]!;
  for (const arg of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome']) expect(launch.args, `launch includes ${arg}`).toContain(arg);
  expect(flag(launch.args, '--tools'), 'built-in tools disabled').toBe('');
  expect(flag(launch.args, '--model'), 'default model').toBe('sonnet');
  expect(launch.args, 'no resume').not.toContain('--resume');
  expect(launch.args, 'no continue').not.toContain('--continue');
  expect(launch.cwd.startsWith(join(realpathSync(home), '.agide-assistant') + '/'), 'assistant directory under temporary home').toBe(true);
});
test('dragging into or out of the assistant folder is refused without changing the tree', async () => {
  await enable();
  await invoke('ui_create_folder', { title: 'Other' });
  const other = page.getByRole('treeitem', { name: 'Other', exact: true });
  await expect(other, 'other folder visible').toBeVisible();
  const before = await treeShape();
  const refusal = "The Assistant folder belongs to the assistant; turn it off or remove it in the assistant's settings";
  await other.dragTo(folder());
  await expect(page.locator('.tree-error'), 'move into assistant refused').toHaveText(refusal);
  expect(await treeShape(), 'first refused move leaves tree').toEqual(before);
  await page.getByRole('treeitem', { name: 'Preferences', exact: true }).dragTo(other);
  await expect(page.locator('.tree-error'), 'move out refused').toHaveText(refusal);
  expect(await treeShape(), 'second refused move leaves tree').toEqual(before);
});
test('Start fresh replaces the assistant leaf with a fresh session', async () => {
  await enable();
  const first = flag(launches()[0]!.args, '--session-id');
  await menu(leaf(), 'Start fresh');
  await expect.poll(() => launches().length, 'fresh launch recorded').toBe(2);
  expect(flag(launches()[1]!.args, '--session-id'), 'fresh session id').not.toBe(first);
  await expect(leaf(), 'only one assistant leaf').toHaveCount(1);
});
test('an off assistant stays off after restart and Resume explains how to start it', async () => {
  await enable();
  await menu(leaf(), 'Turn off');
  await expect.poll(async () => (await invoke<{ state: { enabled: boolean } }>('assistant_state')).state.enabled, 'assistant off').toBe(false);
  await app!.close(); app = undefined;
  const count = launches().length;
  await launch(); await expand();
  await leaf().click();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(page.getByText('This is a former assistant session; turn the assistant on to start it fresh', { exact: true }), 'resume refusal visible').toBeVisible();
  expect(launches().length, 'restart and refused resume start nothing').toBe(count);
});
test('confirmed removal from the folder menu removes the assistant folder', async () => {
  await enable();
  await menu(folder(), 'Turn off and remove…');
  await page.getByTestId('assistant-remove').getByRole('button', { name: 'Turn off and remove', exact: true }).click();
  await expect(folder(), 'folder removed').toHaveCount(0);
  await expect(page.getByTestId('assistant-remove'), 'dialog closes').toHaveCount(0);
});

test('terminal checks hold back the assistant without the environment switch', async () => {
  await app!.close(); app = undefined; await launch(false);
  await settings();
  await expect(page.getByTestId('assistant-switch'), 'unoffered switch disabled').toBeDisabled();
  await expect(page.getByText('Not offered yet: checks of Claude in a terminal are open.'), 'terminal checks explained').toBeVisible();
  const answer = await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('assistant_enable', {}));
  expect(answer, 'enable refused before launch').toMatchObject({ ok: false, error: { code: 'refused' } });
  expect((await invoke<{ nodes: TreeNode[] }>('ui_list_tree')).nodes.some(n => n.sealedBy === 'assistant'), 'no assistant folder').toBe(false);
  expect(existsSync(join(home, '.agide-assistant')), 'no assistant directory on disk').toBe(false);
  expect(launches(), 'no assistant process').toEqual([]);
});

const inputs = (): { sessionId: string; text: string }[] => existsSync(join(root, 'inputs.jsonl'))
  ? readFileSync(join(root, 'inputs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { sessionId: string; text: string }) : [];

test('the quick bar sends the user line to the assistant and refuses a mention', async () => {
  await enable();
  await folder().click();
  await page.keyboard.press('Meta+t');
  await page.getByTestId('quickbar-input').fill('> Which tasks wait?');
  await expect(page.getByTestId('quickbar-preview'), 'assistant preview').toHaveText('Ask the assistant: Which tasks wait?');
  await expect(page.getByTestId('quickbar-origin'), 'local rule chip').toHaveText('Local');
  await expect(async () => {
    if (await page.getByTestId('quickbar').isVisible()) await page.keyboard.press('Enter');
    await expect(page.getByTestId('quickbar'), 'bar closes after send').toHaveCount(0);
  }, 'Enter runs after the preview guard').toPass({ timeout: 10_000 });
  await expect.poll(inputs, 'one line delivered to assistant session').toEqual([{ sessionId: flag(launches()[0]!.args, '--session-id'), text: 'Which tasks wait?' }]);
  await expect(page.locator('.xterm').first(), 'assistant terminal visible').toBeVisible();
  await page.keyboard.press('Meta+t');
  await page.getByTestId('quickbar-input').fill('> look at @notes.md');
  await expect(page.getByTestId('quickbar-error'), 'mention refused').toHaveText("An @ can attach a file. Type it in the assistant's terminal");
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('quickbar-error'), 'mention remains refused').toHaveText("An @ can attach a file. Type it in the assistant's terminal");
  expect(inputs(), 'no second submitted line').toHaveLength(1);
});

test('Activity undoes a folder creation and explains a changed folder', async () => {
  await enable();
  const launched = launches()[0]! as unknown as RecordedLaunch & { readonly mcpConfig: McpConfigJson };
  const client = await connectAsSession({ ...launched, mcpConfigFile: { mode: 0o600, content: JSON.stringify(launched.mcpConfig) } });
  try {
    const create = async (title: string) => {
      const answer = toolJson<{ status: string }>(await client.callTool({ name: 'assistant_organise', arguments: { ops: [{ op: 'create_folder', parentId: null, title }] } }));
      expect(answer.status, 'folder creation completed').toBe('done');
      await expect(page.getByRole('treeitem', { name: title, exact: true }), 'created folder in tree').toBeVisible();
    };
    await create('Planning');
    await menu(folder(), 'Activity');
    const activity = page.getByTestId('assistant-activity');
    await expect(activity, 'Activity pane opened').toBeVisible();
    const planning = activity.getByTestId('assistant-activity-row').filter({ hasText: 'Planning' }).first();
    await expect(planning, 'completed row').toContainText('Done');
    await planning.getByRole('button', { name: /^Undo:/ }).click();
    await expect(page.getByRole('treeitem', { name: 'Planning', exact: true }), 'undo removes folder').toHaveCount(0);
    await expect(planning, 'undo outcome').toContainText('Done, undone');
    await create('Later');
    const { nodes } = await invoke<{ nodes: TreeNode[] }>('ui_list_tree');
    await invoke('ui_rename_node', { nodeId: nodes.find(node => node.title === 'Later')!.id, title: 'Later changed' });
    const later = activity.getByTestId('assistant-activity-row').filter({ hasText: 'Later' }).first();
    await later.getByRole('button', { name: /^Undo:/ }).click();
    await expect(later, 'changed folder cannot be undone').toContainText('Not undone: The folder has changed since.');
    await expect(page.getByRole('treeitem', { name: 'Later changed', exact: true }), 'changed folder retained').toBeVisible();
  } finally { await client.close(); }
});
