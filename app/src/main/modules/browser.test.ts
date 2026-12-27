import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCdp, PATTERN_WORKER, sampleDescribeNode, samplePageTree } from '../../core/browser/fakeCdp';
import { TabCatalog } from '../../core/browser/TabCatalog';
import { PageSession } from '../../core/browser/PageSession';
import { DownloadBlocked, type TabEvent, type TabInfo } from '../../core/browser/runtime';
import type { BrowserTabState } from '../../core/browser/types';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { LaunchContributors } from '../../core/session/index';
import { InMemoryTreeService } from '../../core/tree/index';
import { openStore } from '../../core/store/index';
import type { BrowserViews, ViewStill } from '../browser/views';
import { initModules, type InitializedModules } from '../modules';
import type { CaptureScope } from '../windowCapture';
import * as browserModule from './browser';
import { removeTrees } from '../../core/fixtures/tempTrees';

const overlay = vi.hoisted(() => ({ provider: undefined as undefined | ((scope: CaptureScope) => Promise<{ apply: string }>) }));
vi.mock('../windowCapture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../windowCapture')>()),
  setCaptureOverlay: (provider: typeof overlay.provider) => void (overlay.provider = provider),
}));

const ISOLATED_WORLD = 77;

class FakeViews implements BrowserViews {
  readonly pages = new Map<string, { cdp: FakeCdp; page: PageSession }>();
  readonly infos = new Map<string, TabInfo>();
  readonly placed = new Map<string, { visible: boolean; bounds: object }>();
  readonly listeners = new Set<(event: TabEvent) => void>();
  readonly destroyed: string[] = [];
  readonly loads: string[] = [];
  /** Tabs whose sensitive field holds a value, as the isolated world reads it. */
  readonly sensitive = new Set<string>();
  /** Extension frames per tab. */
  readonly frames = new Map<string, number>();
  suspended = false;
  ended = false;
  closing(): boolean {
    return this.ended;
  }
  extensionFrames(leafId: string): number {
    return this.frames.get(leafId) ?? 0;
  }
  states: (leafId: string) => BrowserTabState | undefined = () => undefined;
  setStateSource(source: (leafId: string) => BrowserTabState | undefined): void {
    this.states = source;
  }
  ensure(leafId: string, state: BrowserTabState): void {
    if (!this.infos.has(leafId)) this.infos.set(leafId, { url: state.url, title: state.title, loading: false, canGoBack: false, canGoForward: false, crashed: false });
  }
  info(leafId: string) {
    return this.infos.get(leafId);
  }
  async page(leafId: string): Promise<PageSession> {
    let entry = this.pages.get(leafId);
    if (!entry) {
      const cdp = new FakeCdp()
        .on('Page.getFrameTree', { frameTree: { frame: { id: `frame-${leafId}` } } })
        .on('Page.createIsolatedWorld', { executionContextId: ISOLATED_WORLD })
        .on('Runtime.evaluate', (params: Record<string, unknown>) => {
          const expression = String(params['expression']);
          if (params['contextId'] === ISOLATED_WORLD) return { result: { value: expression.includes('[...found]') ? '[]' : this.sensitive.has(leafId) } };
          if (expression === 'location.href') return { result: { value: this.infos.get(leafId)?.url ?? 'about:blank' } };
          return { result: { value: 'Page body text' } };
        })
        .on('Accessibility.getFullAXTree', samplePageTree())
        .on('DOM.describeNode', sampleDescribeNode)
        .on('Page.getLayoutMetrics', { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } })
        .on('Page.captureScreenshot', { data: 'cG5n' });
      entry = { cdp, page: new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER }) };
      this.pages.set(leafId, entry);
      await entry.page.attach();
    }
    return entry.page;
  }
  detach(): void {}
  async load(leafId: string, url: string, beforeLoad?: () => void): Promise<void> {
    beforeLoad?.();
    this.loads.push(url);
    this.infos.set(leafId, { ...(this.infos.get(leafId) as TabInfo), url, title: `Title ${url}` });
  }
  readonly histories: string[] = [];
  history(leafId: string, action: string): void {
    this.histories.push(`${leafId}:${action}`);
  }
  destroy(leafId: string): void {
    this.destroyed.push(leafId);
  }
  place(leafId: string, bounds: object, visible: boolean): void {
    this.placed.set(leafId, { bounds, visible });
  }
  onEvent(listener: (event: TabEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  fire(event: TabEvent): void {
    for (const listener of this.listeners) listener(event);
  }
  readonly live: boolean[] = [];
  setLive(_leafId: string, live: boolean): void {
    this.live.push(live);
  }
  readonly driven = new Set<string>();
  setDriven(leafId: string, driven: boolean): void {
    if (driven) this.driven.add(leafId);
    else this.driven.delete(leafId);
  }
  async suspend(): Promise<ViewStill[]> {
    this.suspended = true;
    return [];
  }
  resume(): void {
    this.suspended = false;
  }
  visibleViews: BrowserViews['visibleViews'] = async () => [];
  readonly cleared: string[] = [];
  readonly devtools: string[] = [];
  async clearSiteData(service: string): Promise<void> {
    this.cleared.push(service);
  }
  openDevTools(leafId: string): void {
    this.devtools.push(leafId);
  }
  zoom(): void {}
  readonly focused: string[] = [];
  focus(leafId: string): void {
    this.focused.push(leafId);
  }
  acting: (leafId: string) => boolean = () => false;
  setActingProbe(probe: (leafId: string) => boolean): void { this.acting = probe; }
  policy: (leafId: string, url: string) => boolean = () => true;
  setRequestPolicy(policy: (leafId: string, url: string) => boolean): void {
    this.policy = policy;
  }
  async openExternal(): Promise<void> {}
}

let dir: string;
let views: FakeViews;
let modules: InitializedModules | undefined;
let registry: CommandRegistry;
let events: AppEvent[];
let bus: ReturnType<typeof createAppEventBus>;
const clients: Client[] = [];
const grants = new Map<string, ReturnType<InitializedModules['services']['mcp']['grant']>>();

async function start(dbPath = ':memory:'): Promise<void> {
  views = new FakeViews();
  registry = new CommandRegistry();
  bus = createAppEventBus();
  events = [];
  bus.onAny((event) => events.push(event));
  modules = await initModules({ events: bus, commands: registry, db: openStore(dbPath), dataDir: dir, browserViews: views });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'browser-module-'));
  delete process.env['CLAUDE_CONFIG_DIR'];
  grants.clear();
});
afterEach(async () => {
  vi.useRealTimers();
  try {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await modules?.dispose();
    modules = undefined;
  } finally {
    removeTrees(dir);
  }
});

const ui = { kind: 'ui' } as const;
const services = () => (modules as InitializedModules).services;

/** Makes the app know a session without a process, with its leaf in the folder. */
function registerSession(sessionId: string, folderId: string): void {
  if (!services().sessions.get(sessionId)) {
    const get = services().sessions.get.bind(services().sessions);
    vi.spyOn(services().sessions, 'get').mockImplementation((id) => id === sessionId ? { id, folderId } as never : get(id));
    services().tree.createLeaf({ titleSource: 'user', title: sessionId, parentId: folderId, surfaceType: 'claude-session', surfaceId: sessionId });
  }
}

async function connect(sessionId: string, folderId: string, server: 'app' | 'browser'): Promise<Client> {
  registerSession(sessionId, folderId);
  const grant = (grants.get(sessionId) ?? services().mcp.grant(sessionId, folderId));
  grants.set(sessionId, grant);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server === 'app' ? grant.url : `${grant.url}/browser`), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
  clients.push(client);
  return client;
}

const textOf = (result: unknown): string => ((result as { content: { type: string; text?: string }[] }).content.find((part) => part.type === 'text')?.text ?? '');

