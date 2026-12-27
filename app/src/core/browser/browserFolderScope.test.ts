import { folderOf } from '../commands/presentCaller';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Caller } from '../commands/types';
import { InMemoryTreeService, type FolderNode } from '../tree/index';
import { BrowserTools, type ApprovalAnswer } from './BrowserTools';
import { FakeCdp, PATTERN_WORKER, sampleDescribeNode, samplePageTree } from './fakeCdp';
import { InMemoryObservationService } from './InMemoryObservationService';
import { PageSession } from './PageSession';
import type { TabInfo, TabRuntime } from './runtime';
import { SiteGrants } from './siteTable';
import { serviceForHost } from './services';
import { MemoryTabStore, TabCatalog } from './TabCatalog';
import type { BrowserToolName } from './toolSchemas';

/** A call of an agent on a tab of its folder, while the user moves the tab to another folder. */

const PAGE_TEXT = 'balance of the other folder';

interface World {
  readonly tree: InMemoryTreeService;
  readonly mine: FolderNode;
  readonly theirs: FolderNode;
  readonly tools: BrowserTools;
  readonly observation: InMemoryObservationService;
  readonly grants: SiteGrants;
  readonly loads: string[];
  readonly blocked: { origin: string }[];
  readonly sent: () => string[];
  /** Runs once, at the next wait of the kind. */
  readonly during: { question?: (() => void) | undefined; facts?: (() => void) | undefined; page?: (() => void) | undefined; load?: (() => void) | undefined; content?: (() => void) | undefined; shot?: (() => void) | undefined };
  answer: ApprovalAnswer;
  readonly agent: Caller;
  addTab(folder: FolderNode, url: string, createdBy?: string): { leafId: string; tabId: number };
}

function world(): World {
  let next = 0;
  const tree = new InMemoryTreeService(() => `n${++next}`);
  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine' });
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: mine.id, surfaceType: 'claude-session', surfaceId: 's1' });
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Theirs' });
  const catalog = new TabCatalog(new MemoryTabStore());
  const observation = new InMemoryObservationService();
  const grants = new SiteGrants();
  const infos = new Map<string, TabInfo>();
  const cdps: FakeCdp[] = [];
  const loads: string[] = [];
  const blocked: { origin: string }[] = [];
  const during: World['during'] = {};
  const once = (key: keyof World['during']) => {
    const run = during[key];
    during[key] = undefined;
    run?.();
  };
  const runtime: TabRuntime = {
    ensure: () => undefined,
    info: (leafId) => infos.get(leafId),
    detach: () => undefined,
    destroy: () => undefined,
    history: () => undefined,
    load: async (leafId, url, beforeLoad) => {
      beforeLoad?.();
      loads.push(url);
      infos.set(leafId, { ...infos.get(leafId)!, url, title: PAGE_TEXT });
      once('load');
    },
    page: async (leafId) => {
      const cdp = new FakeCdp()
        .on('Page.getFrameTree', { frameTree: { frame: { id: `frame-${leafId}` } } })
        .on('Page.createIsolatedWorld', { executionContextId: 7 })
        .on('Runtime.evaluate', (params: Record<string, unknown>) => {
          const expression = String(params['expression']);
          if (params['contextId'] === 7) {
            if (expression.includes('JSON.stringify([...found])')) return { result: { value: '[]' } };
            once('facts');
            return { result: { type: 'boolean', value: false } };
          }
          if (expression === 'location.href') return { result: { value: infos.get(leafId)?.url } };
          if (expression.includes('querySelectorAll')) return { result: { value: '[]' } };
          if (expression.includes('document.body.innerText')) once('content');
          return { result: { value: PAGE_TEXT } };
        })
        .on('Accessibility.getFullAXTree', samplePageTree())
        .on('DOM.describeNode', sampleDescribeNode)
        .on('DOM.getContentQuads', { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] })
        .on('Page.getLayoutMetrics', { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } })
        .on('Page.captureScreenshot', () => { once('shot'); return { data: 'cG5n' }; });
      cdps.push(cdp);
      const page = new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
      await page.attach();
      once('page');
      return page;
    },
  };
  const addTab = (folder: FolderNode, url: string, createdBy = 'user') => {
    const surfaceId = `surface-${++next}`;
    const service = serviceForHost(new URL(url).hostname) ?? 'web';
    const leaf = tree.createLeaf({ titleSource: 'user', title: url, parentId: folder.id, surfaceType: 'browser-tab', surfaceId });
    const record = catalog.add({ leafId: leaf.id, surfaceId, service, url, title: 'T', observe: 'on-demand', createdBy });
    observation.register(surfaceId, service);
    infos.set(leaf.id, { url, title: `Title of ${url}`, loading: false, canGoBack: false, canGoForward: false, crashed: false });
    return { leafId: leaf.id, tabId: record.state.tabNumber };
  };
  const w: World = {
    tree, mine, theirs, observation, grants, loads, during, addTab, blocked,
    answer: 'once',
    agent: { kind: 'mcp', sessionId: 's1', folderId: mine.id },
    sent: () => cdps.flatMap((cdp) => cdp.calls.map((call) => call.method)),
    tools: new BrowserTools({ denied: () => false,
      tree, catalog, observation, runtime, grants,
      folderOf: (id) => folderOf(tree, id),
      approve: async () => {
        once('question');
        return w.answer;
      },
      allowlisted: () => false,
      blocked: () => blocked,
      open: async ({ folderId, url, createdBy }) => ({ leafId: addTab(tree.get(folderId) as FolderNode, url, createdBy).leafId }),
    }),
  };
  return w;
}

