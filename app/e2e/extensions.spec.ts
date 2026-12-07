import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { addedPermissions, permissionKey, summarize } from '../src/core/browser/extensions/manifestRules';
import type { ExtensionStatus, ExtensionVersion, ImportCandidate } from '../src/core/browser/extensions/types';
import type { CommandResult } from '../src/core/commands/types';
import type { InboxItem } from '../src/core/inbox/types';
import type { TreeNode } from '../src/core/tree/types';
import { profilePaths } from '../src/core/profile/paths';
import type { RendererApi } from '../src/shared/ipc';
import { fakeGhEnvironment } from './fakeTools';
import { buildFixtureExtension } from './fixtures/extensions/fixtureExtension';

/*
 * Browser extensions end to end with hidden windows (record 0049 section 6). Run after `pnpm build` with
 * `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/extensions.spec.ts`. The fixture extension comes in through the test seam
 * `__agideExtensions.importDirectory` of the main process, is approved with the approval command and switched on for `web`.
 * The popup is opened as the toolbar button does, with `window.browserAction.activate` from the app window. The app runs on a
 * profile root, so the settings are kept in a file and a restart sees them. A hidden run reads the browser profiles from
 * `chrome-data` and `ardia-data` under the data directory, so a test plants a version folder there and imports it from the
 * profile with the commands.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
/** A host outside the allowlist that the resolver rules of the launch map to loopback. */
const OUTSIDE = 'outside.agide.test';

const PAGE = `<!doctype html><html><head><title>Extension fixture</title></head><body><h1>Extension fixture</h1></body></html>`;

/** The profile root: the settings of a profile live in a file under it, so they come back after a restart. */
let root: string;
let scratch: string;
let running: ElectronApplication | undefined;
let server: Server;
let port: number;
let origin: string;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agide-extensions-'));
  scratch = mkdtempSync(join(tmpdir(), 'agide-extensions-files-'));
  server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
});

test.afterEach(async () => {
  await running?.close();
  running = undefined;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of [root, scratch]) {
    makeWritable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The installer locks approved folders; the test unlocks them to change a file and to clean up. */
function makeWritable(path: string): void {
  try {
    chmodSync(path, statSync(path).isDirectory() ? 0o755 : 0o644);
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) makeWritable(join(path, name));
  } catch {
    // Gone already.
  }
}

async function launch(): Promise<Page> {
  running = await electron.launch({ args: [MAIN, '--profile=default', `--host-resolver-rules=MAP ${OUTSIDE} 127.0.0.1`], env: { ...fakeGhEnvironment(root).env, AGIDE_HIDDEN: '1', AGIDE_ROOT: root } });
  const page = await running.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'tree is rendered').toBeVisible();
  return page;
}

async function value<T>(page: Page, id: string, input?: unknown): Promise<T> {
  const result = (await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const)) as CommandResult<T>;
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
}

async function enableFixture(page: Page): Promise<ExtensionVersion> {
  const built = buildFixtureExtension(join(scratch, 'agide-test-extension'));
  const version = (await (running as ElectronApplication).evaluate(async (_electron, dir) => {
    const seam = (globalThis as { __agideExtensions?: { importDirectory(path: string): Promise<unknown> } }).__agideExtensions;
    if (seam === undefined) throw new Error('the extensions module has no test seam __agideExtensions in this build');
    return seam.importDirectory(dir);
  }, built.dir)) as ExtensionVersion;
  expect(version, 'a pending row of the fixture').toMatchObject({ extensionId: built.id, state: 'pending' });
  const acceptedPermissions = addedPermissions(summarize(undefined), version.permissions).map(permissionKey);
  const approved = await value<{ version: ExtensionVersion }>(page, 'browser_extension_approve', { extensionId: version.extensionId, version: version.version, treeHash: version.treeHash, acceptedPermissions });
  await value(page, 'browser_extension_set_services', { extensionId: version.extensionId, services: ['web'] });
  return approved.version;
}

async function openTab(page: Page, url: string): Promise<string> {
  const folder = await value<TreeNode>(page, 'ui_create_folder', { title: 'Extensions' });
  const { leafId } = await value<{ leafId: string }>(page, 'browser_new_tab', { folderId: folder.id, url });
  // The tab chrome, with the extension buttons, is drawn only for the tab that the surface shows.
  await value(page, 'ui_focus_node', { nodeId: leafId });
  return leafId;
}