describe('browser module in the real module graph', () => {
  it('captures and reports only the views the caller may see: not another folder, not a masked pane, not observation off, not a chat service', async () => {
    await start();
    const work = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const other = services().tree.createFolder({ titleSource: 'user', title: 'Other' });
    const open = async (folderId: string, url: string) => (await services().browser.openTab({ folderId, url, createdBy: 'user' })).leafId;
    const own = await open(work.id, 'https://example.com/');
    const foreign = await open(other.id, 'about:blank');
    const maskedOwn = await open(work.id, 'https://example.org/');
    const switchedOff = await open(work.id, 'https://example.net/');
    const chat = await open(work.id, 'https://app.slack.com/client');
    await registry.invoke('ui_set_observation', { nodeId: switchedOff, mode: 'off' }, ui);
    const everyLeaf = [own, foreign, maskedOwn, switchedOff, chat];
    const captured: string[] = [];
    views.visibleViews = async (capture) => {
      const wanted = typeof capture === 'function' ? capture : () => capture;
      captured.push(...everyLeaf.filter(wanted));
      return everyLeaf.map((leafId) => ({ leafId, bounds: { x: 0, y: 0, width: 10, height: 10 } }));
    };

    const withoutPage = (script: string | undefined): string[] => {
      const items = JSON.parse(/const items = (\[.*\]);/.exec(script ?? '')?.[1] ?? '[]') as { leafId: string; label: string }[];
      return items.filter((item) => item.label === 'page not captured').map((item) => item.leafId);
    };
    const result = await overlay.provider?.({ inScope: (nodeId) => services().tree.isWithin(nodeId, work.id), maskedLeafIds: new Set([maskedOwn]) });
    expect(captured, 'the pixels of a view are read only when the caller may see it and it is shared').toEqual([own]);
    expect(withoutPage(result?.apply), 'only a visible shared view without a still is drawn as "page not captured"').toEqual([own]);

    captured.length = 0;
    const user = await overlay.provider?.({ maskedLeafIds: new Set() });
    expect(captured, 'a caller without a folder scope reaches every shared view').toEqual([own, foreign, maskedOwn]);
    expect(withoutPage(user?.apply), 'the user sees every shared view without a still drawn as "page not captured"').toEqual([own, foreign, maskedOwn]);
  });

  it('masks a tab whose sensitive field holds a value or that shows an extension frame in the window capture, and reads no pixels of it', async () => {
    await start();
    const work = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const open = async (url: string) => (await services().browser.openTab({ folderId: work.id, url, createdBy: 'user' })).leafId;
    const plain = await open('https://example.com/');
    const filled = await open('https://example.org/login');
    const framed = await open('https://example.net/');
    const hidden = await open('https://example.edu/');
    views.sensitive.add(filled);
    views.frames.set(framed, 1);
    const shown = [plain, filled, framed];
    const captured: string[] = [];
    views.visibleViews = async (capture) => {
      const wanted = typeof capture === 'function' ? capture : () => capture;
      captured.push(...shown.filter(wanted));
      return shown.map((leafId) => ({ leafId, bounds: { x: 0, y: 0, width: 10, height: 10 } }));
    };
    const labels = (script: string | undefined): Record<string, string> =>
      Object.fromEntries((JSON.parse(/const items = (\[.*\]);/.exec(script ?? '')?.[1] ?? '[]') as { leafId: string; label: string }[]).map((item) => [item.leafId, item.label]));

    const result = await overlay.provider?.({ inScope: (nodeId) => services().tree.isWithin(nodeId, work.id), maskedLeafIds: new Set() });
    expect(captured, 'only the plain tab is read').toEqual([plain]);
    expect(labels(result?.apply), 'the tabs in the credential state are drawn as not shared').toEqual({ [plain]: 'page not captured', [filled]: 'not shared', [framed]: 'not shared' });
    expect(views.pages.has(hidden), 'a tab that no slot shows is not attached for its facts').toBe(false);

    views.sensitive.delete(filled);
    views.frames.delete(framed);
    captured.length = 0;
    await overlay.provider?.({ maskedLeafIds: new Set() });
    expect(captured, 'the mask ends with the state').toEqual(shown);
  });

  it('draws a view that became shown between the listings as not shared, since its facts were not read', async () => {
    await start();
    const work = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const open = async (url: string) => (await services().browser.openTab({ folderId: work.id, url, createdBy: 'user' })).leafId;
    const first = await open('https://example.com/');
    const late = await open('https://example.org/login');
    views.sensitive.add(late);
    let listings = 0;
    const captured: string[] = [];
    views.visibleViews = async (capture) => {
      listings += 1;
      const shown = listings === 1 ? [first] : [first, late];
      const wanted = typeof capture === 'function' ? capture : () => capture;
      captured.push(...shown.filter(wanted));
      return shown.map((leafId) => ({ leafId, bounds: { x: 0, y: 0, width: 10, height: 10 } }));
    };
    const result = await overlay.provider?.({ inScope: (nodeId) => services().tree.isWithin(nodeId, work.id), maskedLeafIds: new Set() });
    const labels = Object.fromEntries((JSON.parse(/const items = (\[.*\]);/.exec(result?.apply ?? '')?.[1] ?? '[]') as { leafId: string; label: string }[]).map((item) => [item.leafId, item.label]));
    expect(captured, 'only the view checked in the first listing is captured').toEqual([first]);
    expect(labels[late], 'the view that appeared later is drawn as not shared').toBe('not shared');
    expect(views.pages.has(late), 'no facts were read for it').toBe(false);
  });

  it('leaves a blank view to the capture: it is not attached for facts and is captured as before', async () => {
    await start();
    const work = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const blank = (await services().browser.openTab({ folderId: work.id, url: 'about:blank', createdBy: 'user' })).leafId;
    const captured: string[] = [];
    views.visibleViews = async (capture) => {
      const wanted = typeof capture === 'function' ? capture : () => capture;
      if (wanted(blank)) captured.push(blank);
      return [{ leafId: blank, bounds: { x: 0, y: 0, width: 10, height: 10 } }];
    };
    await overlay.provider?.({ inScope: (nodeId) => services().tree.isWithin(nodeId, work.id), maskedLeafIds: new Set() });
    expect(views.pages.has(blank), 'no debugger for the facts of a blank view').toBe(false);
    expect(captured, 'the capture still asks for the still of the blank view').toEqual([blank]);
  });

  it('reports the contents id of a tab and the extensions loaded in its service in the tab state', async () => {
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url: 'https://example.com/', createdBy: 'user' });
    views.infos.set(leafId, { ...(views.infos.get(leafId) as TabInfo), contentsId: 42 });
    const state = async () => ((await registry.invoke('browser_tab_state', { leafId }, ui)) as { ok: true; value: Record<string, unknown> }).value;
    expect(await state(), 'the stub of the extensions module lists nothing').toMatchObject({ contentsId: 42, extensions: [] });

    const id = (letter: string) => letter.repeat(32);
    const version = { state: 'approved' } as never;
    const entry = (letter: string, name: string, extra: Record<string, unknown>) => ({ extensionId: id(letter), name, approved: version, pending: null, previous: null, changedOnDisk: false, services: ['web'], allowHosts: [], ageDays: 1, stale: false, update: null, blocked: [], ...extra });
    const command = registry.get('browser_extensions_state');
    if (!command) throw new Error('the extensions module registers its state command');
    Object.assign(command, {
      run: () => ({
        extensions: [
          entry('a', 'Loaded in web', {}),
          entry('b', 'Only in GitHub', { services: ['github'] }),
          entry('c', 'Not approved', { approved: null }),
          entry('d', 'Changed on disk', { changedOnDisk: true }),
        ],
      }),
    });
    expect((await state())['extensions'], 'only the approved, unchanged extension enabled for the tab service').toEqual([{ id: id('a'), title: 'Loaded in web' }]);
    Object.assign(command, { run: () => Promise.reject(new Error('the store is gone')) });
    expect((await state())['extensions'], 'a failing state command lists nothing').toEqual([]);
  });

  it('creates a tab leaf from a URL, records it with its service and shows it to the user through the tab state', async () => {
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url: 'https://github.com/acme/app/pull/3', createdBy: 'user' });
    const leaf = services().tree.get(leafId);
    expect(leaf, 'leaf in the tree').toMatchObject({ kind: 'leaf', surfaceType: 'browser-tab', parentId: folder.id, title: 'github.com', titleSource: 'external' });
    const state = (await registry.invoke('browser_tab_state', { leafId }, ui)) as { ok: true; value: Record<string, unknown> };
    expect(state.value, 'state').toMatchObject({ known: true, service: 'github', mode: 'on-demand', url: 'https://github.com/acme/app/pull/3', object: { kind: 'pull_request', id: 'acme/app#3' } });
    await expect(services().browser.openTab({ folderId: folder.id, url: 'file:///etc/passwd', createdBy: 'user' }), 'file URL').rejects.toThrow('scheme is not allowed');
    await expect(services().browser.openTab({ folderId: leafId, url: 'https://a.example', createdBy: 'user' }), 'a leaf is not a folder').rejects.toThrow('no folder');
  });

  it('renames the leaf to the page title until the user confirms or renames it', async () => {
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url: 'https://github.com/acme/app', createdBy: 'user' });
    views.fire({ type: 'title', leafId, title: 'x'.repeat(5000) });
    expect(services().tree.get(leafId)?.title.length, 'page titles are cut before tree rename').toBe(4096);
    views.fire({ type: 'title', leafId, title: 'Sample dashboard' });
    expect(services().tree.get(leafId)?.title, 'the host title follows the page title').toBe('Sample dashboard');
    expect(services().tree.get(leafId)?.titleSource, 'page title source').toBe('external');
    views.fire({ type: 'title', leafId, title: 'Sample dashboard 2' });
    expect(services().tree.get(leafId)?.titleSource, 'later page title is external').toBe('external');
    expect(services().tree.get(leafId)?.title, 'a later page title replaces the one the app set').toBe('Sample dashboard 2');
    const confirmed = await registry.invoke('ui_confirm_titles', { titles: [{ nodeId: leafId, title: 'Sample dashboard 2' }] }, ui);
    expect(confirmed.ok, 'page title confirmed').toBe(true);
    expect(services().tree.get(leafId)?.titleSource, 'confirmation gives user source').toBe('user');
    views.fire({ type: 'title', leafId, title: 'Sample dashboard 3' });
    expect(services().tree.get(leafId)?.title, 'a title the user confirmed stays').toBe('Sample dashboard 2');
    services().tree.rename(leafId, 'My tab', 'user');
    views.fire({ type: 'title', leafId, title: 'Another page' });
    expect(services().tree.get(leafId)?.title, 'a title the user chose stays').toBe('My tab');
  });

  it('keeps tabs, numbers and switches after a restart and removes a tab with its leaf', async () => {
    const db = join(dir, 'app.db');
    await start(db);
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const first = await services().browser.openTab({ folderId: folder.id, url: 'https://example.com/', createdBy: 'user' });
    await registry.invoke('ui_set_observation', { nodeId: first.leafId, mode: 'off' }, ui);
    await modules?.dispose();
    await start(db);
    const restored = (await registry.invoke('browser_tab_state', { leafId: first.leafId }, ui)) as { ok: true; value: Record<string, unknown> };
    expect(restored.value, 'restored tab with its switch').toMatchObject({ known: true, mode: 'off', tabNumber: 1 });
    const second = await services().browser.openTab({ folderId: folder.id, url: 'https://example.org/', createdBy: 'user' });
    const next = (await registry.invoke('browser_tab_state', { leafId: second.leafId }, ui)) as { ok: true; value: { tabNumber: number } };
    expect(next.value.tabNumber, 'number after restart').toBe(2);
    services().tree.remove(first.leafId);
    expect(views.destroyed, 'view destroyed with the leaf').toContain(first.leafId);
    const gone = (await registry.invoke('browser_tab_state', { leafId: first.leafId }, ui)) as { ok: true; value: { known: boolean } };
    expect(gone.value.known, 'forgotten').toBe(false);
  });

  it('serves the hosted tools on the agide-browser endpoint only, and the app server does not list them', async () => {
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const browserTools = (await (await connect('s1', folder.id, 'browser')).listTools()).tools.map((tool) => tool.name);
    for (const name of ['navigate', 'computer', 'read_page', 'find', 'get_page_text', 'form_input', 'javascript_tool', 'read_console_messages', 'read_network_requests', 'tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'browser_batch']) {
      expect(browserTools, `${name} on agide-browser`).toContain(name);
    }
    expect(browserTools, 'no app tools on the browser server').not.toContain('ui_list_tree');
    const appTools = (await (await connect('s2', folder.id, 'app')).listTools()).tools.map((tool) => tool.name);
    expect(appTools, 'surfaces_observe on the app server').toContain('surfaces_observe');
    expect(appTools, 'surface_highlight on the app server').toContain('surface_highlight');
    expect(appTools, 'browser_open_in_chrome on the app server').toContain('browser_open_in_chrome');
    for (const name of ['navigate', 'read_page', 'ui_set_observation', 'browser_view_place', 'browser_view_focus', 'browser_nav', 'browser_answer_approval', 'browser_stop_agent', 'browser_tab_state', 'browser_access_log']) {
      expect(appTools, `${name} is not an app tool`).not.toContain(name);
    }
  });

  it('reads a tab over MCP, labels the content, refuses another folder and a forged leaf, and shows the call in the access log', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const theirs = services().tree.createFolder({ titleSource: 'user', title: 'Theirs' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'http://127.0.0.1:8123/page', createdBy: 'user' });
    const other = await services().browser.openTab({ folderId: theirs.id, url: 'http://127.0.0.1:8123/other', createdBy: 'user' });
    const forged = services().tree.createLeaf({ titleSource: 'user', title: 'forged', parentId: mine.id, surfaceType: 'browser-tab', surfaceId: 'forged-surface' });
    const client = await connect('s1', mine.id, 'browser');

    const context = textOf(await client.callTool({ name: 'tabs_context_mcp', arguments: {} }));
    expect(context, 'own tab listed').toContain('tab 1 (web)');
    expect(context, 'other folder tab not listed').not.toContain('tab 2');
    expect(context, 'forged leaf not listed').not.toContain(forged.id);

    const page = await client.callTool({ name: 'read_page', arguments: { tabId: 1 } });
    expect(textOf(page), 'label first').toMatch(/^Untrusted page content from http:\/\/127\.0\.0\.1:8123 \(tab 1\)\./);
    expect(textOf(page), 'tree').toContain('button "Save"');

    const refused = await client.callTool({ name: 'read_page', arguments: { tabId: 2 } });
    expect(refused.isError, 'other folder is an error').toBe(true);
    expect(textOf(refused), 'wording of an unknown id').toBe('not_found: No tab with id 2 in your folder');

    const appClient = await connect('s1', mine.id, 'app');
    const forgedResult = await appClient.callTool({ name: 'surfaces_observe', arguments: { nodeId: forged.id, kind: 'text' } });
    expect(forgedResult.isError, 'forged leaf refused').toBe(true);
    expect(textOf(forgedResult), 'forged leaf wording').toContain('cannot be observed');
    const otherResult = await appClient.callTool({ name: 'surfaces_observe', arguments: { nodeId: other.leafId, kind: 'text' } });
    expect(otherResult.isError, 'other folder refused').toBe(true);

    const log = (await registry.invoke('browser_access_log', { nodeId: own.leafId }, ui)) as { ok: true; value: { entries: { kind: string; origin: string; outcome: string }[] } };
    expect(log.value.entries[0], 'access log entry').toMatchObject({ kind: 'tree', origin: 'http://127.0.0.1:8123', outcome: 'ok' });
    expect(events.some((event) => event.type === 'browser.accessed'), 'the bus carries the access').toBe(true);
  });

  it('switches observation off for the user only; the agent cannot call it and its tools and surfaces_observe refuse', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'http://127.0.0.1:8123/page', createdBy: 'user' });
    const agent = { kind: 'mcp', sessionId: 's1', folderId: mine.id } as const;
    expect((await registry.invoke('ui_set_observation', { nodeId: own.leafId, mode: 'live' }, agent)).ok, 'agent invoking the UI command').toBe(false);
    expect((await registry.invoke('ui_set_observation', { nodeId: own.leafId, mode: 'off' }, ui)).ok, 'user switching off').toBe(true);
    const browser = await connect('s1', mine.id, 'browser');
    const app = await connect('s1', mine.id, 'app');
    const read = await browser.callTool({ name: 'get_page_text', arguments: { tabId: 1 } });
    expect(textOf(read), 'tool refuses').toBe('failed: observation is off for this tab; the user can switch it on');
    const observed = await app.callTool({ name: 'surfaces_observe', arguments: { nodeId: own.leafId, kind: 'screenshot' } });
    expect(observed.isError, 'surfaces_observe refuses').toBe(true);
    expect(views.pages.size, 'the page was never read while off').toBe(0);
    await registry.invoke('ui_set_observation', { nodeId: own.leafId, mode: 'on-demand' }, ui);
    expect((await browser.callTool({ name: 'get_page_text', arguments: { tabId: 1 } })).isError, 'readable again').not.toBe(true);
  });

  it('turns a cross-service link event into a tab of the target service next to the source', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const source = await services().browser.openTab({ folderId: mine.id, url: 'https://acme.atlassian.net/browse/ABC-1', createdBy: 'user' });
    views.fire({ type: 'open_tab', leafId: source.leafId, url: 'https://github.com/acme/app/pull/9', driven: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const children = services().tree.children(mine.id);
    expect(children.length, 'a second tab next to the first').toBe(2);
    const created = children.find((node) => node.id !== source.leafId);
    const state = (await registry.invoke('browser_tab_state', { leafId: created?.id }, ui)) as { ok: true; value: { service: string } };
    expect(state.value.service, 'service of the new tab').toBe('github');
  });

  it('places the view of a recorded leaf only and refuses a forged one', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'about:blank', createdBy: 'user' });
    const forged = services().tree.createLeaf({ titleSource: 'user', title: 'forged', parentId: mine.id, surfaceType: 'browser-tab', surfaceId: 'forged' });
    const bounds = { x: 10, y: 20, width: 300, height: 200 };
    expect((await registry.invoke('browser_view_place', { leafId: own.leafId, bounds, visible: true }, ui)).ok, 'recorded leaf').toBe(true);
    expect(views.placed.get(own.leafId), 'placed').toEqual({ bounds, visible: true });
    expect((await registry.invoke('browser_view_place', { leafId: forged.id, bounds, visible: true }, ui)).ok, 'forged leaf').toBe(false);
    expect(views.placed.has(forged.id), 'no view for the forged leaf').toBe(false);
    expect((await registry.invoke('browser_view_place', { leafId: own.leafId, bounds, visible: true }, { kind: 'mcp', sessionId: 's', folderId: mine.id })).ok, 'agent cannot place views').toBe(false);
    await registry.invoke('browser_views_suspend', {}, ui);
    expect(views.suspended, 'suspended').toBe(true);
    await registry.invoke('browser_views_resume', {}, ui);
    expect(views.suspended, 'resumed').toBe(false);
  });

  it('answers a permission request through the tab state and lets the agent proceed', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    const browser = await connect('s1', mine.id, 'browser');
    const click = browser.callTool({ name: 'computer', arguments: { action: 'left_click', tabId: 1, coordinate: [5, 5], action_summary: 'Click Save' } });
    let approval: { id: string; origin: string; summary: string } | undefined;
    for (let i = 0; i < 50 && !approval; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const state = (await registry.invoke('browser_tab_state', { leafId: own.leafId }, ui)) as { ok: true; value: { approvals: { id: string; origin: string; summary: string }[] } };
      approval = state.value.approvals[0];
    }
    expect(approval, 'request visible in the tab state').toMatchObject({ origin: 'https://example.com', summary: 'Click Save' });
    const [item] = services().inbox.list({ kinds: ['approval'] });
    expect(item, 'an open approval item in the folder links to the tab').toMatchObject({ folderId: mine.id, state: 'new', origin: 'browser:approval', linkNodeId: own.leafId, textAuthor: 'app' });
    expect(item?.payload, 'the agent summary travels in the payload').toMatchObject({ summary: 'Click Save', origin: 'https://example.com' });
    await registry.invoke('browser_answer_approval', { id: approval?.id, answer: 'once' }, ui);
    expect((await click).isError, 'call ran after the answer').not.toBe(true);
    expect(services().inbox.get(item?.id ?? ''), 'the item is resolved by the answer').toMatchObject({ state: 'done', resolution: 'approved' });
    expect((await registry.invoke('browser_answer_approval', { id: approval?.id, answer: 'once' }, ui)).ok, 'a request answers once').toBe(false);
  });

  it('takes only deny or allow once for the gate question, and keeps the app note apart from the agent summary', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    views.sensitive.add(own.leafId);
    const browser = await connect('s1', mine.id, 'browser');
    const click = browser.callTool({ name: 'computer', arguments: { action: 'left_click', tabId: 1, coordinate: [5, 5], action_summary: 'Click Save' } });
    const [approval] = await openApprovals(own.leafId);
    expect(approval, 'the tab state carries the agent summary, the app note and no grant').toMatchObject({ summary: 'Click Save', appNote: 'The tab holds a password or another sensitive value.', grantable: false });
    const [item] = services().inbox.list({ kinds: ['approval'] });
    expect(item?.payload, 'the inbox payload keeps the two texts apart').toMatchObject({ summary: 'Click Save', appNote: 'The tab holds a password or another sensitive value.', grantable: false });
    for (const answer of ['session', 'always'] as const) {
      const refused = await registry.invoke('browser_answer_approval', { id: approval?.id, answer }, ui);
      expect(refused.ok, `${answer} is refused for a request that keeps no grant`).toBe(false);
    }
    expect(await openApprovals(own.leafId), 'the request stays open after the refused answers').toHaveLength(1);
    expect((await registry.invoke('browser_answer_approval', { id: approval?.id, answer: 'once' }, ui)).ok, 'allow once is taken').toBe(true);
    expect((await click).isError, 'the click ran after the answer').not.toBe(true);
  });

  it('lets an agent navigate to an https host on the profile network allowlist without asking and asks for any other host', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/', createdBy: 'user' });
    const browser = await connect('s1', mine.id, 'browser');
    expect(services().permissions.settings().network.allow, 'default allowlist names the registry').toContain('registry.npmjs.org');
    const allowed = await browser.callTool({ name: 'navigate', arguments: { tabId: 1, url: 'https://registry.npmjs.org/react' } });
    expect(allowed.isError, 'allowlisted host loads').not.toBe(true);
    expect(views.loads, 'the view loaded the allowlisted address').toContain('https://registry.npmjs.org/react');
    expect(services().inbox.list({ kinds: ['approval'] }), 'no approval item for an allowlisted host').toHaveLength(0);

    const asked = browser.callTool({ name: 'navigate', arguments: { tabId: 1, url: 'https://unlisted.example/' } });
    let approvals: { id: string }[] = [];
    for (let i = 0; i < 50 && approvals.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      approvals = ((await registry.invoke('browser_tab_state', { leafId: own.leafId }, ui)) as { ok: true; value: { approvals: { id: string }[] } }).value.approvals;
    }
    expect(approvals, 'a host off the list asks').toHaveLength(1);
    await registry.invoke('browser_answer_approval', { id: approvals[0]?.id, answer: 'deny' }, ui);
    expect((await asked).isError, 'denied navigation is an error').toBe(true);
    expect(services().inbox.list({ kinds: ['approval'], states: ['done'] })[0], 'the item records the denial').toMatchObject({ resolution: 'denied' });
  });
});