let w: World;
beforeEach(() => {
  w = world();
});
const leaves = (tab: { leafId: string }) => () => void w.tree.move(tab.leafId, { parentId: w.theirs.id });
const outcome = (tool: BrowserToolName, input: object, caller: Caller = w.agent): Promise<string> =>
  w.tools.call(tool, input, caller).then((result) => typeof result === 'string' ? result : JSON.stringify(result), (error: { code?: string; message: string }) => `${error.code}: ${error.message}`);
const ACTS = ['Input.dispatchMouseEvent', 'Input.insertText'];

describe('a tab that leaves the folder while the user answers', () => {
  it.each([
    ['a click', 'computer', { action: 'left_click', coordinate: [1, 1] }],
    ['typed text', 'computer', { action: 'type', text: 'hello' }],
    ['a script', 'javascript_tool', { action: 'javascript_exec', text: '1' }],
  ] as const)('is not touched by %s that the user allowed for it before the move', async (_what, tool, input) => {
    const tab = w.addTab(w.mine, 'https://example.com/');
    w.during.question = leaves(tab);
    w.answer = 'session';
    expect(await outcome(tool, { tabId: tab.tabId, ...input }), 'the answer names the tab like an unknown one').toBe(`not_found: No tab with id ${tab.tabId} in your folder`);
    expect(w.sent().filter((method) => ACTS.includes(method)), 'nothing was clicked or typed').toEqual([]);
    expect(w.grants.decide({ service: 'web', sessionId: 's1', origin: 'https://example.com', tool: 'computer' }), 'the answer for the session leaves no grant').toBe('ask');
  });

  it('does not load the address that the agent asked for', async () => {
    const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
    w.during.question = leaves(tab);
    expect(await outcome('navigate', { tabId: tab.tabId, url: 'https://example.com/' }), 'the answer').toBe(`not_found: No tab with id ${tab.tabId} in your folder`);
    expect(w.loads, 'the addresses loaded').toEqual([]);
  });

  it('is clicked when it stays in the folder', async () => {
    const tab = w.addTab(w.mine, 'https://example.com/');
    expect(await outcome('computer', { tabId: tab.tabId, action: 'left_click', coordinate: [1, 1] }), 'the answer').not.toContain('not_found');
    expect(w.sent(), 'the mouse events').toContain('Input.dispatchMouseEvent');
  });
});

