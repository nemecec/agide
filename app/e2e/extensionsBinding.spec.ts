import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { addedPermissions, permissionKey, summarize } from '../src/core/browser/extensions/manifestRules';
import type { ExtensionVersion } from '../src/core/browser/extensions/types';
import type { CommandResult } from '../src/core/commands/types';
import type { TreeNode } from '../src/core/tree/types';
import { BINDING_REFUSAL } from '../src/main/browser/extensions/senderBinding';
import type { RendererApi } from '../src/shared/ipc';
import { buildFixtureExtension } from './fixtures/extensions/fixtureExtension';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/*
 * The sender binding of the extension library against the real library (record 0049 sections 4.2 and 4.9, probe P81), and the
 * frame rule through the real guards (section 4.6, probe P80), with hidden windows. Run after `pnpm build` with
 * `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/extensionsBinding.spec.ts`.
 *
 * A web page of a session with an enabled extension has the library's preload but no way to call `ipcRenderer` itself. To act
 * as a compromised renderer would, the harness (never the app) registers a test-only preload on the session that hands
 * `ipcRenderer.invoke` to pages on http addresses. The page then names the extension in the library's channels and asks the
 * library to resolve a partition: each call is refused and no partition folder appears. The extension's own popup keeps working,
 * and its call of a native messaging host is refused by the native rule, after the sender check passed.
 *
 * The frame cases load the fixture's frame by its dynamic address and refuse a page's frame by the plain id. Chromium itself
 * refuses a page's frame of a resource whose entry has `use_dynamic_url`, so those cases pass also when the host's frame rule
 * lets every frame through: the fixture has no static web-accessible resource that would test the host's refusal alone.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const PROBE_ID = 'agide-test-probe';

const PROBE_PRELOAD = `
const { contextBridge, ipcRenderer } = require('electron');
if (location.protocol === 'http:') contextBridge.exposeInMainWorld('agideProbe', { invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args) });
`;

const PAGE = `<!doctype html><html><head><title>Binding fixture</title></head><body><h1>Binding fixture</h1></body></html>`;

let userData: string;
let scratch: string;
let running: ElectronApplication | undefined;
let server: Server;
let origin: string;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-binding-'));
  scratch = mkdtempSync(join(tmpdir(), 'agide-binding-files-'));
  server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  try {
    await running?.close();
    running = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    removeTrees(userData, scratch);
  }
});

async function launch(): Promise<Page> {
  running = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData } });
  const page = await running.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'tree is rendered').toBeVisible();
  return page;
}

async function value<T>(page: Page, id: string, input?: unknown): Promise<T> {
  const result = (await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const)) as CommandResult<T>;
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
}

/** Imports the fixture through the test seam, approves it with every permission it asks for and switches it on for `web`. */
async function enableFixture(page: Page): Promise<string> {
  const built = buildFixtureExtension(join(scratch, 'agide-test-extension'));
  const version = (await (running as ElectronApplication).evaluate(async (_electron, dir) => {
    const seam = (globalThis as { __agideExtensions?: { importDirectory(path: string): Promise<unknown> } }).__agideExtensions;
    if (seam === undefined) throw new Error('the extensions module has no test seam __agideExtensions in this build');
    return seam.importDirectory(dir);
  }, built.dir)) as ExtensionVersion;
  expect(version.extensionId, 'the seam imported the fixture under the id of its key').toBe(built.id);
  const acceptedPermissions = addedPermissions(summarize(undefined), version.permissions).map(permissionKey);
  await value(page, 'browser_extension_approve', { extensionId: version.extensionId, version: version.version, treeHash: version.treeHash, acceptedPermissions });
  await value(page, 'browser_extension_set_services', { extensionId: version.extensionId, services: ['web'] });
  return version.extensionId;
}

/** Registers the test-only preload on the `web` session before its first page. */
async function registerProbe(): Promise<void> {
  const file = join(scratch, 'probe-preload.js');
  writeFileSync(file, PROBE_PRELOAD);
  await (running as ElectronApplication).evaluate(({ session }, [id, filePath]) => void session.fromPartition('persist:web').registerPreloadScript({ id, type: 'frame', filePath }), [PROBE_ID, file] as const);
}