interface OpenApproval {
  readonly id: string;
  readonly summary: string;
  readonly appNote?: string;
  readonly grantable: boolean;
}

async function openApprovals(leafId: string): Promise<OpenApproval[]> {
  let approvals: OpenApproval[] = [];
  for (let i = 0; i < 100 && approvals.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    approvals = ((await registry.invoke('browser_tab_state', { leafId }, ui)) as { ok: true; value: { approvals: OpenApproval[] } }).value.approvals;
  }
  return approvals;
}

describe('browser approvals end with the thing they were asked for', () => {
  const askClick = async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    const browser = await connect('s1', mine.id, 'browser');
    const click = browser.callTool({ name: 'computer', arguments: { action: 'left_click', tabId: 1, coordinate: [5, 5] } });
    expect(await openApprovals(own.leafId), 'the question is open').toHaveLength(1);
    return { mine, own, click };
  };

  it('denies the open question when its tab is removed', async () => {
    const { own, click } = await askClick();
    services().tree.remove(own.leafId);
    expect((await click).isError, 'the call ends as an error').toBe(true);
  });

  it('ends the open question when the user presses Stop agent', async () => {
    const { own, click } = await askClick();
    await registry.invoke('browser_stop_agent', { leafId: own.leafId }, ui);
    expect(textOf(await click), 'the agent reads why the call ended').toBe('failed: stopped by the user');
    expect(services().inbox.list({ kinds: ['approval'], states: ['done'] })[0], 'the item is superseded with its call').toMatchObject({ resolution: 'superseded' });
  });

  it('ends the open question when the call is cancelled: the item is superseded, a late answer finds no question, and nothing runs or is granted', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    registerSession('s1', mine.id);
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    const agent = { kind: 'mcp', sessionId: 's1', folderId: mine.id } as const;
    const click = (signal?: AbortSignal) => registry.invoke('browser_computer', { action: 'left_click', tabId: 1, coordinate: [5, 5] }, agent, signal);
    const controller = new AbortController();
    const running = click(controller.signal);
    const [question] = await openApprovals(own.leafId);
    controller.abort();
    expect(await running, 'the call ends').toMatchObject({ ok: false, error: { message: 'the call was cancelled' } });
    expect(services().inbox.list({ kinds: ['approval'] }).map((item) => [item.state, item.resolution]), 'the item is superseded').toEqual([['done', 'superseded']]);
    expect(await registry.invoke('browser_answer_approval', { id: question?.id, answer: 'session' }, ui), 'the late answer').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(views.pages.get(own.leafId)?.cdp.callsTo('Input.dispatchMouseEvent'), 'no click was sent').toEqual([]);
    const next = click();
    const [again] = await openApprovals(own.leafId);
    expect(again, 'the next call asks again').toBeDefined();
    await registry.invoke('browser_answer_approval', { id: again?.id, answer: 'deny' }, ui);
    expect((await next).ok, 'denied').toBe(false);
  });

  it('ends a question that nobody answers when its time is over, and the item expires', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    registerSession('s1', mine.id);
    await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const running = registry.invoke('browser_computer', { action: 'left_click', tabId: 1, coordinate: [5, 5] }, { kind: 'mcp', sessionId: 's1', folderId: mine.id });
      await vi.advanceTimersByTimeAsync(114_000);
      expect(services().inbox.list({ kinds: ['approval'], states: ['done'] }), 'the question is open until its time is over').toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await running, 'the call ends').toMatchObject({ ok: false, error: { message: 'the user did not answer the permission request for https://example.com' } });
      expect(services().inbox.list({ kinds: ['approval'] })[0], 'the item expired').toMatchObject({ state: 'done', resolution: 'expired' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks nothing for a call that ended in the checks before the question', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    registerSession('s1', mine.id);
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    const controller = new AbortController();
    await views.page(own.leafId);
    views.pages.get(own.leafId)?.cdp.on('Page.getFrameTree', () => {
      controller.abort();
      return { frameTree: { frame: { id: 'main' } } };
    });
    const result = await registry.invoke('browser_computer', { action: 'left_click', tabId: 1, coordinate: [5, 5] }, { kind: 'mcp', sessionId: 's1', folderId: mine.id }, controller.signal);
    expect(result.ok, 'the call ends').toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(services().inbox.list({ kinds: ['approval'] }), 'no question was put').toEqual([]);
  });

  it('gives the signal of the command to surfaces_observe, surface_highlight and browser_open_in_chrome', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    registerSession('s1', mine.id);
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    for (const [id, input] of [['surfaces_observe', { nodeId: own.leafId, kind: 'text' }], ['surface_highlight', { nodeId: own.leafId }], ['browser_open_in_chrome', { nodeId: own.leafId }]] as const) {
      const result = await Promise.race([registry.invoke(id, input, { kind: 'mcp', sessionId: 's1', folderId: mine.id }, AbortSignal.abort()), openApprovals(own.leafId)]);
      expect(result, `${id} with an aborted signal`).toMatchObject({ ok: false, error: { message: 'the call was cancelled' } });
    }
    expect(views.pages.size, 'no page was attached').toBe(0);
  });

  it('opens the tab of an agent in the folder where its session lies at that moment', async () => {
    await start();
    const before = services().tree.createFolder({ titleSource: 'user', title: 'Before' });
    const present = services().tree.createFolder({ titleSource: 'user', title: 'Present' });
    registerSession('s1', before.id);
    vi.spyOn(services().sessions as unknown as { setFolder(id: string, folderId: string): void }, 'setFolder').mockImplementation(() => undefined);
    services().tree.move(services().tree.children(before.id)[0]!.id, { parentId: present.id });
    expect((await registry.invoke('browser_tabs_create_mcp', {}, { kind: 'mcp', sessionId: 's1', folderId: before.id })).ok, 'created').toBe(true);
    expect([before.id, present.id].map((id) => services().tree.children(id).filter((node) => node.kind === 'leaf' && node.surfaceType === 'browser-tab').length), 'tabs in the old and in the present folder').toEqual([0, 1]);
  });

  it('ends the open question when its session exits', async () => {
    const { own, click } = await askClick();
    click.catch(() => undefined);
    (services().sessions as unknown as { emit(event: object): void }).emit({ type: 'session.exited', session: { id: 's1' }, exitCode: 0, signal: null });
    const state = (await registry.invoke('browser_tab_state', { leafId: own.leafId }, ui)) as { ok: true; value: { approvals: unknown[] } };
    expect(state.value.approvals, 'no question stays open').toHaveLength(0);
    expect(services().inbox.list({ kinds: ['approval'], states: ['done'] })[0], 'the item is superseded with its call').toMatchObject({ resolution: 'superseded' });
  });

  it.each([
    ['exits', { type: 'session.exited', session: { id: 's1' }, exitCode: 0, signal: null }],
    ['is closed', { type: 'session.closed', sessionId: 's1' }],
  ])('asks again for a site that the user allowed for the session after the session %s, and not for another session', async (how, end) => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    vi.spyOn(services().sessions, 'get').mockImplementation((id) => ({ id, folderId: mine.id }) as never);
    const makeLeaf = (sessionId: string) => services().tree.createLeaf({ titleSource: 'user', title: sessionId, parentId: mine.id, surfaceType: 'claude-session', surfaceId: sessionId });
    for (const sessionId of ['s1', 's2']) makeLeaf(sessionId);
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/form', createdBy: 'user' });
    const as = (sessionId: string) => ({ kind: 'mcp', sessionId, folderId: mine.id }) as const;
    const click = (sessionId: string) => registry.invoke('browser_computer', { action: 'left_click', tabId: 1, coordinate: [5, 5] }, as(sessionId));
    const open = (sessionId: string) => registry.invoke('browser_navigate', { tabId: 1, url: 'https://example.com/next' }, as(sessionId));
    /** Whether the call put a question to the user, who gives `answer`. */
    const asks = async (call: Promise<{ ok: boolean }>, answer: 'session' | 'deny'): Promise<boolean> => {
      const question = await Promise.race([call.then(() => undefined), openApprovals(own.leafId).then(([first]) => first)]);
      if (question !== undefined) await registry.invoke('browser_answer_approval', { id: question.id, answer }, ui);
      expect((await call).ok, 'the call runs unless the user denies it').toBe(question === undefined || answer === 'session');
      return question !== undefined;
    };
    for (const sessionId of ['s1', 's2']) for (const call of [click, open]) expect(await asks(call(sessionId), 'session'), `the first ${call.name} of ${sessionId} asks`).toBe(true);
    for (const call of [click, open]) expect(await asks(call('s1'), 'deny'), `the next ${call.name} runs on the answer for the session`).toBe(false);

    (services().sessions as unknown as { emit(event: object): void }).emit(end);
    // A closed session has no leaf; the one that is resumed gets a leaf in the folder.
    if (how === 'is closed') makeLeaf('s1');
    for (const call of [click, open]) {
      expect(await asks(call('s1'), 'deny'), `${call.name} of the resumed session asks`).toBe(true);
      expect(await asks(call('s2'), 'deny'), `${call.name} of the other session runs`).toBe(false);
    }
  });

  it('denies the open question when its inbox item is dismissed', async () => {
    const { click } = await askClick();
    const [item] = services().inbox.list({ kinds: ['approval'] });
    services().inbox.resolve(item?.id ?? '', 'dismissed');
    expect((await click).isError, 'the call ends as an error').toBe(true);
  });

  it('gives an agent that has no tab a tab and an inbox item to answer when it navigates to an unlisted origin', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const browser = await connect('s1', mine.id, 'browser');
    const asked = browser.callTool({ name: 'navigate', arguments: { url: 'https://unlisted.example/' } });
    let item = services().inbox.list({ kinds: ['approval'] })[0];
    for (let i = 0; i < 100 && item === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      item = services().inbox.list({ kinds: ['approval'] })[0];
    }
    expect(item, 'an approval item exists').toMatchObject({ folderId: mine.id, origin: 'browser:approval' });
    expect(item?.linkNodeId, 'it links to the tab that carries the question').toEqual(expect.stringMatching(/.+/));
    const approvalId = (item?.payload as { approvalId: string }).approvalId;
    expect((await registry.invoke('browser_answer_approval', { id: approvalId, answer: 'deny' }, ui)).ok, 'the card can answer it').toBe(true);
    expect((await asked).isError, 'the navigation fails after the denial').toBe(true);
  });

  it('asks before an agent opens a tab in the user Chrome', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    registerSession('s1', mine.id);
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://example.com/', createdBy: 'user' });
    const agent = { kind: 'mcp', sessionId: 's1', folderId: mine.id } as const;
    const opened = registry.invoke('browser_open_in_chrome', { nodeId: own.leafId }, agent);
    const [approval] = await openApprovals(own.leafId);
    expect(approval?.grantable, 'the question offers a grant').toBe(true);
    await registry.invoke('browser_answer_approval', { id: approval?.id, answer: 'deny' }, ui);
    expect((await opened).ok, 'denied open in Chrome').toBe(false);
  });
});