/** Runs a script in the main world of the fixture tab. */
async function tabScript<T>(code: string): Promise<T | undefined> {
  return (running as ElectronApplication).evaluate(
    async ({ webContents }, [script, prefix]) => {
      const tab = webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(prefix));
      return tab === undefined ? undefined : tab.executeJavaScript(script);
    },
    [code, origin] as const,
  ) as Promise<T | undefined>;
}

const marked = () => tabScript<string | null>("document.documentElement.getAttribute('data-agide-test-extension')");

async function loaded(service: string): Promise<string[]> {
  return (running as ElectronApplication).evaluate((_electron, id) => (globalThis as { __agideExtensions?: { loaded(service: string): string[] } }).__agideExtensions?.loaded(id) ?? [], service);
}

async function state(page: Page, extensionId: string): Promise<ExtensionStatus | undefined> {
  return (await value<{ extensions: ExtensionStatus[] }>(page, 'browser_extensions_state', {})).extensions.find((entry) => entry.extensionId === extensionId);
}

/** Opens the popup for the fixture tab from the app window, as the toolbar button does. */
async function openPopup(page: Page, extensionId: string): Promise<Page> {
  const app = running as ElectronApplication;
  const contentsId = await app.evaluate(({ webContents }, prefix) => webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(prefix))?.id ?? -1, origin);
  await page.evaluate(
    ([id, tabId]) =>
      (globalThis as unknown as { browserAction: { activate(partition: string, details: unknown): Promise<void> } }).browserAction.activate('persist:web', {
        eventType: 'click',
        extensionId: id,
        tabId,
        anchorRect: { x: 0, y: 0, width: 16, height: 16 },
      }),
    [extensionId, contentsId] as const,
  );
  // The window exists before it shows the extension's address, so the address is read until it does.
  const prefix = `chrome-extension://${extensionId}/`;
  let found: Page | undefined;
  await expect.poll(() => (found = app.windows().find((candidate) => candidate.url().startsWith(prefix))) !== undefined, { message: 'the popup opened' }).toBe(true);
  return found as Page;
}

test('runs the fixture in web: the content script, the toolbar action, the popup as a child of the app window, Escape', async () => {
  const page = await launch();
  const { extensionId } = await enableFixture(page);
  await openTab(page, `${origin}/page`);
  await expect.poll(marked, { message: 'the content script marks the page' }).toBe('content-script');
  expect(await loaded('web'), 'loaded in web').toEqual([extensionId]);

  await expect(page.getByRole('button', { name: 'Agide test action' }), 'the toolbar shows the action with its label').toBeVisible();

  const popup = await openPopup(page, extensionId);
  const parented = await (running as ElectronApplication).evaluate(({ BrowserWindow }, id) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().startsWith(`chrome-extension://${id}/`));
    return window?.getParentWindow()?.webContents.getURL().startsWith('file:') ?? false;
  }, extensionId);
  expect(parented, 'the popup is a child of the app window').toBe(true);
  // A hidden popup is never shown, so a key sent through the debugger does not reach it; the key goes in through the input path of its contents.
  const closed = popup.waitForEvent('close');
  await (running as ElectronApplication).evaluate(({ BrowserWindow }, id) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().startsWith(`chrome-extension://${id}/`));
    window?.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  }, extensionId);
  await closed;
});

test('blocks the worker\'s request to a host outside the allowlist, lists it, and lets it through after the host is allowed', async () => {
  const page = await launch();
  const { extensionId } = await enableFixture(page);
  await openTab(page, `${origin}/page`);
  await expect.poll(marked, { message: 'the extension runs' }).toBe('content-script');
  const popup = await openPopup(page, extensionId);
  const fetchFromWorker = () =>
    popup.evaluate(
      (url) => (globalThis as unknown as { chrome: { runtime: { sendMessage(message: unknown): Promise<{ status?: number; error?: string }> } } }).chrome.runtime.sendMessage({ type: 'agide-test-fetch', url }),
      `http://${OUTSIDE}:${port}/data`,
    );

  expect(await fetchFromWorker(), 'the request is cancelled').toMatchObject({ error: expect.any(String) });
  await expect.poll(async () => (await state(page, extensionId))?.blocked.map((entry) => [entry.service, entry.host]), { message: 'the blocked host is listed' }).toEqual([['web', OUTSIDE]]);

  const allowHosts = [...((await state(page, extensionId))?.allowHosts ?? []), OUTSIDE];
  await value(page, 'browser_extension_set_hosts', { extensionId, allowHosts });
  expect(await fetchFromWorker(), 'the request passes after "Allow"').toEqual({ status: 200 });
});

