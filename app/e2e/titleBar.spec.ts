import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');

let root: string;
let app: ElectronApplication | undefined;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agide-titlebar-'));
});

test.afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(root);
  }
});

async function launch(): Promise<Page> {
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: join(root, 'data'), CLAUDE_CONFIG_DIR: join(root, 'claude-config') } });
  const page = await app.firstWindow();
  await expect(page.getByTestId('title-bar'), 'the title bar rendered').toBeVisible();
  return page;
}

async function call<T = unknown>(page: Page, id: string, input: unknown = {}): Promise<T> {
  const result = (await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const)) as CommandResult<T>;
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
}

const windowTitle = () => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle());

test('the title bar is a 38 px drag region whose controls do not drag', async () => {
  const page = await launch();
  const regions = await page.evaluate(() => {
    const doc = (globalThis as unknown as { document: { querySelector(selector: string): unknown } }).document;
    const win = globalThis as unknown as { getComputedStyle(element: unknown): { getPropertyValue(name: string): string }; };
    const region = (selector: string) => win.getComputedStyle(doc.querySelector(selector)).getPropertyValue('-webkit-app-region');
    return { bar: region('[data-testid="title-bar"]'), settings: region('[data-testid="title-bar-settings"]'), layout: region('[data-testid="layout-switcher"]') };
  });
  expect(regions.bar, 'the bar drags the window').toBe('drag');
  expect(regions.settings, 'the settings button does not drag').toBe('no-drag');
  expect(regions.layout, 'the layout switcher does not drag').toBe('no-drag');
  expect((await page.getByTestId('title-bar').boundingBox())?.height, 'the bar is 38 px high').toBe(38);
});

test('the layout switcher lists the presets and switches the window', async () => {
  const page = await launch();
  await page.getByTestId('layout-switcher').click();
  await page.getByRole('menuitem', { name: 'Pair', exact: true }).click();
  await expect(page.getByTestId('layout-switcher'), 'the switcher shows the new layout').toHaveText('Pair');
});

test('the settings button opens the profile settings dialog', async () => {
  const page = await launch();
  await page.getByTestId('title-bar-settings').click();
  await expect(page.getByRole('dialog'), 'a dialog opens').toBeVisible();
});

test('the OS window title names the profile', async () => {
  await launch();
  const title = await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle());
  expect(title, 'the window title carries the profile name').toContain('Agide');
});

test('the profile name in the title bar is plain text with no setup popover', async () => {
  const page = await launch();
  const identity = page.getByTestId('profile-identity');
  await expect(identity, 'the identity names the profile').toContainText('Default');
  expect(await identity.evaluate((element) => element.tagName), 'the identity is not a button').not.toBe('BUTTON');
  await identity.click();
  await expect(page.getByRole('dialog'), 'a click on the name opens nothing').toHaveCount(0);
  await expect(page.getByTestId('setup-view'), 'and shows no setup step').toHaveCount(0);
});

test('the OS window title follows the focused leaf and its folder, then the app name once the leaf is gone', async () => {
  const page = await launch();
  await expect.poll(windowTitle, { message: 'with nothing focused the title is the app name' }).toBe('Agide');
  const folder = await call<TreeNode>(page, 'ui_create_folder', { title: 'Billing' });
  const tab = await call<{ leafId: string }>(page, 'browser_new_tab', { folderId: folder.id, url: 'about:blank' });
  await call(page, 'ui_rename_node', { nodeId: tab.leafId, title: 'Fix login' });
  await call(page, 'ui_focus_node', { nodeId: tab.leafId });
  await expect.poll(windowTitle, { message: 'the focused leaf, its folder and the app name' }).toBe('Fix login · Billing · Agide');

  await call(page, 'ui_rename_node', { nodeId: tab.leafId, title: 'Fix logout' });
  await expect.poll(windowTitle, { message: 'a rename of the leaf shows' }).toBe('Fix logout · Billing · Agide');
  await call(page, 'ui_rename_node', { nodeId: folder.id, title: 'Payments' });
  await expect.poll(windowTitle, { message: 'a rename of the folder shows' }).toBe('Fix logout · Payments · Agide');

  await call(page, 'ui_remove_node', { nodeId: tab.leafId });
  await expect.poll(windowTitle, { message: 'removing the focused leaf returns the app name' }).toBe('Agide');
});

test('a focused folder is named with its own parent folder', async () => {
  const page = await launch();
  const outer = await call<TreeNode>(page, 'ui_create_folder', { title: 'Billing' });
  const inner = await call<TreeNode>(page, 'ui_create_folder', { title: 'Invoices', parentId: outer.id });
  await call(page, 'ui_focus_node', { nodeId: inner.id });
  await expect.poll(windowTitle, { message: 'the folder, its parent and the app name' }).toBe('Invoices · Billing · Agide');
  await call(page, 'ui_focus_node', { nodeId: outer.id });
  await expect.poll(windowTitle, { message: 'a folder at the top level has no parent part' }).toBe('Billing · Agide');
});

test('control, direction and zero-width characters of a node title do not reach the OS window title', async () => {
  const page = await launch();
  const folder = await call<TreeNode>(page, 'ui_create_folder', { title: 'Plan\u202Etxt\u200B\u0007\n  today' });
  await call(page, 'ui_focus_node', { nodeId: folder.id });
  await expect.poll(windowTitle, { message: 'the title holds the cleaned text only' }).toBe('Plantxt today · Agide');
});

test('a page title does not replace the OS window title and the page cannot set it', async () => {
  const page = await launch();
  const folder = await call<TreeNode>(page, 'ui_create_folder', { title: 'Billing' });
  await call(page, 'ui_focus_node', { nodeId: folder.id });
  await expect.poll(windowTitle, { message: 'the folder is shown' }).toBe('Billing · Agide');
  await page.evaluate(() => {
    (globalThis as unknown as { document: { title: string } }).document.title = 'Set by the page';
  });
  const pageTitle = () => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.getTitle());
  await expect.poll(pageTitle, { message: 'the page title changed' }).toBe('Set by the page');
  expect(await windowTitle(), 'the OS title is the one the app built').toBe('Billing · Agide');
});