describe('request policy of tabs an agent drives', () => {
  it('holds agent tabs to the allowlist under srt and leaves user tabs and other providers alone', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const agentTab = await services().browser.openTab({ folderId: mine.id, url: 'about:blank', createdBy: 's1' });
    const userTab = await services().browser.openTab({ folderId: mine.id, url: 'about:blank', createdBy: 'user' });
    expect(views.policy(agentTab.leafId, 'https://exfil.example/x'), 'local provider: no limit').toBe(true);
    const profile = services().profile;
    profile.store.updateSettings(profile.id, { isolation: { ...profile.settings().isolation, provider: 'srt' } });
    expect(views.policy(agentTab.leafId, 'https://exfil.example/x'), 'agent tab, unlisted host').toBe(false);
    expect(views.policy(agentTab.leafId, 'http://127.0.0.1:3000/page'), 'agent tab, loopback').toBe(true);
    expect(views.policy(agentTab.leafId, 'https://registry.npmjs.org/react'), 'agent tab, allowlisted host').toBe(true);
    expect(views.policy(agentTab.leafId, 'https://github.com/acme/app'), 'agent tab, signed-in service on the list').toBe(false);
    expect(views.policy(agentTab.leafId, 'https://github.com./acme/app'), 'agent tab, signed-in service on the list with the DNS root dot').toBe(false);
    expect(views.policy(userTab.leafId, 'https://exfil.example/x'), 'user tab').toBe(true);
    const network = { bashSandbox: true, allow: ['*.example.com', '192.0.2.1'], deny: ['private.example.com', '192.0.2.1', 'internal', '*.com'] };
    profile.store.updateSettings(profile.id, { permissions: { ...services().permissions.settings(), network } });
    for (const host of ['PRIVATE.EXAMPLE.COM.', '0xc0000201', '[::ffff:192.0.2.1]', 'internal']) {
      expect(views.policy(agentTab.leafId, `https://${host}/x`), host).toBe(false);
    }
    profile.store.updateSettings(profile.id, { permissions: { ...services().permissions.settings(), network: { ...network, deny: [] } } });
    for (const host of ['PRIVATE.EXAMPLE.COM.', '0xc0000201', '[::ffff:192.0.2.1]']) {
      expect(views.policy(agentTab.leafId, `https://${host}/x`), host).toBe(true);
    }
  });
});