test('loads the extension again after a restart before the first page, and unloads it when the service is switched off', async () => {
  let page = await launch();
  const { extensionId } = await enableFixture(page);
  await running?.close();
  running = undefined;

  page = await launch();
  await openTab(page, `${origin}/page`);
  await expect.poll(marked, { message: 'the first page after the restart has the content script' }).toBe('content-script');
  expect(await loaded('web'), 'loaded at the first prepare').toEqual([extensionId]);

  await value(page, 'browser_extension_set_services', { extensionId, services: [] });
  expect(await loaded('web'), 'unloaded').toEqual([]);
  await value(page, 'browser_extension_reload_tabs', { service: 'web' });
  await expect.poll(() => tabScript<string>('document.title'), { message: 'the tab loaded again' }).toBe('Extension fixture');
  expect(await marked(), 'no content script after the reload').toBeNull();
  await expect(page.getByRole('button', { name: 'Agide test action' }), 'the toolbar has no action').toHaveCount(0);
});

/** Writes a newer version of the fixture into the Ardia profile `Default`, named `Home` in `Local State`, as Ardia keeps it. */
function plantInArdia(extensionId: string, version: string): void {
  const ardia = join(profilePaths(root, 'default').data, 'ardia-data');
  const folder = join(ardia, 'Default', 'Extensions', extensionId, `${version}_0`);
  mkdirSync(folder, { recursive: true });
  cpSync(join(scratch, 'agide-test-extension'), folder, { recursive: true });
  const manifestPath = join(folder, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ ...(JSON.parse(readFileSync(manifestPath, 'utf8')) as object), version }));
  writeFileSync(join(ardia, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Home' } } } }));
}

test('finds a newer version in an Ardia profile, offers it in the inbox, and imports it from there', async () => {
  const page = await launch();
  const approved = await enableFixture(page);
  plantInArdia(approved.extensionId, '1.0.1');

  const { candidates } = await value<{ candidates: ImportCandidate[] }>(page, 'browser_extensions_scan', {});
  expect(
    candidates.filter((candidate) => candidate.extensionId === approved.extensionId).map((candidate) => [candidate.browser, candidate.profileFolder, candidate.profileName, candidate.version]),
    'the Ardia folder',
  ).toEqual([['ardia', 'Default', 'Home', '1.0.1']]);
  expect((await state(page, approved.extensionId))?.update, 'the offer').toEqual({ extensionId: approved.extensionId, version: '1.0.1', source: { kind: 'ardia_profile', profile: 'Default', profileName: 'Home' } });
  const offers = async () => (await value<{ items: InboxItem[] }>(page, 'inbox_list', { text: 'is in your' })).items.filter((item) => item.origin === 'browser:extension').map((item) => item.message);
  expect(await offers(), 'the inbox item').toEqual([`${approved.name} 1.0.1 is in your Ardia profile Home. Import it?`]);

  const imported = await value<{ version: ExtensionVersion }>(page, 'browser_extension_import', { extensionId: approved.extensionId, browser: 'ardia', profileFolder: 'Default', version: '1.0.1' });
  expect([imported.version.state, imported.version.source], 'a pending row from the Ardia profile').toEqual(['pending', expect.objectContaining({ kind: 'ardia_profile', profile: 'Default' })]);
  expect(await offers(), 'the item is resolved once the version is imported').toEqual([]);
});

test('does not load a copy that changed on disk and posts the alert', async () => {
  let page = await launch();
  const approved = await enableFixture(page);
  await running?.close();
  running = undefined;

  const folder = join(profilePaths(root, 'default').data, approved.dir);
  makeWritable(folder);
  writeFileSync(join(folder, 'content.js'), "document.documentElement.setAttribute('data-agide-test-extension', 'changed');\n");

  page = await launch();
  await openTab(page, `${origin}/page`);
  await expect.poll(() => tabScript<string>('document.title'), { message: 'the page loaded' }).toBe('Extension fixture');
  expect(await marked(), 'the changed copy did not run').toBeNull();
  expect(await loaded('web'), 'nothing loaded').toEqual([]);
  expect((await state(page, approved.extensionId))?.changedOnDisk, 'the state says so').toBe(true);
  const items = await value<{ items: InboxItem[] }>(page, 'inbox_list', { kinds: ['alert'] });
  expect(
    items.items.filter((item) => item.origin === 'browser:extension').map((item) => item.message),
    'the alert',
  ).toEqual([`${approved.name} was changed on disk and was not loaded`]);
});
