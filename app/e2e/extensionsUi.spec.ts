import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { BITWARDEN, candidate, pendingRow, row, status, summary, TREE_PENDING } from '../src/renderer/testing/extensions/fakeBackend';
import { attachExtensionsBackend, createExtensionsBackend, type ExtensionsBackend } from './extensionsBackend';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The interface of the browser extensions in the app with hidden windows: the settings section (find a copy in Chrome or Ardia,
 * the settings of the checks for newer versions, the import Dialog, the ticks for added permissions, the service switches and the reload notice, the allowed servers, the blocked requests,
 * removal) and the buttons in the tab chrome (name, badge, activation, focus back to the button when the popup closes). The
 * handlers of the commands and the library's toolbar API are stand-ins in the test process (`extensionsBackend.ts`); the window, the
 * Dialogs and the tab chrome are the real ones. Every click is a hit-tested click of the mouse. The interface takes extensions only
 * from the browser profiles, and the first case checks that the window asks no Google server for anything.
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: ExtensionsBackend;
let requests: string[] = [];
let server: Server;
let origin: string;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-extui-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-extui-cwd-'));
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Fixture page</title><h1>Fixture</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  try {
    backend?.close();
    await app?.close();
    app = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    removeTrees(userData, workdir);
  }
});

async function launch(initial: Parameters<typeof createExtensionsBackend>[0] = {}): Promise<void> {
  backend = createExtensionsBackend(initial);
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  requests = [];
  page.on('request', (request) => requests.push(request.url()));
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  await attachExtensionsBackend(page, backend);
}

const id = (testId: string): Locator => page.getByTestId(testId);

async function openSettings(): Promise<void> {
  await page.getByTestId('tree-pane').click({ button: 'right', position: { x: 200, y: 400 } });
  await page.getByRole('menuitem', { name: 'Profile settings…', exact: true }).click();
  await expect(id('settings-extensions'), 'the extensions section is shown').toBeVisible();
}

const card = (): Locator => id(`extension-${BITWARDEN}`);

test('finds a copy in Chrome, shows what it is and what it can do, and approves it on Import', async () => {
  await launch({
    candidates: [candidate({ version: '2026.11.0', writtenAt: '2026-11-25T08:00:00.000Z' })],
    imported: { '2026.11.0': pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'] }) }) },
  });
  await openSettings();
  await expect(id('extensions-empty'), 'nothing is imported').toContainText('No browser extensions');
  await expect(page.getByRole('button', { name: /web store|download/i }), 'no way to download from the Chrome Web Store').toHaveCount(0);
  await expect(id('extensions-find'), 'the button names both browsers').toHaveText('Find in Chrome and Ardia');
  await id('extensions-find').click();
  await expect(id('extensions-candidates'), 'the table of what the browsers have').toContainText('Work');
  await expect(id('extensions-candidates')).toContainText('2026.11.0');
  await id('candidate-import-0').click();
  const dialog = id('extension-import-dialog');
  await expect(dialog, 'the import Dialog').toBeVisible();
  await expect(id('extension-import-source'), 'where it came from').toHaveText('from Chrome profile Work');
  await expect(id('extension-import-verification'), 'how it was checked').toHaveText('Signed by the Chrome Web Store');
  await expect(id('extension-import-capabilities'), 'what it can do').toContainText('Reads and changes every page of the services where you turn it on');
  await expect(id('extension-import-capabilities')).toContainText('Cannot start programs on your Mac (native messaging is off)');
  await id('extension-import-confirm').click();
  await expect(dialog, 'the Dialog closed').toBeHidden();
  await expect(card(), 'the extension has a card').toContainText('Vault');
  await expect.poll(() => backend.callsOf('browser_extension_approve'), { message: 'the approval names the version by its tree hash' }).toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING, acceptedPermissions: [] }]);
  expect(requests.filter((url) => /(^|\.)(google|googleapis|gvt1|gstatic)\.com/.test(new URL(url).hostname)), 'the window asked no Google server for anything').toEqual([]);
});

test('finds a copy in Ardia, imports it from the Ardia profile, and keeps the settings of the checks', async () => {
  await launch({
    statuses: [status({ update: { extensionId: BITWARDEN, version: '2026.11.0', source: { kind: 'ardia_profile', profile: 'Default', profileName: 'Home' } } })],
    candidates: [candidate({ browser: 'ardia', profileFolder: 'Default', profileName: 'Home', version: '2026.11.0' })],
    imported: { '2026.11.0': pendingRow({ source: { kind: 'ardia_profile', profile: 'Default', writtenAt: '2026-11-25T08:00:00.000Z' } }) },
    monitor: { scanBrowsersAtStart: true, scanIntervalMinutes: 60 },
  });
  await openSettings();
  await expect(id('extension-update'), 'the offer names the browser and the profile').toContainText('Version 2026.11.0 is in your Ardia profile Home.');
  await expect(id('extension-check-browsers'), 'the card checks both browsers').toHaveText('Check Chrome and Ardia for updates');

  await expect(id('extensions-monitor-start'), 'the checks at start are on').toHaveAttribute('aria-checked', 'true');
  await id('extensions-monitor-start').click();
  await expect.poll(() => backend.callsOf('browser_extensions_set_monitor'), { message: 'the switch saves only itself' }).toEqual([{ scanBrowsersAtStart: false }]);
  const minutes = id('extensions-monitor-minutes');
  await minutes.fill('15');
  await minutes.press('Enter');
  await expect.poll(() => backend.callsOf('browser_extensions_set_monitor').at(-1), { message: 'the interval saves on Enter, only itself' }).toEqual({ scanIntervalMinutes: 15 });

  await id('extension-update-import').click();
  await expect(id('extension-import-source'), 'where it came from').toHaveText('from Ardia profile Home');
  await id('extension-import-confirm').click();
  await expect(id('extension-import-dialog')).toBeHidden();
  expect(backend.callsOf('browser_extension_import'), 'the import names the browser').toEqual([{ extensionId: BITWARDEN, browser: 'ardia', profileFolder: 'Default', version: '2026.11.0' }]);
});