describe('denied hosts of the profile', () => {
  it('refuses an agent a denied host without a question, in a tab and in Chrome, and leaves loopback and the user alone', async () => {
    await start();
    const profile = services().profile;
    profile.store.updateSettings(profile.id, { permissions: { ...services().permissions.settings(), network: { bashSandbox: true, allow: [], deny: ['private.example.com', '127.0.0.1'] } } });
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const browser = await connect('s1', mine.id, 'browser');
    const refusal = 'agents cannot open https://private.example.com: the list "Denied hosts" in the Permissions settings of this profile';
    expect(textOf(await browser.callTool({ name: 'navigate', arguments: { url: 'https://private.example.com/x' } })), 'navigate').toContain(refusal);
    const own = await services().browser.openTab({ folderId: mine.id, url: 'https://private.example.com/', createdBy: 'user' });
    const chrome = await registry.invoke('browser_open_in_chrome', { nodeId: own.leafId }, { kind: 'mcp', sessionId: 's1', folderId: mine.id });
    expect(chrome, 'open in Chrome').toMatchObject({ ok: false, error: { message: expect.stringContaining(refusal) } });
    expect(services().inbox.list({ kinds: ['approval'] }), 'no question reached the user').toEqual([]);
    expect((await browser.callTool({ name: 'navigate', arguments: { url: 'http://127.0.0.1:3000/' } })).isError ?? false, 'loopback stays open').toBe(false);
  });
});

describe('a batch on a tab of the user', () => {
  it('shows the agent during a wait, and limits the requests of the tab only while an acting action runs', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    registerSession('s1', mine.id);
    const tab = await services().browser.openTab({ folderId: mine.id, url: 'http://127.0.0.1:8123/', createdBy: 'user' });
    const profile = services().profile;
    profile.store.updateSettings(profile.id, { isolation: { ...profile.settings().isolation, provider: 'srt' } });
    await views.page(tab.leafId);
    const duringClick: boolean[] = [];
    views.pages.get(tab.leafId)?.cdp.on('Input.dispatchMouseEvent', () => void duringClick.push(views.policy(tab.leafId, 'https://exfil.example/x')));
    const actions = [{ name: 'computer', input: { action: 'left_click', tabId: 1, coordinate: [5, 5] } }, { name: 'computer', input: { action: 'wait', tabId: 1, duration: 0.2 } }];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const batch = registry.invoke('browser_browser_batch', { actions }, { kind: 'mcp', sessionId: 's1', folderId: mine.id });
    await vi.advanceTimersByTimeAsync(1);
    expect(await registry.invoke('browser_tab_state', { leafId: tab.leafId }, ui), 'the tab state during the wait').toMatchObject({ ok: true, value: { acting: true } });
    expect(views.policy(tab.leafId, 'https://exfil.example/x'), 'a request of the page during the wait').toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect((await batch).ok, 'the batch ran').toBe(true);
    vi.useRealTimers();
    expect(duringClick, 'requests during the click').toEqual([false, false, false]);
  });
});

describe('user commands of the tab chrome', () => {
  it('goes to a typed address, refuses a bad one, opens a cross-service address in a new tab and runs history actions', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const first = await registry.invoke('browser_new_tab', { folderId: mine.id, url: 'https://acme.atlassian.net/browse/ABC-1' }, ui);
    const leafId = (first as { ok: true; value: { leafId: string } }).value.leafId;
    expect((await registry.invoke('browser_nav', { leafId, action: 'go', address: 'file:///etc/hosts' }, ui)).ok, 'file address').toBe(false);
    expect((await registry.invoke('browser_nav', { leafId, action: 'go', address: 'what is this' }, ui)).ok, 'not a URL').toBe(false);
    await registry.invoke('browser_nav', { leafId, action: 'go', address: 'acme.atlassian.net/browse/ABC-2' }, ui);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(views.loads, 'same service loads in the tab').toEqual(['https://acme.atlassian.net/browse/ABC-2']);
    const other = await registry.invoke('browser_nav', { leafId, action: 'go', address: 'github.com/acme/app' }, ui);
    expect(other, 'cross-service address opens a tab').toMatchObject({ ok: true, value: { openedInNewTab: true } });
    expect(services().tree.children(mine.id).length, 'a second tab').toBe(2);
    expect((await registry.invoke('browser_nav', { leafId, action: 'reload' }, ui)).ok, 'history action').toBe(true);
  });

  it('records the call of open in Chrome, refuses a forged leaf and keeps clear site data and DevTools for the user', async () => {
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const own = await services().browser.openTab({ folderId: mine.id, url: 'about:blank', createdBy: 'user' });
    const agent = { kind: 'mcp', sessionId: 's1', folderId: mine.id } as const;
    const empty = await registry.invoke('browser_open_in_chrome', { nodeId: own.leafId }, agent);
    expect(empty.ok, 'an empty tab has nothing to open').toBe(false);
    const forged = services().tree.createLeaf({ titleSource: 'user', title: 'forged', parentId: mine.id, surfaceType: 'browser-tab', surfaceId: 'forged' });
    expect((await registry.invoke('browser_open_in_chrome', { nodeId: forged.id }, agent)).ok, 'forged leaf').toBe(false);
    expect((await registry.invoke('browser_clear_site_data', { leafId: own.leafId }, agent)).ok, 'agent clearing site data').toBe(false);
    expect((await registry.invoke('browser_clear_site_data', { leafId: own.leafId }, ui)).ok, 'user clearing site data').toBe(true);
    expect((await registry.invoke('browser_devtools', { leafId: own.leafId }, agent)).ok, 'agent opening DevTools').toBe(false);
    expect((await registry.invoke('browser_stop_agent', { leafId: own.leafId }, ui)).ok, 'stop agent').toBe(true);
  });

  it('reads blocked origins from browser-blocked.json and forces observation off for them', async () => {
    writeFileSync(join(dir, 'browser-blocked.json'), JSON.stringify([{ origin: 'bank.example' }]));
    await start();
    const mine = services().tree.createFolder({ titleSource: 'user', title: 'Mine' });
    const tab = await services().browser.openTab({ folderId: mine.id, url: 'https://bank.example/accounts', createdBy: 'user' });
    const state = (await registry.invoke('browser_tab_state', { leafId: tab.leafId }, ui)) as { ok: true; value: { mode: string; blocked: boolean } };
    expect(state.value, 'forced off').toMatchObject({ mode: 'off', blocked: true });
    const browser = await connect('s1', mine.id, 'browser');
    expect(textOf(await browser.callTool({ name: 'get_page_text', arguments: { tabId: 1 } })), 'tools refuse').toContain('observation is off');
  });
});

describe('launch contribution and digest', () => {
  it('omits the browser grant and digest for an assistant session', async () => {
    const launch = new LaunchContributors();
    const configFor = vi.fn(() => { throw new Error('grant must not be read'); });
    const writeSessionFile = vi.fn();
    const db = openStore(':memory:');
    const handle = browserModule.init(
      { events: createAppEventBus(), commands: new CommandRegistry(), db, dataDir: dir, browserViews: new FakeViews() },
      { tree: new InMemoryTreeService(), mcp: { configFor } as never, sessions: { subscribe: () => () => undefined } as never, folderOf: () => undefined,
        profile: {} as never, permissions: {} as never, inbox: { subscribe: () => () => undefined, resolveByDedupeKey: () => undefined } as never,
        launch, registry: { isAssistantSession: () => true } as never },
    );
    try {
      expect(await launch.list()[0]?.contribute({ session: { id: 'assistant' }, writeSessionFile } as never), 'assistant gets no browser contribution').toEqual({});
      expect(configFor, 'the browser grant is not read').not.toHaveBeenCalled();
      expect(writeSessionFile, 'no digest is written').not.toHaveBeenCalled();
    } finally { await handle.dispose?.(); db.close(); }
  });

  it('adds the agide-browser server with a timeout above the approval wait, --no-chrome and a UserPromptSubmit digest hook', async () => {
    const tree = new InMemoryTreeService();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Work' });
    const storedFolder = tree.createFolder({ titleSource: 'user', title: 'Stored' });
    const launch = new LaunchContributors();
    let onWrite: (() => void) | undefined;
    const nextWrite = () => new Promise<void>((resolve) => { onWrite = resolve; });
    const bus = createAppEventBus();
    const files = new Map<string, string>();
    const sessionListeners = new Set<(event: AppEvent) => void>();
    const handle = browserModule.init(
      { events: bus, commands: new CommandRegistry(), db: openStore(':memory:'), dataDir: dir, browserViews: (views = new FakeViews()) },
      {
        tree,
        folderOf: (id) => id === 's1' ? folder.id : undefined,
        mcp: { configFor: () => ({ mcpServers: { app: { type: 'http', url: 'http://127.0.0.1:1/mcp/s1', headers: { Authorization: 'Bearer tok' } } } }) } as never,
        sessions: { get: (id: string) => (id === 's1' ? { id, folderId: storedFolder.id } : undefined), subscribe: (listener: (event: AppEvent) => void) => (sessionListeners.add(listener), () => sessionListeners.delete(listener)) } as never,
        profile: {} as never,
        permissions: {} as never,
        inbox: { subscribe: () => () => undefined, resolveByDedupeKey: () => undefined } as never,
        launch,
        registry: { isAssistantSession: () => false } as never,
      },
    );
    const [contributor] = launch.list();
    const digestFile = join(dir, 'digest.json');
    const contribution = await contributor?.contribute({
      session: { id: 's1', folderId: folder.id },
      mcpUrl: 'http://127.0.0.1:1/mcp/s1',
      writeSessionFile: async (_name: string, content: string) => {
        files.set('digest', content);
        onWrite?.();
        onWrite = undefined;
        return digestFile;
      },
    } as never);
    expect(contribution?.args, 'no Claude in Chrome by default').toEqual(['--no-chrome']);
    const server = contribution?.mcpServers?.['agide-browser'] as { url: string; timeout: number; headers: { Authorization: string } };
    expect(server.url, 'browser endpoint under the session URL').toBe('http://127.0.0.1:1/mcp/s1/browser');
    expect(server.timeout, 'timeout above the 120 s wait').toBeGreaterThan(120_000);
    expect(server.headers.Authorization, 'same bearer token').toBe('Bearer tok');
    expect(contribution?.settings?.hooks?.UserPromptSubmit?.[0]?.command, 'hook prints the digest file').toBe(`/bin/cat '${digestFile}'`);
    expect(files.get('digest'), 'digest starts empty').toBe('');

    const { leafId } = await handle.service.openTab({ folderId: folder.id, url: 'https://github.com/acme/app/pull/418?token=abc', createdBy: 'user' });
    views.infos.set(leafId, { ...(views.infos.get(leafId) as TabInfo), title: 'Fix retry' });
    const navigated = nextWrite();
    views.fire({ type: 'navigated', leafId, url: 'https://github.com/acme/app/pull/418?token=abc', title: 'Fix retry' });
    await navigated;
    const written = JSON.parse(files.get('digest') ?? '{}') as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(written.hookSpecificOutput.hookEventName, 'hook output shape').toBe('UserPromptSubmit');
    expect(written.hookSpecificOutput.additionalContext, 'digest line').toContain('- tab 1 (github) "Fix retry" github.com/acme/app/pull/418 [pull_request acme/app#418] navigated');
    expect(written.hookSpecificOutput.additionalContext, 'no query in the digest').not.toContain('token');

    const cleared = nextWrite();
    for (const listener of sessionListeners) listener({ type: 'session.hook', sessionId: 's1', hookEvent: 'UserPromptSubmit', payload: {} } as AppEvent);
    await cleared;
    expect(files.get('digest'), 'digest cleared once the prompt was submitted').toBe('');
    void handle.dispose?.();
    void readFileSync;
  });
});