async function openTab(page: Page, url: string): Promise<void> {
  const folder = await value<TreeNode>(page, 'ui_create_folder', { title: 'Binding' });
  await value(page, 'browser_new_tab', { folderId: folder.id, url });
  await expect.poll(() => pageScript<string>('document.title'), { message: 'the fixture page loaded' }).toBe('Binding fixture');
}

/** Runs a script in the main world of the fixture page and returns its value, or the message it threw. */
async function pageScript<T>(code: string): Promise<T | { error: string }> {
  return (running as ElectronApplication).evaluate(
    async ({ webContents }, [script, prefix]) => {
      const tab = webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(prefix));
      if (tab === undefined) return { error: 'no fixture tab' };
      return tab.executeJavaScript(`Promise.resolve().then(() => ${script}).catch((error) => ({ error: String(error && error.message || error) }))`);
    },
    [code, origin] as const,
  ) as Promise<T | { error: string }>;
}

/** The extension's page once its window is open and shows the extension's address. */
async function extensionPage(extensionId: string): Promise<Page> {
  const app = running as ElectronApplication;
  const prefix = `chrome-extension://${extensionId}/`;
  let found: Page | undefined;
  await expect.poll(() => (found = app.windows().find((candidate) => candidate.url().startsWith(prefix))) !== undefined, { message: 'the extension page opened' }).toBe(true);
  return found as Page;
}

async function refusals(): Promise<number> {
  return (running as ElectronApplication).evaluate(() => (globalThis as { __agideExtensions?: { refusals(): number } }).__agideExtensions?.refusals() ?? -1);
}

/** The addresses of the fixture tab's frames, the main frame first. */
async function frameUrls(): Promise<string[]> {
  return (running as ElectronApplication).evaluate(({ webContents }, prefix) => {
    const tab = webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(prefix));
    return tab === undefined ? [] : tab.mainFrame.framesInSubtree.map((frame) => frame.url);
  }, origin);
}

test('refuses a page that names the extension in the library\'s channels or asks for a partition, and keeps the extension\'s own page working', async () => {
  const page = await launch();
  const extensionId = await enableFixture(page);
  await registerProbe();
  await openTab(page, `${origin}/page`);
  expect(await pageScript<string>('typeof window.agideProbe'), 'the probe reached the page').toBe('object');
  const before = await refusals();

  const claims: [string, string][] = [
    ['crx-msg', `agideProbe.invoke('crx-msg', ${JSON.stringify(extensionId)}, 'tabs.query', {})`],
    ['crx-msg without an id', `agideProbe.invoke('crx-msg', undefined, 'tabs.query', {})`],
    ['crx-msg-remote for the session', `agideProbe.invoke('crx-msg-remote', 'persist:web', 'browserAction.getState')`],
    ['crx-msg-remote for a new partition', `agideProbe.invoke('crx-msg-remote', 'persist:agide-probe-new', 'browserAction.getState')`],
  ];
  for (const [what, call] of claims) {
    const answer = await pageScript<unknown>(call);
    expect(answer, `${what} is refused`).toMatchObject({ error: expect.stringContaining(BINDING_REFUSAL) });
  }
  expect(await refusals(), 'each refusal counted').toBe(before + claims.length);
  expect(existsSync(join(userData, 'Partitions', 'agide-probe-new')), 'no partition folder was created for the page').toBe(false);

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
  const popup = await extensionPage(extensionId);
  const tabs = await popup.evaluate(async () => (await (globalThis as unknown as { chrome: { tabs: { query(q: object): Promise<{ id?: number }[]> } } }).chrome.tabs.query({})).length);
  expect(tabs, 'the extension\'s own page lists the tabs').toBeGreaterThan(0);
  expect(await refusals(), 'the extension\'s calls pass').toBe(before + claims.length);

  // The library's preload catches a refused call, logs it and resolves with undefined: the extension sees no answer and no error.
  const native = await popup.evaluate(() =>
    (globalThis as unknown as { chrome: { runtime: { sendNativeMessage(host: string, message: object): Promise<unknown> } } }).chrome.runtime
      .sendNativeMessage('com.agide.test', {})
      .then((value) => ({ value: value === undefined ? 'undefined' : value }))
      .catch((error: unknown) => ({ error: String((error as Error)?.message ?? error) })),
  );
  expect(native, 'the extension\'s own call of a native host gets no answer').toEqual({ value: 'undefined' });
  expect(await refusals(), 'the native rule refused it').toBe(before + claims.length + 1);
});

