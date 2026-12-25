import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { CREDENTIAL_MESSAGES } from '../src/core/browser/extensions/credentialGate';
import type { ExtensionVersion } from '../src/core/browser/extensions/types';
import type { CommandResult } from '../src/core/commands/types';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { extensionFrames, openExtensionPopup } from './extensionPopup';
import { buildFixtureExtension } from './fixtures/extensions/fixtureExtension';
import { recordedLaunches, sessionMcpConfig } from './sessionMcp';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/*
 * The credential gate of the agent browser tools (0049 section 4.8), end to end with hidden windows. Run after
 * `pnpm build` with `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/credentialGate.spec.ts`. The agent's calls go
 * through the session's own MCP servers, as the launched CLI would make them.
 *
 * The first case fills the password with a script of the page and needs nothing beyond the browser module. The second
 * imports the fixture extension through the test seam of the extensions module (`__agideExtensions` in the main
 * process), so it passes only once the extension host is in.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE_CLAUDE = join(import.meta.dirname, '..', 'src', 'core', 'session', 'fixtures', 'fake-claude.mjs');

/** The value the page script fills, derived in the page and here from the same phrase, so no secret-shaped literal is stored. */
const PAGE_PHRASE = 'agide credential gate fill value';
/** The phrase the fixture extension's popup derives its fill value from (`popup.js`). */
const EXTENSION_PHRASE = 'agide test extension fill value';
const derived = (phrase: string): string => createHash('sha256').update(phrase).digest('hex').slice(0, 24);

const LOGIN = `<!doctype html><html><head><title>Login fixture</title></head>
<body>
<h1>Sign in</h1>
<form id="login" action="/done" method="post">
<input id="user" name="username" aria-label="User">
<input id="pw" type="password" name="password" aria-label="Password">
<button id="submit" type="submit">Sign in</button>
</form>
<script>
console.log('login page ready');
if (location.search.includes('fill=1')) {
  crypto.subtle.digest('SHA-256', new TextEncoder().encode(${JSON.stringify(PAGE_PHRASE)})).then((digest) => {
    document.getElementById('pw').value = Array.from(new Uint8Array(digest).slice(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
    document.title = 'Login filled';
  });
}
</script>
</body></html>`;
const DONE = '<!doctype html><html><head><title>Signed in</title></head><body><h1>Signed in</h1></body></html>';

let userData: string;
let workdir: string;
let extensionDir: string;
let running: ElectronApplication | undefined;
let server: Server;
let origin: string;
const clients: Client[] = [];

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-gate-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-gate-cwd-'));
  extensionDir = mkdtempSync(join(tmpdir(), 'agide-gate-ext-'));
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url?.startsWith('/done') ? DONE : LOGIN);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  try {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await running?.close();
    running = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    removeTrees(userData, workdir, extensionDir);
  }
});

async function launch(): Promise<Page> {
  running = await electron.launch({
    args: [MAIN],
    env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_CLAUDE_BIN: FAKE_CLAUDE, AGIDE_SESSION_CWD: workdir, FAKE_CLAUDE_RECORD: join(userData, 'launches.jsonl') },
  });
  const page = await running.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'tree is rendered').toBeVisible();
  return page;
}

async function invoke<T>(page: Page, id: string, input?: unknown): Promise<CommandResult<T>> {
  return page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args) as Promise<CommandResult<never>>, [id, input] as const) as Promise<CommandResult<T>>;
}

async function value<T>(page: Page, id: string, input?: unknown): Promise<T> {
  const result = await invoke<T>(page, id, input);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
}

async function createFolder(page: Page, title: string): Promise<string> {
  return (await value<TreeNode>(page, 'ui_create_folder', { title })).id;
}

async function createTab(page: Page, folderId: string, url: string): Promise<string> {
  return (await value<{ leafId: string }>(page, 'browser_new_tab', { folderId, url })).leafId;
}

async function tabState(page: Page, leafId: string): Promise<{ title: string; loading: boolean; contentsId?: number; extensions: { id: string }[]; approvals: { id: string }[] }> {
  return value(page, 'browser_tab_state', { leafId });
}

/** The title of a tab whose page has loaded; empty while it loads, since the title arrives before the rest of the page. */
async function loadedTitle(page: Page, leafId: string): Promise<string> {
  const { title, loading } = await tabState(page, leafId);
  return loading ? '' : title;
}

async function connect(url: string, headers: Record<string, string> | undefined): Promise<Client> {
  const client = new Client({ name: 'e2e-gate', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers ?? {} } }));
  clients.push(client);
  return client;
}