test('asks for a tick on each permission that an update adds before it enables Import', async () => {
  await launch({
    statuses: [status({ approved: row({ permissions: summary({ permissions: ['storage'] }) }), pending: pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'], hostPermissions: ['<all_urls>', 'https://b.test/*'] }) }), services: ['github'] })],
  });
  await openSettings();
  await id('extension-review').click();
  await expect(id('extension-import-confirm'), 'Import waits for the ticks').toBeDisabled();
  await expect(id('extension-import-added-0'), 'the first added permission in words').toBeVisible();
  await expect(id('extension-import-added')).toContainText('Permission: tabs');
  await id('extension-import-added-0').click();
  await expect(id('extension-import-confirm'), 'one box is still open').toBeDisabled();
  await id('extension-import-added-1').click();
  await expect(id('extension-import-confirm'), 'all ticked').toBeEnabled();
  await id('extension-import-confirm').click();
  await expect(id('extension-import-dialog')).toBeHidden();
  await expect(id('extension-reload-github'), 'open tabs of the service that runs it need a reload').toContainText('Open tabs of GitHub get the change when they reload');
  await expect.poll(() => backend.callsOf('browser_extension_approve'), { message: 'the keys of the ticked permissions' }).toEqual([
    { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING, acceptedPermissions: ['permission:tabs', 'host:https://b.test/*'] },
  ]);
});

test('warns about a copy that is not tied to the Chrome Web Store and asks for a second confirmation before Import', async () => {
  await launch({
    candidates: [candidate({ version: '2026.11.0' })],
    imported: { '2026.11.0': pendingRow({ verification: 'tree_hashes' }) },
  });
  await openSettings();
  await id('extensions-find').click();
  await id('candidate-import-0').click();
  await expect(id('extension-import-unsigned'), 'the notice names the case').toContainText('no Web Store signature');
  await expect(id('extension-import-verification'), 'the chip is not a good sign').toHaveText('No Web Store signature');
  await expect(id('extension-import-confirm'), 'Import waits for the confirmation').toBeDisabled();
  await id('extension-import-unsigned-confirm').click();
  await expect(id('extension-import-confirm'), 'confirmed').toBeEnabled();
  await id('extension-import-confirm').click();
  await expect(id('extension-import-dialog')).toBeHidden();
  await expect(id('extension-unsigned'), 'the card warns as well').toContainText('no Web Store signature');
});

test('turns a service on, says that open tabs need a reload, and reloads them on request', async () => {
  await launch({ statuses: [status()] });
  await openSettings();
  await expect(id('extension-service-github'), 'off at the start').toHaveAttribute('aria-checked', 'false');
  await id('extension-service-github').click();
  await expect(id('extension-service-github'), 'on').toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => backend.callsOf('browser_extension_set_services'), { message: 'the host was told' }).toEqual([{ extensionId: BITWARDEN, services: ['github'] }]);
  await expect(id('extension-reload-github'), 'the notice').toContainText('Open tabs of GitHub get the change when they reload');
  await id('extension-reload-github').getByRole('button', { name: 'Reload them' }).click();
  await expect(id('extension-reload-github'), 'the notice is gone').toHaveCount(0);
  await expect.poll(() => backend.callsOf('browser_extension_reload_tabs'), { message: 'the tabs of the service reload' }).toEqual([{ service: 'github' }]);
});

test('edits the allowed servers: adds one in its canonical spelling, refuses a bad pattern with a reason, removes one', async () => {
  await launch({ statuses: [status()] });
  await openSettings();
  const field = id('extension-host-input');
  await field.fill('*.com');
  await page.getByRole('button', { name: 'Add server' }).click();
  await expect(card(), 'the reason for the refusal').toContainText('a public suffix alone would allow a whole registry');
  expect(backend.callsOf('browser_extension_set_hosts'), 'nothing was sent').toEqual([]);
  await field.fill(' API.Example.com ');
  await page.getByRole('button', { name: 'Add server' }).click();
  await expect(id('extension-hosts'), 'the new host is listed').toContainText('api.example.com');
  await page.getByRole('button', { name: 'Remove *.bitwarden.com' }).click();
  await expect(id('extension-hosts'), 'the removed pattern is gone').not.toContainText('*.bitwarden.com');
  await expect.poll(() => backend.callsOf('browser_extension_set_hosts').at(-1), { message: 'the saved list' }).toEqual({ extensionId: BITWARDEN, allowHosts: ['bitwarden.com', 'api.example.com'] });
});

test('lists a request that was blocked when the host announces it, and allows the host from the list', async () => {
  await launch({ statuses: [status()] });
  await openSettings();
  await expect(id('extension-blocked'), 'nothing blocked yet').toContainText('No request was blocked');
  backend.statuses = [status({ blocked: [{ extensionId: BITWARDEN, service: 'github', host: 'telemetry.example.com', count: 3, firstAt: '2026-12-04T10:00:00.000Z', lastAt: '2026-12-04T15:20:00.000Z' }] })];
  await backend.announce({ type: 'browser.extension_host_blocked', extensionId: BITWARDEN, service: 'github', host: 'telemetry.example.com' });
  await expect(id('extension-blocked'), 'the host, its service and its count').toContainText('telemetry.example.com');
  await expect(id('extension-blocked')).toContainText('GitHub');
  await page.getByRole('button', { name: 'Allow telemetry.example.com' }).click();
  await expect.poll(() => backend.callsOf('browser_extension_set_hosts').at(-1), { message: 'the host is allowed by its exact name' }).toEqual({ extensionId: BITWARDEN, allowHosts: ['bitwarden.com', '*.bitwarden.com', 'telemetry.example.com'] });
});

test('removes the extension after asking, with the choice to clear its data, and says that open tabs need a reload', async () => {
  await launch({ statuses: [status({ services: ['slack'] })] });
  await openSettings();
  await card().getByRole('button', { name: 'Remove…' }).click();
  await expect(id('extension-remove-dialog'), 'asked first').toBeVisible();
  await id('extension-remove-clear').click();
  await id('extension-remove-confirm').click();
  await expect(id('extensions-empty'), 'the section is empty again').toBeVisible();
  await expect(id('extensions-removed-reload'), 'the tabs of the service that ran it').toContainText('Open tabs of Slack get the change when they reload');
  await expect.poll(() => backend.callsOf('browser_extension_remove'), { message: 'with the data cleared' }).toEqual([{ extensionId: BITWARDEN, clearData: true }]);
});

test('shows a button for each extension in the tab chrome, activates it for the tab, and returns focus to it when the popup closes', async () => {
  await launch();
  const created = (await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('ui_create_folder', { title: 'Project A' }))) as CommandResult<TreeNode>;
  if (!created.ok) throw new Error(created.error.message);
  const tab = (await page.evaluate(([folderId, url]) => (globalThis as unknown as { api: RendererApi }).api.invoke('browser_new_tab', { folderId, url }), [created.value.id, origin] as const)) as CommandResult<{ leafId: string }>;
  if (!tab.ok) throw new Error(tab.error.message);
  const folderRow = page.getByRole('treeitem', { name: 'Project A', exact: true });
  const tabRow = page.getByRole('treeitem', { name: new RegExp(`^(${new URL(origin).hostname.replaceAll('.', '\\.')}|Fixture page)$`) });
  await expect(folderRow).toBeVisible();
  await expect(async () => {
    if ((await folderRow.getAttribute('aria-expanded')) === 'false') await folderRow.dblclick();
    await expect(tabRow, 'the folder shows its tab').toBeVisible({ timeout: 1000 });
  }, 'the folder is open').toPass();
  backend.tabExtensions['web'] = { contentsId: 7, extensions: [{ id: BITWARDEN, title: 'Vault' }] };
  backend.toolbar['persist:web'] = { activeTabId: 7, actions: [{ id: BITWARDEN, title: 'Vault', popup: 'popup.html', text: '3', tabs: {} }] };
  await tabRow.click();
  const button = page.getByRole('button', { name: 'Vault, 3' });
  await expect(button, 'the extension\'s button, named by its title and badge').toBeVisible();
  await expect(button, 'a popup opens from it').toHaveAttribute('aria-haspopup', 'dialog');
  await expect(button, 'closed at the start').toHaveAttribute('aria-expanded', 'false');
  await button.click();
  await expect(button, 'open while its popup is').toHaveAttribute('aria-expanded', 'true');
  const activation = () => backend.toolbarCalls.find((call) => call.operation === 'activate');
  await expect.poll(() => activation()?.args[0], { message: 'the partition of the tab\'s service' }).toBe('persist:web');
  await expect.poll(() => activation()?.args[1], { message: 'the click for the tab, with the rectangle of the button' }).toMatchObject({ eventType: 'click', extensionId: BITWARDEN, tabId: 7, anchorRect: { width: expect.any(Number) } });
  await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { blur(): void } | null } }).document.activeElement?.blur());
  await backend.announce({ type: 'browser.extension_popup_closed', service: 'web', extensionId: BITWARDEN });
  await expect(button, 'closed when the host says so').toHaveAttribute('aria-expanded', 'false');
  await expect(button, 'focus is back on the button').toBeFocused();
});