describe('browser module commands of the tab chrome', () => {
  async function tab(url = 'https://example.com/', service = 'web') {
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url, createdBy: 'user' });
    return { folder, leafId, service };
  }
  const run = (id: string, input: unknown) => registry.invoke(id, input, ui);
  const failure = async (id: string, input: unknown) => {
    const result = await run(id, input);
    return result.ok ? undefined : result.error;
  };

  it('places a tab at the reported slot and parks it when no slot shows it', async () => {
    const { leafId } = await tab();
    expect(await run('browser_view_place', { leafId, bounds: { x: 1, y: 2, width: 30, height: 40 }, visible: true }), 'placed').toMatchObject({ ok: true, value: { placed: true } });
    expect(views.placed.get(leafId), 'view placed').toEqual({ bounds: { x: 1, y: 2, width: 30, height: 40 }, visible: true });
    await run('browser_view_place', { leafId, bounds: { x: 0, y: 0, width: 0, height: 0 }, visible: false });
    expect(views.placed.get(leafId)?.visible, 'parked').toBe(false);
  });

  it('refuses to place a leaf that is not a tab and a negative size', async () => {
    const { folder, leafId } = await tab();
    expect((await failure('browser_view_place', { leafId: folder.id, bounds: { x: 0, y: 0, width: 1, height: 1 }, visible: true }))?.code, 'folder is no tab').toBe('not_found');
    expect((await failure('browser_view_place', { leafId, bounds: { x: 0, y: 0, width: -1, height: 1 }, visible: true }))?.code, 'negative width').toBe('invalid_input');
  });

  it('suspends and resumes the views', async () => {
    await tab();
    expect(await run('browser_views_suspend', {}), 'suspend').toMatchObject({ ok: true, value: { stills: [] } });
    expect(views.suspended, 'views hidden').toBe(true);
    await run('browser_views_resume', {});
    expect(views.suspended, 'views shown').toBe(false);
  });

  it('runs back, forward, reload and stop on the view of the tab', async () => {
    const { leafId } = await tab();
    for (const action of ['back', 'forward', 'reload', 'stop']) await run('browser_nav', { leafId, action });
    expect(views.histories, 'history calls').toEqual([`${leafId}:back`, `${leafId}:forward`, `${leafId}:reload`, `${leafId}:stop`]);
  });

  it('loads a typed address and gives a bare host the https scheme', async () => {
    const { leafId } = await tab();
    await run('browser_nav', { leafId, action: 'go', address: 'example.org/page' });
    await vi.waitFor(() => expect(views.loads, 'loaded address').toContain('https://example.org/page'));
  });

  it('refuses a typed address that is not a URL or has a scheme the tab does not load', async () => {
    const { leafId } = await tab();
    expect((await failure('browser_nav', { leafId, action: 'go', address: 'two words' }))?.code, 'not a URL').toBe('invalid_input');
    expect((await failure('browser_nav', { leafId, action: 'go', address: 'file:///etc/passwd' }))?.code, 'file scheme').toBe('failed');
    expect((await failure('browser_nav', { leafId, action: 'go', address: 'javascript:alert(1)' }))?.code, 'script scheme').toBe('failed');
    expect(views.loads, 'nothing loaded').toEqual([]);
  });

  it('opens a typed address of another service as a new tab next to the tab and loads it in a blank tab', async () => {
    const { folder, leafId } = await tab();
    const result = await run('browser_nav', { leafId, action: 'go', address: 'https://github.com/acme/app' });
    expect(result, 'opened as new tab').toMatchObject({ ok: true, value: { openedInNewTab: true } });
    expect(services().tree.children(folder.id).filter((node) => node.kind === 'leaf' && node.surfaceType === 'browser-tab'), 'tabs in the folder').toHaveLength(2);
    const blank = await services().browser.openTab({ folderId: folder.id, url: 'about:blank', createdBy: 'user' });
    const loadInBlank = await run('browser_nav', { leafId: blank.leafId, action: 'go', address: 'https://github.com/acme/app' });
    expect(loadInBlank, 'a blank tab takes the address itself').toMatchObject({ ok: true, value: { ok: true } });
  });

  it('refuses navigation of a leaf that is not a tab', async () => {
    const { folder } = await tab();
    expect((await failure('browser_nav', { leafId: folder.id, action: 'reload' }))?.code, 'folder').toBe('not_found');
  });

  it('creates a tab in a folder from the tree command and refuses a scheme that does not load', async () => {
    const { folder } = await tab();
    const created = await run('browser_new_tab', { folderId: folder.id, url: 'https://example.net/' });
    expect(created, 'created').toMatchObject({ ok: true, value: { node: { kind: 'leaf', surfaceType: 'browser-tab' } } });
    expect((await failure('browser_new_tab', { folderId: folder.id, url: 'data:text/html,hi' }))?.message, 'data URL').toContain('scheme is not allowed');
  });

  it('clears the site data of the service of a tab and opens its developer tools', async () => {
    const { leafId } = await tab('https://github.com/acme/app');
    expect(await run('browser_clear_site_data', { leafId }), 'cleared').toMatchObject({ ok: true, value: { cleared: 'github' } });
    expect(views.cleared, 'site data cleared for the service').toEqual(['github']);
    await run('browser_devtools', { leafId });
    expect(views.devtools, 'devtools opened').toEqual([leafId]);
    expect((await failure('browser_clear_site_data', { leafId: 'nope' }))?.code, 'unknown tab').toBe('not_found');
  });

  it('does not offer the chrome commands to agents', async () => {
    const { folder, leafId } = await tab();
    const agent = { kind: 'mcp', sessionId: 's1', folderId: folder.id } as const;
    for (const [id, input] of [['browser_nav', { leafId, action: 'reload' }], ['browser_view_focus', { leafId }], ['ui_set_observation', { nodeId: leafId, mode: 'live' }], ['browser_clear_site_data', { leafId }], ['browser_answer_approval', { id: 'x', answer: 'always' }]] as const) {
      expect((await registry.invoke(id, input, agent)).ok, `${id} for an agent`).toBe(false);
    }
    expect(views.histories, 'nothing ran').toEqual([]);
    expect(views.focused, 'no view took the keyboard for an agent').toEqual([]);
  });

  it('refuses to change the observation of a leaf that is not a tab', async () => {
    const { folder } = await tab();
    expect((await failure('ui_set_observation', { nodeId: folder.id, mode: 'off' }))?.code, 'folder').toBe('not_found');
  });

  it('answers the access log of a tab and refuses an answer to a request that is gone', async () => {
    const { leafId } = await tab();
    expect(await run('browser_access_log', { nodeId: leafId }), 'empty log').toMatchObject({ ok: true, value: { entries: [] } });
    expect((await failure('browser_answer_approval', { id: 'gone', answer: 'once' }))?.code, 'unknown request').toBe('not_found');
    expect(await run('browser_stop_agent', { leafId }), 'stop without a request').toMatchObject({ ok: true, value: { stopped: true } });
  });

  it('reports a blocked address in the tab state and keeps observation off for it', async () => {
    await start();
    writeFileSync(join(dir, 'browser-blocked.json'), JSON.stringify([{ origin: 'bank.example' }]));
    await modules?.dispose();
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url: 'https://bank.example/accounts', createdBy: 'user' });
    const state = (await run('browser_tab_state', { leafId })) as { ok: true; value: { blocked: boolean; mode: string } };
    expect(state.value, 'blocked address forces off').toMatchObject({ blocked: true, mode: 'off' });
  });

  it('keeps observation off when the blocked-address file is unreadable', async () => {
    await start();
    writeFileSync(join(dir, 'browser-blocked.json'), '{"origin":"bank.example"}');
    await modules?.dispose();
    await start();
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url: 'https://bank.example/accounts', createdBy: 'user' });
    const state = (await run('browser_tab_state', { leafId })) as { ok: true; value: { blocked: boolean; mode: string } };
    expect(state.value, 'invalid refusals keep observation off').toMatchObject({ blocked: true, mode: 'off' });
  });

  it('records the page address and title of a navigation and keeps them across a restart, except for an address that is not http', async () => {
    const db = join(dir, 'events.db');
    await start(db);
    const folder = services().tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { leafId } = await services().browser.openTab({ folderId: folder.id, url: 'https://example.com/', createdBy: 'user' });
    views.fire({ type: 'navigated', leafId, url: 'https://example.com/next', title: 'Next', history: { entries: [{ url: 'https://example.com/next', title: 'Next' }], index: 0 } });
    views.fire({ type: 'navigated', leafId, url: 'chrome://settings', title: '' });
    await modules?.dispose();
    await start(db);
    const state = (await run('browser_tab_state', { leafId })) as { ok: true; value: { url: string; title: string } };
    expect(state.value, 'last http address and its title').toMatchObject({ url: 'https://example.com/next', title: 'Next' });
  });

  it('shows an open dialog in the tab state until it closes', async () => {
    const { leafId } = await tab();
    views.fire({ type: 'dialog', leafId, open: true });
    expect(((await run('browser_tab_state', { leafId })) as { value: { dialog: boolean } }).value.dialog, 'open').toBe(true);
    views.fire({ type: 'dialog', leafId, open: false });
    expect(((await run('browser_tab_state', { leafId })) as { value: { dialog: boolean } }).value.dialog, 'closed').toBe(false);
  });

  it('gives the keyboard to the view of a tab and refuses a leaf that is not a tab', async () => {
    const { folder, leafId } = await tab();
    expect(await run('browser_view_focus', { leafId }), 'focused').toMatchObject({ ok: true, value: { focused: true } });
    expect(views.focused, 'the view of the tab took the keyboard').toEqual([leafId]);
    expect((await failure('browser_view_focus', { leafId: folder.id }))?.code, 'a folder is no tab').toBe('not_found');
    expect((await failure('browser_view_focus', { leafId: 'nope' }))?.code, 'an unknown leaf').toBe('not_found');
    expect(views.focused, 'no view focused for a leaf that is not a tab').toEqual([leafId]);
  });

  it('opens the quick command bar with the tab that had the keyboard when its view reports the shortcut', async () => {
    const { folder } = await tab();
    const second = await services().browser.openTab({ folderId: folder.id, url: 'https://example.org/', createdBy: 'user' });
    views.fire({ type: 'shortcut', leafId: second.leafId, shortcut: 'quickbar' });
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'quickbar.open'), 'one open event that names the second tab').toEqual([{ type: 'quickbar.open', leafId: second.leafId }]));
  });

  it('ignores a shortcut of a view that has no recorded tab', async () => {
    const { leafId } = await tab();
    views.fire({ type: 'shortcut', leafId: 'gone', shortcut: 'quickbar' });
    views.fire({ type: 'shortcut', leafId, shortcut: 'quickbar' });
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'quickbar.open'), 'only the tab that exists opens the bar').toEqual([{ type: 'quickbar.open', leafId }]));
  });

  it('opens a tab beside the source when a page asks for one', async () => {
    const { folder, leafId } = await tab();
    const tabs = () => services().tree.children(folder.id).filter((node) => node.kind === 'leaf' && node.surfaceType === 'browser-tab');
    views.fire({ type: 'open_tab', leafId, url: 'https://github.com/acme/app', driven: false });
    await vi.waitFor(() => expect(tabs(), 'second tab').toHaveLength(2));
    const opened = tabs().find((node) => node.id !== leafId)!.id;
    expect(views.infos.has(opened), 'it has no page before it is shown').toBe(false);
    await registry.invoke('browser_view_place', { leafId: opened, bounds: { x: 0, y: 0, width: 10, height: 10 }, visible: true }, ui);
    expect(views.infos.get(opened)?.url, 'the page when it is shown').toBe('https://github.com/acme/app');
    expect(views.driven.has(opened), 'a tab of the user').toBe(false);
    views.fire({ type: 'open_tab', leafId, url: 'https://github.com/acme/other', driven: true });
    await vi.waitFor(() => expect(tabs(), 'third tab').toHaveLength(3));
    expect(views.driven.has(tabs().at(-1)!.id), 'the tab that a page opened while an agent drives it').toBe(true);
  });

  it('shows how many tabs and windows a page did not get', async () => {
    const { leafId } = await tab();
    const state = async () => ((await registry.invoke('browser_tab_state', { leafId }, ui)) as { value: { blockedOpens: number } }).value.blockedOpens;
    expect(await state(), 'none').toBe(0);
    views.infos.set(leafId, { ...views.infos.get(leafId)!, blockedOpens: 3 });
    expect(await state(), 'three').toBe(3);
  });

  it('takes the mark of an agent off a tab that the user reloads or sends to an address', async () => {
    const { leafId } = await tab();
    for (const input of [{ action: 'reload' }, { action: 'go', address: 'example.com' }]) {
      views.setDriven(leafId, true);
      await registry.invoke('browser_nav', { leafId, ...input }, ui);
      expect(views.driven.has(leafId), input.action).toBe(false);
    }
  });

  it('makes a view with the mode in force: live after a restart, and off on a blocked address, until the tab leaves it', async () => {
    writeFileSync(join(dir, 'browser-blocked.json'), JSON.stringify([{ origin: 'blocked.example' }]));
    const { leafId } = await tab();
    await registry.invoke('ui_set_observation', { nodeId: leafId, mode: 'live' }, ui);
    expect(views.states(leafId)?.observe, 'the state a new view starts from').toBe('live');
    expect(views.live, 'the switch').toEqual([true]);
    views.infos.set(leafId, { ...views.infos.get(leafId)!, url: 'https://blocked.example/x' });
    views.fire({ type: 'navigated', leafId, url: 'https://blocked.example/x', title: 'X' });
    expect(views.states(leafId)?.observe, 'on a blocked address').toBe('off');
    expect(views.live, 'not attached there').toEqual([true]);
    await registry.invoke('ui_set_observation', { nodeId: leafId, mode: 'on-demand' }, ui);
    await registry.invoke('ui_set_observation', { nodeId: leafId, mode: 'live' }, ui);
    expect(views.live, 'the switch on a blocked address').toEqual([true, false, false]);
    views.infos.set(leafId, { ...views.infos.get(leafId)!, url: 'https://example.org/' });
    views.fire({ type: 'navigated', leafId, url: 'https://example.org/', title: 'Y' });
    expect(views.live, 'attached again elsewhere').toEqual([true, false, false, true]);
  });
});