/** Starts an agent session in the folder and connects to its two servers, as the CLI would. */
async function startSession(page: Page, folderId: string): Promise<{ readonly browser: Client; readonly app: Client }> {
  await value(page, 'session_create', { folderId, title: 'Agent', cwd: workdir });
  await expect.poll(() => recordedLaunches(join(userData, 'launches.jsonl')).length, { message: 'the session started one claude process' }).toBeGreaterThan(0);
  const launched = recordedLaunches(join(userData, 'launches.jsonl')).at(-1);
  if (!launched) throw new Error('no launch');
  const servers = sessionMcpConfig(launched).config.mcpServers;
  const browserEntry = servers['agide-browser'];
  if (!browserEntry) throw new Error('the launch has no agide-browser server');
  return { browser: await connect(browserEntry.url, browserEntry.headers), app: await connect(servers.app.url, servers.app.headers) };
}

interface ToolAnswer {
  readonly isError: boolean;
  readonly text: string;
}

/** Calls a tool and keeps every text the agent receives, so the test can check that no filled value is among them. */
function agentCalls(seen: string[]) {
  return async (client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> => {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string; data?: string }[] };
    const text = result.content.map((part) => part.text ?? '').join('\n');
    seen.push(JSON.stringify(result));
    return { isError: result.isError === true, text };
  };
}

/** The answer of a call that the gate refused: the app's MCP server prefixes the error code. */
const refusal = (message: string): ToolAnswer => ({ isError: true, text: `failed: ${message}` });

/** Starts an acting call, answers the question it raises in the tab with `answer`, and returns the call's answer. */
async function answered(page: Page, leafId: string, call: Promise<ToolAnswer>, answer: 'once' | 'deny'): Promise<ToolAnswer> {
  await expect.poll(async () => (await tabState(page, leafId)).approvals.length, { message: 'the call asks the user' }).toBeGreaterThan(0);
  const [question] = (await tabState(page, leafId)).approvals;
  await value(page, 'browser_answer_approval', { id: question?.id, answer });
  return call;
}

test('refuses text, scripts, the console and screenshots of a tab whose password the page filled, asks before a click and lets the calls pass after the submit', async () => {
  const page = await launch();
  const folderId = await createFolder(page, 'Work');
  const leafId = await createTab(page, folderId, `${origin}/login?fill=1`);
  await expect.poll(() => loadedTitle(page, leafId), { message: 'the page filled its password' }).toBe('Login filled');
  const { browser, app } = await startSession(page, folderId);
  const seen: string[] = [];
  const call = agentCalls(seen);

  for (const [name, args] of [
    ['get_page_text', { tabId: 1 }],
    ['javascript_tool', { action: 'javascript_exec', tabId: 1, text: "document.getElementById('pw').value" }],
    ['computer', { action: 'screenshot', tabId: 1 }],
    ['read_console_messages', { tabId: 1 }],
  ] as const) {
    const answer = await call(browser, name, args);
    expect(answer, `${name} on a tab with a filled password`).toEqual(refusal(CREDENTIAL_MESSAGES.credential));
  }
  for (const kind of ['text', 'screenshot'] as const) {
    expect(await call(app, 'surfaces_observe', { nodeId: leafId, kind }), `surfaces_observe ${kind}`).toEqual(refusal(CREDENTIAL_MESSAGES.credential));
  }
  const tree = await call(browser, 'read_page', { tabId: 1, filter: 'interactive' });
  expect(tree.isError, 'read_page passes').toBe(false);
  expect(tree.text, 'the tree lists the field').toContain('textbox "Password"');
  const submitRef = /button "Sign in"[^\n]*\[(ref_\d+)\]/.exec(tree.text)?.[1];
  expect(submitRef, 'the tree gives the button a ref').toBeDefined();

  const denied = await answered(page, leafId, call(browser, 'computer', { action: 'left_click', tabId: 1, ref: submitRef }), 'deny');
  expect(denied.isError, 'a click the user denies does not run').toBe(true);
  expect((await tabState(page, leafId)).title, 'the form was not sent').toBe('Login filled');
  const clicked = await answered(page, leafId, call(browser, 'computer', { action: 'left_click', tabId: 1, ref: submitRef }), 'once');
  expect(clicked.isError, 'the click the user allowed runs, though the page is on loopback').toBe(false);
  await expect.poll(() => loadedTitle(page, leafId), { message: 'the form was sent' }).toBe('Signed in');

  const after = await call(browser, 'get_page_text', { tabId: 1 });
  expect(after, 'the state ended with the submit').toMatchObject({ isError: false });
  expect(after.text, 'the next page is read').toContain('Signed in');

  const log = await value<{ entries: { kind: string; outcome: string }[] }>(page, 'browser_access_log', { nodeId: leafId, limit: 50 });
  expect(log.entries.filter((entry) => entry.outcome === 'refused_credential').length, 'each refusal is in the access log').toBeGreaterThanOrEqual(6);
  const filled = derived(PAGE_PHRASE);
  expect(seen.join('\n'), 'the filled value is in no answer the agent received').not.toContain(filled);
  expect(JSON.stringify(log), 'nor in the access log').not.toContain(filled);
});