describe('a tab that leaves the folder while its page answers', () => {
  it.each([
    ['get_page_text', {}],
    ['read_page', {}],
    ['find', { query: 'Save' }],
    ['read_console_messages', {}],
    ['read_network_requests', {}],
    ['computer', { action: 'screenshot' }],
    ['computer', { action: 'left_click', coordinate: [1, 1] }],
  ] as const)('gives %s %j nothing of the page', async (tool, input) => {
    const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
    expect(await outcome(tool, { tabId: tab.tabId, ...input }), 'the same call while the tab stays').not.toContain('not_found');
    const actsBefore = w.sent().filter((method) => ACTS.includes(method)).length;
    w.during.page = leaves(tab);
    expect(await outcome(tool, { tabId: tab.tabId, ...input }), 'the answer').toBe(`not_found: No tab with id ${tab.tabId} in your folder`);
    expect(w.sent().filter((method) => ACTS.includes(method)).length, 'the mouse events after the move').toBe(actsBefore);
  });

  it.each([
    ['left the folder', (tab: { leafId: string }): void => leaves(tab)(), 'not_found: '],
    ['went dark', (tab: { leafId: string }): void => void w.observation.setMode((w.tree.get(tab.leafId) as { surfaceId: string }).surfaceId, 'off', { kind: 'ui' }), 'failed: observation is off'],
  ] as const)('raises no question to the user when it %s while the app looked for a filled password field', async (_how, change, refusal) => {
    const tab = w.addTab(w.mine, 'https://example.com/');
    let asked = 0;
    w.during.question = () => void (asked += 1);
    w.during.facts = () => change(tab);
    expect(await outcome('computer', { tabId: tab.tabId, action: 'left_click', coordinate: [1, 1] }), 'the answer').toContain(refusal);
    expect(w.during.facts, 'the app looked at the page before the question').toBeUndefined();
    expect(asked, 'questions to the user').toBe(0);
  });

  it('returns no script result and no title of a page that loaded after the move', async () => {
    const scripted = w.addTab(w.mine, 'http://127.0.0.1:1/');
    w.during.page = leaves(scripted);
    expect(await outcome('javascript_tool', { tabId: scripted.tabId, action: 'javascript_exec', text: '1' }), 'the script').not.toContain(PAGE_TEXT);
    const loading = w.addTab(w.mine, 'http://127.0.0.1:1/');
    w.during.load = leaves(loading);
    expect(await outcome('navigate', { tabId: loading.tabId, url: 'http://127.0.0.1:2/' }), 'the navigation').toBe(`not_found: No tab with id ${loading.tabId} in your folder`);
  });

  it('is not highlighted', async () => {
    const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
    w.during.page = leaves(tab);
    await expect(w.tools.highlight({ nodeId: tab.leafId, rect: { x: 0, y: 0, width: 5, height: 5 } }, w.agent), 'the highlight').rejects.toMatchObject({ code: 'not_found' });
    expect(w.sent().filter((method) => method.startsWith('Overlay.highlight')), 'the overlay').toEqual([]);
  });

  it('gives no text once the user switched its observation off, and stays readable for the user', async () => {
    const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
    const surfaceId = (w.tree.get(tab.leafId) as { surfaceId: string }).surfaceId;
    w.during.page = () => w.observation.setMode(surfaceId, 'off', { kind: 'ui' });
    expect(await outcome('get_page_text', { tabId: tab.tabId }), 'the agent').toBe('failed: observation is off for this tab; the user can switch it on');
    expect(await outcome('get_page_text', { tabId: tab.tabId }, { kind: 'ui' }), 'the user').toContain(PAGE_TEXT);
  });
});

describe('the tabs an agent finds and opens', () => {
  it('summarises, batches and reuses tabs of its folder only', async () => {
    const foreign = w.addTab(w.theirs, 'http://127.0.0.1:9/private', 's1');
    expect(await w.tools.observe({ kind: 'summary' }, w.agent), 'the summary without a tab in the folder').toBe('No observable surfaces in your folder.');
    expect(await outcome('browser_batch', { actions: [{ name: 'get_page_text', input: { tabId: foreign.tabId } }] }), 'an item of a batch').toContain(`No tab with id ${foreign.tabId} in your folder`);
    expect(await outcome('navigate', { url: 'http://127.0.0.1:2/' }), 'without a tab id it opens a tab of its own').toContain('in new tab');
    expect(w.loads, 'the tab that the session opened in the other folder is not loaded').toEqual([]);
    const own = await w.tools.observe({ kind: 'summary' }, w.agent);
    expect(own, 'the summary').not.toContain('127.0.0.1:9');
    expect(String(own).match(/- node /g)?.length, 'the surfaces of the summary').toBe(1);
  });

  it('lists and closes tabs of its folder only', async () => {
    const foreign = w.addTab(w.theirs, 'http://127.0.0.1:9/private', 's1');
    expect(await outcome('tabs_context_mcp', {}), 'the list without a tab in the folder').toContain('No tabs in your folder');
    const own = w.addTab(w.mine, 'http://127.0.0.1:1/', 's1');
    const listed = await outcome('tabs_context_mcp', {});
    expect([listed.includes(own.leafId), listed.includes(foreign.leafId), listed.includes('127.0.0.1:9')], 'the own tab, the foreign tab and its address in the list').toEqual([true, false, false]);
    expect(await outcome('tabs_close_mcp', { tabId: foreign.tabId }), 'a close elsewhere').toBe(`not_found: No tab with id ${foreign.tabId} in your folder`);
    expect(w.tree.get(foreign.leafId), 'the foreign tab').toBeDefined();
    expect(await outcome('tabs_close_mcp', { tabId: own.tabId }), 'a close of the own tab').toContain('Closed tab');
  });

  it('opens a link of another service beside its own tab, not in a tab of that service elsewhere', async () => {
    const foreign = w.addTab(w.theirs, 'https://github.com/private/repo', 's1');
    const own = w.addTab(w.mine, 'https://example.com/', 's1');
    expect(await outcome('navigate', { tabId: own.tabId, url: 'https://github.com/acme/app' }), 'the answer').toMatch(/in new tab \d+ \(github\)/);
    expect(w.loads, 'no tab takes the address').toEqual([]);
    expect(w.tree.list().filter((node) => node.kind === 'leaf' && node.parentId === w.theirs.id).map((node) => node.id), 'the tabs of the other folder').toEqual([foreign.leafId]);
  });

  it('answers an unknown node and a node elsewhere by the documented codes, for one surface and for a highlight', async () => {
    const foreign = w.addTab(w.theirs, 'http://127.0.0.1:9/private');
    for (const kind of ['summary', 'text', 'tree', 'screenshot'] as const) {
      await expect(w.tools.observe({ nodeId: foreign.leafId, kind }, w.agent), `${kind} of a tab elsewhere`).rejects.toMatchObject({ code: 'out_of_scope', message: expect.not.stringContaining('127.0.0.1') });
      await expect(w.tools.observe({ nodeId: 'gone', kind }, w.agent), `${kind} of an unknown node`).rejects.toMatchObject({ code: 'not_found' });
    }
    await expect(w.tools.highlight({ nodeId: foreign.leafId }, w.agent), 'a highlight elsewhere').rejects.toMatchObject({ code: 'out_of_scope' });
    await expect(w.tools.highlight({ nodeId: 'gone' }, w.agent), 'a highlight of an unknown node').rejects.toMatchObject({ code: 'not_found' });
    expect(w.observation.log(), 'the access log holds no entry of the other folder').toEqual([]);
  });
});