test('loads the extension\'s frame by its dynamic address and refuses a page\'s frame by id, also after the extension is switched off', async () => {
  const page = await launch();
  const extensionId = await enableFixture(page);
  await openTab(page, `${origin}/page`);
  await expect.poll(() => pageScript<string | null>("document.documentElement.getAttribute('data-agide-test-extension')"), { message: 'the content script ran' }).toBe('content-script');

  const byId = `chrome-extension://${extensionId}/frame.html`;
  await pageScript(`(() => { const frame = document.createElement('iframe'); frame.src = ${JSON.stringify(byId)}; document.body.append(frame); return true; })()`);
  await page.waitForTimeout(500);
  expect((await frameUrls()).some((url) => url.startsWith('chrome-extension://')), 'a page\'s frame by id does not load').toBe(false);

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
  const popup = await extensionPage(extensionId);
  // A hidden run never shows the popup, so the library never sizes it: the click is dispatched without a hit test.
  await popup.locator('#show-frame').dispatchEvent('click');
  await expect.poll(async () => (await frameUrls()).filter((url) => url.startsWith(`chrome-extension://${extensionId}/`)).length, { message: 'the content script\'s frame loads' }).toBe(1);

  await value(page, 'browser_extension_set_services', { extensionId, services: [] });
  await value(page, 'browser_extension_reload_tabs', { service: 'web' });
  await expect.poll(() => pageScript<string>('document.title'), { message: 'the page loaded again' }).toBe('Binding fixture');
  await pageScript(`(() => { const frame = document.createElement('iframe'); frame.src = ${JSON.stringify(byId)}; document.body.append(frame); return true; })()`);
  await page.waitForTimeout(500);
  expect((await frameUrls()).some((url) => url.startsWith('chrome-extension://')), 'no frame of a switched-off extension').toBe(false);
  expect(await pageScript<string | null>("document.documentElement.getAttribute('data-agide-test-extension')"), 'no content script after the reload').toBeNull();
});

test('does not reach a page of another session through chrome.scripting with its contents id', async () => {
  const page = await launch();
  const extensionId = await enableFixture(page);
  await openTab(page, `${origin}/page`);
  const app = running as ElectronApplication;
  const otherId = await app.evaluate(async ({ BrowserWindow }, address) => {
    const other = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:jira' } });
    await other.loadURL(`${address}/other`);
    return other.webContents.id;
  }, origin);
  const contentsId = await app.evaluate(({ webContents }, prefix) => webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(`${prefix}/page`))?.id ?? -1, origin);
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
  const popup = await extensionPage(extensionId);
  const titleIn = (tabId: number) =>
    popup.evaluate(
      (target) =>
        (globalThis as unknown as { chrome: { scripting: { executeScript(details: object): Promise<{ result?: unknown }[]> } } }).chrome.scripting
          .executeScript({ target: { tabId: target }, func: () => (globalThis as unknown as { document: { title: string } }).document.title })
          .then((results) => ({ results: results.map((entry) => entry.result) }))
          .catch((error: unknown) => ({ error: String((error as Error)?.message ?? error) })),
      tabId,
    );
  expect(await titleIn(contentsId), 'the same call reaches the extension\'s own web tab').toEqual({ results: ['Binding fixture'] });
  const other = await app.evaluate(({ webContents }, id) => {
    const contents = webContents.fromId(id);
    return contents === undefined || contents.isDestroyed() ? 'gone' : contents.getURL();
  }, otherId);
  expect(other, 'the page of the jira session is open').toBe(`${origin}/other`);
  // Electron answers with Chromium's text for a tab its lookup does not find in the caller's browser context.
  expect(await titleIn(otherId), 'a page of the jira session stays out of reach of an extension of web').toEqual({ error: `No tab with id: ${otherId}` });
});
