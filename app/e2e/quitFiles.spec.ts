import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';
import { RUN_BEST_EFFORT_TASKS } from './launchSwitches';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');

// The app of this file writes its profile as the app of a user does, so a quit can wait for a busy disk: the limit is far above the longest quit.
test.describe.configure({ timeout: 15 * 60_000 });

let userData: string;
let running: ElectronApplication | undefined;
let server: Server;
let origin: string;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-quit-files-'));
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Visited page</title><p>text</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  try {
    await running?.close();
    running = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    removeTrees(userData);
  }
});

async function start(): Promise<Page> {
  running = await electron.launch({ args: [RUN_BEST_EFFORT_TASKS, MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData } });
  const page = await running.firstWindow();
  await expect(page.getByTestId('tree-pane'), 'the window is rendered').toBeVisible();
  return page;
}

async function quit(): Promise<void> {
  await running?.close();
  running = undefined;
}

async function value<T>(page: Page, id: string, input: unknown): Promise<T> {
  const result = (await page.evaluate(([command, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(command as string, args), [id, input] as const)) as CommandResult<T>;
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/** Loads the page of the test server in a new tab of the app's browser. */
async function visit(page: Page, folder: string): Promise<void> {
  const { id } = await value<TreeNode>(page, 'ui_create_folder', { title: folder });
  const { leafId } = await value<{ leafId: string }>(page, 'browser_new_tab', { folderId: id, url: `${origin}/${folder}` });
  await expect.poll(async () => (await value<{ title: string }>(page, 'browser_tab_state', { leafId })).title, { message: 'the page is loaded in the tab' }).toBe('Visited page');
}

/** The files of the profile, as paths below its directory. */
const profileFiles = (): string[] => readdirSync(userData, { recursive: true, encoding: 'utf8' });
/** The files of the database that Chromium keeps for its bounce tracking mitigation. */
const visitedSites = (): string[] => profileFiles().filter((file) => basename(file).startsWith('DIPS'));
/** The compiled preload scripts that Electron stored in the profile, each with the time at which it was written. */
const storedPreloadScripts = (): Record<string, number> =>
  Object.fromEntries(profileFiles().filter((file) => file.includes('electron-preload') && file.endsWith('.cache')).map((file) => [file, statSync(join(userData, file)).mtimeMs]));

/**
 * No step waits for a file of the profile: Chromium and Electron write these files on a thread of background priority, which
 * can wait for minutes while other programs use the machine. On such a machine the first start can end without a stored script,
 * and the second start then runs as the first one does.
 */
test('keeps no database of visited sites, and starts again in the profile that the first start left', async () => {
  const first = await start();
  const tasksHeldBack = await running!.evaluate(({ app }) => app.commandLine.hasSwitch('disable-best-effort-tasks'));
  expect(tasksHeldBack, 'the app runs the tasks of the lowest priority').toBe(false);
  await visit(first, 'one');
  await quit();
  expect(visitedSites(), 'files of the database after the first quit').toEqual([]);
  const stored = storedPreloadScripts();

  const second = await start();
  await visit(second, 'two');
  await quit();
  expect(visitedSites(), 'files of the database after the second quit').toEqual([]);
  // Electron writes the file of a script again when a start cannot use the stored one.
  expect(storedPreloadScripts(), 'the scripts that the first start stored, not written again').toMatchObject(stored);
});