/** Imports the fixture extension through the test seam of the extensions module, approves it and switches it on for `web`. */
async function enableFixtureExtension(page: Page): Promise<string> {
  const built = buildFixtureExtension(join(extensionDir, 'agide-test-extension'));
  const imported = await (running as ElectronApplication).evaluate(async (_electron, dir) => {
    const seam = (globalThis as { __agideExtensions?: { importDirectory(path: string): Promise<unknown> } }).__agideExtensions;
    if (seam === undefined) throw new Error('the extensions module has no test seam __agideExtensions in this build');
    return seam.importDirectory(dir);
  }, built.dir);
  const version = imported as ExtensionVersion;
  expect(version.extensionId, 'the seam imported the fixture under the id of its key').toBe(built.id);
  await value(page, 'browser_extension_approve', { extensionId: version.extensionId, version: version.version, treeHash: version.treeHash, acceptedPermissions: [] });
  await value(page, 'browser_extension_set_services', { extensionId: version.extensionId, services: ['web'] });
  return version.extensionId;
}

/** Opens the fixture's popup for the tab from the app window, as its toolbar button does, and clicks one of its buttons. */
async function popupClick(page: Page, extensionId: string, contentsId: number, button: '#fill' | '#show-frame' | '#hide-frame', status: string): Promise<void> {
  const popup = await openExtensionPopup(running as ElectronApplication, page, extensionId, contentsId);
  // A hidden run never shows the popup, so the library never sizes it: the click is dispatched without a hit test.
  await popup.locator(button).dispatchEvent('click');
  await expect(popup.locator('#status'), `the popup reports: ${status}`).toHaveText(status);
  await popup.close();
}

test("refuses the agent's reads while the extension's fill is in the field and every read and click while its frame is shown", async () => {
  const page = await launch();
  const extensionId = await enableFixtureExtension(page);
  const folderId = await createFolder(page, 'Work');
  const leafId = await createTab(page, folderId, `${origin}/login`);
  await expect.poll(() => loadedTitle(page, leafId), { message: 'the login page loaded' }).toBe('Login fixture');
  const state = await tabState(page, leafId);
  expect(state.extensions.map((entry) => entry.id), 'the tab state lists the extension for the web service').toContain(extensionId);
  const contentsId = state.contentsId;
  if (contentsId === undefined) throw new Error('the tab state has no contents id');
  const { browser } = await startSession(page, folderId);
  const seen: string[] = [];
  const call = agentCalls(seen);

  expect(await call(browser, 'get_page_text', { tabId: 1 }), 'an empty login form is readable').toMatchObject({ isError: false });
  await popupClick(page, extensionId, contentsId, '#fill', 'Filled');
  expect(await call(browser, 'get_page_text', { tabId: 1 }), 'the extension filled the password').toEqual(refusal(CREDENTIAL_MESSAGES.credential));

  await popupClick(page, extensionId, contentsId, '#show-frame', 'Frame shown');
  await expect.poll(async () => (await extensionFrames(running as ElectronApplication, contentsId, extensionId)).length, { message: "the extension's frame loads in the page" }).toBe(1);
  const tree = await call(browser, 'read_page', { tabId: 1, filter: 'interactive' });
  expect(tree.isError, 'read_page passes while the frame is shown').toBe(false);
  const submitRef = /button "Sign in"[^\n]*\[(ref_\d+)\]/.exec(tree.text)?.[1];
  expect(await call(browser, 'computer', { action: 'left_click', tabId: 1, ref: submitRef }), 'a click while the frame is shown').toEqual(refusal(CREDENTIAL_MESSAGES.frame));
  expect(await call(browser, 'computer', { action: 'screenshot', tabId: 1 }), 'a screenshot while the frame is shown').toEqual(refusal(CREDENTIAL_MESSAGES.frame));
  expect((await tabState(page, leafId)).approvals.length, 'a refused click asks the user nothing').toBe(0);

  await popupClick(page, extensionId, contentsId, '#hide-frame', 'Frame hidden');
  await (running as ElectronApplication).evaluate(({ webContents }, id) => webContents.fromId(id)?.executeJavaScript("document.getElementById('login').requestSubmit()"), contentsId);
  await expect.poll(() => loadedTitle(page, leafId), { message: 'the user sent the form' }).toBe('Signed in');
  expect(await call(browser, 'get_page_text', { tabId: 1 }), 'the calls pass after the submit').toMatchObject({ isError: false });
  expect(seen.join('\n'), 'the filled value is in no answer the agent received').not.toContain(derived(EXTENSION_PHRASE));
});