it('refuses a blocked navigation before loading it', async () => {
  const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
  w.blocked.push({ origin: 'http://127.0.0.1:2' });
  expect(await outcome('navigate', { tabId: tab.tabId, url: 'http://127.0.0.1:2/' })).toContain('blocked');
  expect(w.loads).toEqual([]);
});

it('reports navigation without the title or address after observation turns off', async () => {
  const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
  w.during.load = () => {
    w.blocked.push({ origin: 'http://127.0.0.1:2' });
    w.tools.recheckCalls();
  };
  expect(await outcome('navigate', { tabId: tab.tabId, url: 'http://127.0.0.1:2/' })).toBe(`Navigated tab ${tab.tabId}; observation is off for the page`);
});

it('refuses page text after the calling session moves to the top level', async () => {
  const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
  w.during.page = () => w.tree.move(w.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 's1')!.id, { parentId: null });
  expect(await outcome('get_page_text', { tabId: tab.tabId })).toContain('out_of_scope: the session has no folder');
});

it.each(['text', 'screenshot'] as const)('withholds %s when its response arrives after the tab moves', async (kind) => {
  const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
  w.during[kind === 'text' ? 'content' : 'shot'] = leaves(tab);
  expect(await (kind === 'text' ? outcome('get_page_text', { tabId: tab.tabId }) : outcome('computer', { action: 'screenshot', tabId: tab.tabId }))).toBe(`not_found: No tab with id ${tab.tabId} in your folder`);
});

it('checks Chrome opening after an answer without a tree event subscription', async () => {
  const tab = w.addTab(w.mine, 'https://example.com/');
  w.during.question = leaves(tab);
  const opened: string[] = [];
  await expect(w.tools.openInChrome(tab.leafId, async (url) => { opened.push(url); }, w.agent)).rejects.toMatchObject({ code: 'not_found' });
  expect(opened).toEqual([]);
});

it('checks place after a completed navigation whose observation turns off', async () => {
  const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
  w.during.load = () => { leaves(tab)(); w.blocked.push({ origin: 'http://127.0.0.1:2' }); };
  expect(await outcome('navigate', { tabId: tab.tabId, url: 'http://127.0.0.1:2/' })).toBe(`not_found: No tab with id ${tab.tabId} in your folder`);
});

it.each([true, false])('redacts a failed navigation with observation off: %s', async (off) => {
  const tab = w.addTab(w.mine, 'http://127.0.0.1:1/');
  w.during.load = () => {
    if (off) w.blocked.push({ origin: 'http://127.0.0.1:2' });
    throw new Error('Failed to load https://example.test/private?code=hidden-value');
  };
  const result = await outcome('navigate', { tabId: tab.tabId, url: 'http://127.0.0.1:2/' });
  expect(result).not.toContain('hidden-value');
  if (off) expect(result).toBe('failed: the page could not be loaded');
  else expect(result).toContain('https://example.test/private');
});
