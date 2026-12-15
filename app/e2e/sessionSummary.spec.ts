import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';

// The session summary end to end (0043 sections 4.7 and 6): "Summarize" in the tree's menu runs the app's summarizer
// against the fake CLI, whose print mode answers with a fixed summary when the prompt holds a user turn. The profile's Claude
// directory is a temporary one: the app inherits CLAUDE_CONFIG_DIR when it is set, and `~/.claude` of a temporary HOME
// otherwise, so the transcript the test writes is the one the summarizer finds.

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'inbox', 'fixtures', 'fake-claude-hooks.mjs');
const SUMMARY = 'The session fixed the build and wrote its notes.';

let root: string;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agide-summary-'));
  for (const dir of ['data', 'home', 'cwd']) mkdirSync(join(root, dir));
  mkdirSync(join(root, 'home', '.claude'));
  app = await electron.launch({
    args: [MAIN],
    env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: join(root, 'data'), AGIDE_CLAUDE_BIN: FAKE, AGIDE_SESSION_CWD: join(root, 'cwd'), HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'home', '.claude') },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
});

test.afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(root);
  }
});

async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value as T;
}

test('shows the summary on the session row after Summarize, and the inbox card of the session shows none', async () => {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title: 'Release' });
  const { sessionId } = await invoke<{ sessionId: string }>('session_create', { folderId: folder.id, title: 'Build fix', permissionMode: 'default' });
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId })).status, { message: 'session idle' }).toBe('idle');
  const projects = join(root, 'home', '.claude', 'projects', '-work');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', message: { content: 'Fix the build and write the notes' } })}\n`);

  const folderRow = page.getByRole('treeitem', { name: 'Release', exact: true });
  if ((await folderRow.getAttribute('aria-expanded')) !== 'true') await folderRow.dblclick();
  const leaf = page.getByRole('treeitem', { name: /Build fix/ });
  await expect(leaf.getByTestId('session-summary'), 'no mark before a summary').toHaveCount(0);
  await leaf.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Summarize', exact: true }).click();
  const button = leaf.getByTestId('session-summary-button');
  await expect(button, 'the row shows the summary mark').toBeVisible();
  await expect(button, 'the run has ended').toHaveAttribute('data-running', 'false');
  await button.click();
  await expect(page.getByTestId('session-summary-text'), 'the popover shows the summary of the fake CLI').toHaveText(SUMMARY);
  await page.keyboard.press('Escape');

  const request = { tool_name: 'Bash', tool_input: { command: 'npm run release' }, permission_mode: 'default' };
  await invoke('session_send_text', { sessionId, text: `/hook PermissionRequest ${JSON.stringify(request)}` });
  await expect.poll(async () => (await invoke<{ items: unknown[] }>('inbox_list', {})).items.length, { message: 'the request posted an item' }).toBe(1);
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  const rows = page.getByTestId('inbox-row');
  await expect(rows, 'the item of the session is listed').toHaveCount(1);
  await rows.first().click();
  const pane = page.getByTestId('inbox-pane');
  await expect(page.getByTestId('hook-approval-allow'), 'the card of the item is open').toBeVisible();
  await expect(pane, 'the card names the request').toContainText('npm run release');
  await expect(pane, 'the card shows no session summary').not.toContainText(SUMMARY);
});