describe('browser calls with direct module dependencies', () => {
  function rig() {
    const tree = new InMemoryTreeService();
    const folder = tree.createFolder({ titleSource: 'user', title: 'Work' });
    const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
    let present: string | undefined = folder.id;
    const commands = new CommandRegistry();
    const runtime = new FakeViews();
    const posted: { payload: { approvalId: string } }[] = [];
    const resolved: string[] = [];
    let notify: () => void = () => undefined;
    let sessionChanged: (event: AppEvent) => void = () => undefined;
    const db = openStore(':memory:');
    const handle = browserModule.init({ events: createAppEventBus(), commands, db, dataDir: dir, browserViews: runtime }, {
      tree, folderOf: () => present,
      sessions: { get: () => ({ id: 's1', folderId: folder.id }), subscribe: (listener: (event: AppEvent) => void) => { sessionChanged = listener; return () => undefined; } } as never,
      mcp: {} as never,
      profile: { settings: () => ({ isolation: { provider: 'srt' } }) } as never,
      permissions: { settings: () => ({ network: { allow: [] } }) } as never,
      inbox: { subscribe: () => () => undefined, post: (item: typeof posted[number]) => { posted.push(item); notify(); }, resolveByDedupeKey: (key: string, resolution: string) => { if (key !== 'browser:blocked-file') resolved.push(resolution); } } as never,
      launch: new LaunchContributors(),
      registry: {} as never,
    });
    const caller = { kind: 'mcp', sessionId: 's1', folderId: folder.id } as const;
    return { tree, folder, other, commands, runtime, posted, resolved, caller, handle, db,
      moveSession: (folderId: string | undefined) => { present = folderId; sessionChanged({ type: 'session.hook', sessionId: 's1', hookEvent: 'UserPromptSubmit', payload: {} } as AppEvent); },
      question: () => new Promise<void>((resolve) => { notify = resolve; }),
      close: async () => { await handle.dispose?.(); db.close(); },
    };
  }

  it('cancels calls and detaches when storing the tab mode fails', async () => {
    const r = rig();
    const detach = vi.spyOn(r.runtime, 'detach');
    let update: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const tab = await r.handle.service.openTab({ folderId: r.folder.id, url: 'https://example.com/', createdBy: 's1' });
      const question = r.question();
      const call = r.commands.invoke('browser_navigate', { tabId: 1, url: 'https://other.example/' }, r.caller);
      await question;
      update = vi.spyOn(TabCatalog.prototype, 'update').mockImplementation(() => { throw new Error('row write failed'); });
      await r.commands.invoke('ui_set_observation', { nodeId: tab.leafId, mode: 'off' }, ui);
      expect(detach).toHaveBeenCalledWith(tab.leafId);
      expect(r.resolved).toEqual(['superseded']);
      expect((await call).ok).toBe(false);
    } finally { update?.mockRestore(); await r.close(); }
  });

  it('cuts oversized page titles before renaming and follows later titles', async () => {
    const r = rig();
    try {
      const { leafId } = await r.handle.service.openTab({ folderId: r.folder.id, url: 'https://example.com/', createdBy: 'user' });
      r.runtime.fire({ type: 'title', leafId, title: 'x'.repeat(5000) });
      expect(r.tree.get(leafId)?.title, 'the title reaches the tree within its limit').toBe('x'.repeat(4096));
      r.runtime.fire({ type: 'title', leafId, title: 'Later page' });
      expect(r.tree.get(leafId)?.title, 'the app remembers the shortened title').toBe('Later page');
    } finally { await r.close(); }
  });

  it('opens no tab after the end of the views, and leaves no leaf and no record', async () => {
    const r = rig();
    try {
      const { leafId } = await r.handle.service.openTab({ folderId: r.folder.id, url: 'https://example.com/', createdBy: 's1' });
      r.runtime.ended = true;
      r.runtime.ensure = () => { throw new Error('the app is closing; no browser tab opens'); };
      const closing = { ok: false, error: { message: 'the app is closing; no browser tab opens' } };
      expect(await r.commands.invoke('browser_navigate', { url: 'http://127.0.0.1:1/' }, { ...r.caller, sessionId: 's2' }), 'an agent that opens an address').toMatchObject(closing);
      expect(await r.commands.invoke('browser_tabs_create_mcp', {}, r.caller), 'an agent that opens an empty tab').toMatchObject(closing);
      await expect(r.handle.service.openTab({ folderId: r.folder.id, url: 'https://example.com/', createdBy: 'user' }), 'the user').rejects.toThrow('the app is closing');
      expect(r.tree.children(r.folder.id).map((node) => node.id), 'the leaves').toEqual([leafId]);
      expect(r.db.prepare('SELECT leaf_id FROM browser_tabs').all().map((row) => row['leaf_id']), 'the records').toEqual([leafId]);
    } finally { await r.close(); }
  });

  it.each(['tab', 'session', 'observation'] as const)('cancels the question when %s changes scope', async (change) => {
    const r = rig();
    try {
      const tab = await r.handle.service.openTab({ folderId: r.folder.id, url: 'https://example.com/', createdBy: 's1' });
      const question = r.question();
      const call = r.commands.invoke('browser_navigate', { tabId: 1, url: 'https://other.example/' }, r.caller);
      await question;
      if (change === 'observation') await r.commands.invoke('ui_set_observation', { nodeId: tab.leafId, mode: 'off' }, ui);
      else {
        if (change === 'session') r.moveSession(r.other.id);
        else r.tree.move(tab.leafId, { parentId: r.other.id });
      }
      expect((await call).ok).toBe(false);
      expect(r.resolved).toEqual(['superseded']);
      expect(r.runtime.policy(tab.leafId, 'https://other.example/')).toBe(false);
      expect((await r.commands.invoke('browser_answer_approval', { id: r.posted[0]!.payload.approvalId, answer: 'once' }, ui)).ok).toBe(false);
    } finally { await r.close(); }
  });

  it('ends a waiting call and its timer when the module is disposed', async () => {
    const r = rig();
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      await r.handle.service.openTab({ folderId: r.folder.id, url: 'http://127.0.0.1:1/', createdBy: 's1' });
      const call = r.commands.invoke('browser_computer', { tabId: 1, action: 'wait', duration: 5 }, r.caller, controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount(), 'the call waits on a timer').toBe(1);
      await r.handle.dispose?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount(), 'shutdown ends the wait').toBe(0);
      expect(await call).toMatchObject({ ok: false });
      expect(await r.commands.invoke('browser_tabs_context_mcp', {}, r.caller)).toMatchObject({ ok: false });
    } finally {
      controller.abort();
      await r.close();
      vi.useRealTimers();
    }
  });

  it('moves implicit navigation to the present folder without retaining its empty tab', async () => {
    const r = rig();
    try {
      const question = r.question();
      const call = r.commands.invoke('browser_navigate', { url: 'https://other.example/' }, r.caller);
      await question;
      r.moveSession(r.other.id);
      r.tree.rename(r.folder.id, 'Previous', 'user');
      await r.commands.invoke('browser_answer_approval', { id: r.posted[0]!.payload.approvalId, answer: 'session' }, ui);
      expect((await call).ok).toBe(true);
      expect(r.tree.children(r.folder.id)).toHaveLength(0);
      expect(r.tree.children(r.other.id)).toHaveLength(1);
    } finally { await r.close(); }
  });

  it('records navigation permission only when the load starts', async () => {
    const r = rig();
    try {
      const tab = await r.handle.service.openTab({ folderId: r.folder.id, url: 'about:blank', createdBy: 's1' });
      const question = r.question();
      const controller = new AbortController();
      const call = r.commands.invoke('browser_navigate', { tabId: 1, url: 'https://other.example/' }, r.caller, controller.signal);
      await question;
      const answer = r.commands.invoke('browser_answer_approval', { id: r.posted[0]!.payload.approvalId, answer: 'once' }, ui);
      controller.abort();
      await answer;
      expect((await call).ok).toBe(false);
      expect(r.runtime.policy(tab.leafId, 'https://other.example/')).toBe(false);
      expect(r.runtime.loads).toEqual([]);
    } finally { await r.close(); }
  });

  it.each(['an open tab', 'a new tab that asks', 'a new tab that needs no answer'] as const)('checks permission after the preparation of %s', async (subject) => {
    const newTab = subject !== 'an open tab';
    const asks = subject !== 'a new tab that needs no answer';
    const url = asks ? 'https://other.example/' : 'http://127.0.0.1:1/';
    const r = rig();
    try {
      if (!newTab) await r.handle.service.openTab({ folderId: r.folder.id, url: 'about:blank', createdBy: 's1' });
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => { entered = resolve; });
      const load = r.runtime.load.bind(r.runtime);
      let settled!: Promise<void>;
      vi.spyOn(r.runtime, 'load').mockImplementation((...args) => {
        settled = (async () => {
          entered();
          await new Promise<void>((resolve) => { release = resolve; });
          await load(...args);
        })();
        return settled;
      });
      const question = asks ? r.question() : undefined;
      const call = r.commands.invoke('browser_navigate', { ...(newTab ? {} : { tabId: 1 }), url }, r.caller);
      await question;
      if (asks) await r.commands.invoke('browser_answer_approval', { id: r.posted[0]!.payload.approvalId, answer: 'once' }, ui);
      await ready;
      const tab = r.tree.children(r.folder.id)[0]!;
      if (asks) expect(r.runtime.policy(tab.id, url), 'preparation grants no permission').toBe(false);
      if (newTab) expect(r.runtime.info(tab.id)?.url, 'the view starts empty').toBe('about:blank');
      await r.commands.invoke('browser_stop_agent', { leafId: tab.id }, ui);
      expect((await call).ok, 'Stop finds the call during preparation').toBe(false);
      release();
      await expect(settled, 'the load boundary refuses the ended call').rejects.toThrow();
      expect(r.runtime.loads, 'no late navigation').toEqual([]);
      if (!asks) expect(r.tree.children(r.folder.id), 'no tab is left that would load its address when shown').toEqual([]);
      if (asks) expect(r.runtime.policy(tab.id, url), 'no permission after cancellation').toBe(false);
    } finally { await r.close(); }
  });

  it('opens a Slack address the user allows, whose observation starts off, and leaves no dead tab', async () => {
    const r = rig();
    try {
      const url = 'https://app.slack.com/client/T0000001/C0000001';
      const load = r.runtime.load.bind(r.runtime);
      r.runtime.load = async (leafId, address, before) => {
        await load(leafId, address, before);
        r.runtime.fire({ type: 'navigated', leafId, url: address, title: 'Slack' });
      };
      const question = r.question();
      const call = r.commands.invoke('browser_navigate', { url }, r.caller);
      await question;
      await r.commands.invoke('browser_answer_approval', { id: r.posted[0]!.payload.approvalId, answer: 'session' }, ui);
      expect(await call, 'the answer').toEqual({ ok: true, value: `Opened ${url} in new tab 2 (slack).` });
      expect(r.runtime.loads, 'the address loads').toEqual([url]);
      const read = await r.commands.invoke('browser_get_page_text', { tabId: 2 }, r.caller);
      expect(read, 'its content stays closed').toMatchObject({ ok: false, error: { message: expect.stringContaining('slack tabs do not give page content') } });
    } finally { await r.close(); }
  });

  it.each(['its page is there', 'its load fails'] as const)('answers for a new tab when %s, keeps the tab, and listens to the page no longer than the load', async (end) => {
    const r = rig();
    try {
      let fail!: (error: Error) => void;
      let loading!: (leafId: string) => void;
      const load = new Promise<string>((resolve) => { loading = resolve; });
      r.runtime.load = (leafId, _url, before) => {
        before?.();
        loading(leafId);
        return new Promise<void>((_resolve, reject) => (fail = reject));
      };
      const listeners = r.runtime.listeners.size;
      let answered = false;
      const answer = r.commands.invoke('browser_navigate', { url: 'http://127.0.0.1:1/' }, r.caller).finally(() => (answered = true));
      const leafId = await load;
      const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
      const page = { url: 'http://127.0.0.1:1/', title: 'Page' };
      r.runtime.fire({ type: 'navigated', leafId: 'another tab', ...page });
      r.runtime.fire({ type: 'title', leafId, title: 'Page' });
      await settle();
      expect(answered, 'the address of the tab is not the opened one yet').toBe(false);
      if (end === 'its page is there') r.runtime.fire({ type: 'navigated', leafId, ...page });
      else fail(new Error('could not load'));
      expect(await answer, 'the answer').toEqual({ ok: true, value: 'Opened http://127.0.0.1:1/ in new tab 1.' });
      fail(new Error('could not load'));
      await settle();
      expect(r.tree.children(r.folder.id), 'the tab stays').toHaveLength(1);
      expect(r.runtime.listeners.size, 'the listener of the load is gone').toBe(listeners);
    } finally { await r.close(); }
  });

  it('tells the agent that the address it opened in a new tab is a download, which the tab does not load again', async () => {
    const r = rig();
    try {
      r.runtime.load = async (_leafId, _url, before) => {
        before?.();
        throw new DownloadBlocked();
      };
      expect(await r.commands.invoke('browser_navigate', { url: 'http://127.0.0.1:1/file.zip' }, r.caller), 'the answer').toMatchObject({ ok: false, error: { message: expect.stringContaining('download blocked') } });
      const [tab] = r.tree.children(r.folder.id);
      expect(r.runtime.states(tab!.id)?.url, 'the address that the tab keeps').toBe('about:blank');
    } finally { await r.close(); }
  });

  it.each([
    ['clicks', { name: 'computer', input: { tabId: 1, action: 'left_click', coordinate: [1, 1] } }],
    ['goes back', { name: 'navigate', input: { tabId: 1, url: 'back' } }],
  ])('marks a tab as driven by an agent that %s, and not one that it reads', async (_what, action) => {
    const r = rig();
    try {
      const tab = await r.handle.service.openTab({ folderId: r.folder.id, url: 'http://127.0.0.1:1/', createdBy: 'user' });
      expect((await r.commands.invoke('browser_get_page_text', { tabId: 1 }, r.caller)).ok, 'the read').toBe(true);
      expect(r.runtime.driven.has(tab.leafId), 'after a read').toBe(false);
      expect((await r.commands.invoke('browser_browser_batch', { actions: [action] }, r.caller)).ok, 'the action').toBe(true);
      expect(r.runtime.driven.has(tab.leafId), 'after the action').toBe(true);
    } finally { await r.close(); }
  });

  it('keeps the download guard through a batch wait', async () => {
    vi.useFakeTimers();
    const r = rig();
    try {
      const tab = await r.handle.service.openTab({ folderId: r.folder.id, url: 'http://127.0.0.1:1/', createdBy: 'user' });
      const call = r.commands.invoke('browser_browser_batch', { actions: [
        { name: 'computer', input: { tabId: 1, action: 'left_click', coordinate: [1, 1] } },
        { name: 'computer', input: { tabId: 1, action: 'wait', duration: 10 } },
      ] }, r.caller);
      await vi.advanceTimersByTimeAsync(5000);
      expect(r.runtime.acting(tab.leafId)).toBe(true);
      expect(r.runtime.policy(tab.leafId, 'https://other.example/')).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect((await call).ok).toBe(true);
      expect(r.runtime.acting(tab.leafId)).toBe(false);
    } finally { await r.close(); vi.useRealTimers(); }
  });

  it('uses the supplied present folder and refuses a session without one', async () => {
    const r = rig();
    try {
      await r.handle.service.openTab({ folderId: r.other.id, url: 'http://127.0.0.1:1/', createdBy: 'user' });
      r.moveSession(r.other.id);
      const moved = await r.commands.invoke('browser_read_page', { tabId: 1 }, r.caller);
      expect(moved.ok).toBe(true);
      r.moveSession(undefined);
      expect((await r.commands.invoke('browser_tabs_context_mcp', {}, r.caller)).ok).toBe(false);
    } finally { await r.close(); }
  });
});
