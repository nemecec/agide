import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { TabEvent, TabInfo } from '../../core/browser/runtime';
import type { BrowserTabState } from '../../core/browser/types';
import { CommandRegistry, type Caller } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import type { SessionEvent } from '../../core/session/types';
import { LaunchContributors } from '../../core/session/index';
import { openStore } from '../../core/store/index';
import { InMemoryTreeService } from '../../core/tree/index';
import { init } from './browser';

/** What the browser module gives an agent of the tabs outside its folder. No page, no Chrome and no process: the opener is a list. */

const chrome = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock('../browser/openInChrome', () => ({
  openInChrome: async (url: string) => {
    chrome.opened.push(url);
    return { opened: 'chrome' };
  },
}));

const PRIVATE_URL = 'https://private.example.org/salaries';

/** The parts of the views that the module touches in these tests; a call of any other part fails the test. */
function fakeViews() {
  const infos = new Map<string, TabInfo>();
  let listener: (event: TabEvent) => void = () => undefined;
  let requestPolicy: (leafId: string, url: string) => boolean = () => true;
  const views = {
    info: (leafId: string) => infos.get(leafId),
    ensure: (leafId: string, state: BrowserTabState) => void infos.set(leafId, { url: state.url, title: `Title of ${state.url}`, loading: false, canGoBack: false, canGoForward: false, crashed: false }),
    destroy: () => undefined,
    detach: () => undefined,
    load: async () => undefined,
    onEvent: (next: typeof listener) => ((listener = next), () => undefined),
    setStateSource: () => undefined,
    setActingProbe: () => undefined,
    setRequestPolicy: (next: typeof requestPolicy) => { requestPolicy = next; },
    setLive: () => undefined,
    extensionFrames: () => 0,
  };
  return { views: new Proxy(views, { get: (target, key) => (key in target ? target[key as keyof typeof target] : () => undefined) }), fire: (event: TabEvent) => listener(event), requestAllowed: (leafId: string, url: string) => requestPolicy(leafId, url) };
}

async function start(deny: string[] = []) {
  const dataDir = mkdtempSync(join(tmpdir(), 'browser-scope-'));
  const db = openStore(':memory:');
  onTestFinished(() => {
    db.close();
    removeTrees(dataDir);
  });
  const tree = new InMemoryTreeService();
  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine' });
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Theirs' });
  const commands = new CommandRegistry();
  const launch = new LaunchContributors();
  const events = createAppEventBus();
  const asked: string[] = [];
  const folders = new Map([['agent', mine.id], ['other', theirs.id]]);
  const { views, fire, requestAllowed } = fakeViews();
  let sessionListener: (event: SessionEvent) => void = () => {};
  const writes: string[] = [];
  const handle = init({ events, commands, db, dataDir, browserViews: views } as never, {
    tree,
    mcp: { configFor: () => ({ mcpServers: {} }) },
    sessions: { get: (id: string) => (folders.has(id) ? { id, folderId: folders.get(id) } : undefined), list: () => [], subscribe: (listener: typeof sessionListener) => { sessionListener = listener; return () => {}; } },
    folderOf: (id: string) => folders.get(id),
    profile: { settings: () => ({ isolation: { provider: 'srt' } }) },
    permissions: { settings: () => ({ network: { allow: ['allowed.example', 'blocked.example'], deny } }) },
    registry: { isAssistantSession: () => false },
    inbox: { post: (item: { payload: { approvalId: string } }) => void asked.push(item.payload.approvalId), resolveByDedupeKey: () => undefined, subscribe: () => () => undefined },
    launch,
  } as never);
  onTestFinished(() => handle.dispose?.());
  const open = async (folderId: string, url: string) => (await handle.service.openTab({ folderId, url, createdBy: 'user' })).leafId;
  const agent: Caller = { kind: 'mcp', sessionId: 'agent', folderId: mine.id };
  const inChrome = (nodeId: string) => commands.invoke('browser_open_in_chrome', { nodeId }, agent);
  /** Waits for the question of the call, runs the step, and allows it once. */
  const allow = async (before?: () => unknown) => {
    const id = await vi.waitFor(() => asked.at(-1) ?? expect.unreachable('no question to the user'));
    await before?.();
    const answer = await commands.invoke('browser_answer_approval', { id, answer: 'once' }, { kind: 'ui' });
    expect(answer, 'the answer of the user').toMatchObject({ ok: before === undefined });
    asked.splice(0);
  };
  const digests = new Map<string, string>();
  const contribute = (sessionId: string) =>
    launch.list()[0]!.contribute({
      session: { id: sessionId, folderId: folders.get(sessionId) },
      mcpUrl: 'http://127.0.0.1:1/mcp/x',
      writeSessionFile: async (_name: string, content: string) => (writes.push(sessionId), digests.set(sessionId, content), join(dataDir, `${sessionId}.json`)),
    } as never);
  return { tree, commands, handle, mine, theirs, open, inChrome, allow, asked, fire, contribute, digests, writes, requestAllowed, emitSession: (event: SessionEvent) => sessionListener(event) };
}

beforeEach(() => void chrome.opened.splice(0));

it('opens a tab of the folder in Chrome after the user allows it', async () => {
  const m = await start();
  const own = await m.open(m.mine.id, 'https://example.com/a');
  const call = m.inChrome(own);
  await m.allow();
  expect(await call, 'the answer').toMatchObject({ ok: true, value: { opened: 'chrome' } });
  expect(chrome.opened, 'the page opened').toEqual(['https://example.com/a']);
});

it('refuses a tab elsewhere and an unknown node before the user is asked, and names no page of them', async () => {
  const m = await start();
  const foreign = await m.open(m.theirs.id, PRIVATE_URL);
  const refused = await m.inChrome(foreign);
  expect(refused, 'a tab of another folder').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  expect(JSON.stringify(refused), 'the refusal').not.toContain('private.example.org');
  expect(await m.inChrome('gone'), 'an unknown node').toMatchObject({ ok: false, error: { code: 'not_found' } });
  expect([m.asked, chrome.opened], 'questions and opened pages').toEqual([[], []]);
});

it('gives nothing of a tab whose observation is off: no address in the refusal, no question', async () => {
  const m = await start();
  const own = await m.open(m.mine.id, PRIVATE_URL);
  expect(await m.commands.invoke('ui_set_observation', { nodeId: own, mode: 'off' }, { kind: 'ui' }), 'the user switches it off').toMatchObject({ ok: true });
  const refused = await m.inChrome(own);
  expect(refused, 'the agent').toMatchObject({ ok: false, error: { code: 'failed', message: 'observation is off for this tab; the user can switch it on' } });
  expect([m.asked, chrome.opened], 'questions and opened pages').toEqual([[], []]);
  expect(await m.commands.invoke('browser_open_in_chrome', { nodeId: own }, { kind: 'ui' }), 'the user opens it').toMatchObject({ ok: true });
});

it('opens nothing when the tab left the folder or went dark while the user was asked', async () => {
  const m = await start();
  const moved = await m.open(m.mine.id, PRIVATE_URL);
  const movedCall = m.inChrome(moved);
  await m.allow(() => m.tree.move(moved, { parentId: m.theirs.id }));
  expect(await movedCall, 'a tab that moved').toMatchObject({ ok: false, error: { code: 'not_found' } });
  const dark = await m.open(m.mine.id, PRIVATE_URL);
  const darkCall = m.inChrome(dark);
  await m.allow(() => m.commands.invoke('ui_set_observation', { nodeId: dark, mode: 'off' }, { kind: 'ui' }));
  expect(await darkCall, 'a tab that the user switched off').toMatchObject({ ok: false, error: { code: 'failed' } });
  expect(chrome.opened, 'opened pages').toEqual([]);
});

it('writes the tabs of the own folder into the digest of a session, and no digest for a change elsewhere', async () => {
  const m = await start();
  await m.contribute('agent');
  await m.contribute('other');
  const own = await m.open(m.mine.id, 'https://example.com/a');
  const foreign = await m.open(m.theirs.id, PRIVATE_URL);
  m.digests.clear();
  m.fire({ type: 'navigated', leafId: foreign, url: PRIVATE_URL, title: 'Salaries' });
  await vi.waitFor(() => expect(m.digests.get('other'), 'the digest of the session beside the tab').toContain('navigated'));
  expect(m.digests.has('agent'), 'a digest written for the session elsewhere').toBe(false);
  m.fire({ type: 'navigated', leafId: own, url: 'https://example.com/a', title: 'A' });
  await vi.waitFor(() => expect(m.digests.get('agent'), 'the digest after a change of an own tab').toContain('navigated'));
  expect(m.digests.get('agent'), 'the digest of the agent').not.toMatch(/private\.example\.org|Salaries/);
  expect(m.digests.get('other'), 'the digest of the other session').not.toContain('example.com/a');
});

it('leaves a tab elsewhere out of the digest while the user looks at it, and a changed tab once it left the folder', async () => {
  const m = await start();
  await m.contribute('agent');
  const own = await m.open(m.mine.id, 'https://example.com/a');
  const leaving = await m.open(m.mine.id, 'https://leaving.example.org/');
  const foreign = await m.open(m.theirs.id, PRIVATE_URL);
  m.fire({ type: 'focus', leafId: foreign, focused: true });
  m.fire({ type: 'navigated', leafId: leaving, url: 'https://leaving.example.org/', title: 'Leaving' });
  await vi.waitFor(() => expect(m.digests.get('agent'), 'the digest while the tab lies in the folder').toContain('leaving.example.org'));
  m.tree.move(leaving, { parentId: m.theirs.id });
  m.fire({ type: 'navigated', leafId: own, url: 'https://example.com/a', title: 'A' });
  await vi.waitFor(() => expect(m.digests.get('agent'), 'the digest after the move').toContain('example.com/a'));
  expect(m.digests.get('agent'), 'the digest after the move').not.toMatch(/leaving|private\.example\.org/);
});

it('has no tool for the browser commands of the user', async () => {
  const m = await start();
  const own = await m.open(m.mine.id, 'https://example.com/a');
  for (const [id, input] of [
    ['ui_set_observation', { nodeId: own, mode: 'live' }],
    ['browser_answer_approval', { id: 'x', answer: 'once' }],
    ['browser_tab_state', { leafId: own }],
    ['browser_nav', { leafId: own, action: 'reload' }],
    ['browser_new_tab', { folderId: m.mine.id }],
    ['browser_access_log', { leafId: own }],
    ['browser_stop_agent', { leafId: own }],
    ['browser_clear_site_data', { service: 'web' }],
    ['browser_devtools', { leafId: own }],
  ] as const) expect(await m.commands.invoke(id, input, { kind: 'mcp', sessionId: 'agent', folderId: m.mine.id }), id).toMatchObject({ ok: false, error: { code: 'not_found', message: `no command ${id}` } });
});


it('keeps changes for resume without writing through an ended session', async () => {
  const m = await start();
  const own = await m.open(m.mine.id, 'https://example.com/a');
  await m.contribute('agent');
  await Promise.resolve();
  m.fire({ type: 'navigated', leafId: own, url: 'https://example.com/a', title: 'Before exit' });
  await new Promise(resolve => setTimeout(resolve, 0));
  m.emitSession({ type: 'session.exited', session: { id: 'agent' }, exitCode: 0, signal: null } as SessionEvent);
  const before = m.writes.length;
  m.fire({ type: 'crashed', leafId: own });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(m.writes.length).toBe(before);
  await m.contribute('agent');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(m.digests.get('agent')).toContain('navigated');
  expect(m.digests.get('agent')).toContain('crashed');
});


it('refuses denied hosts without asking for an approval', async () => {
  const m = await start(['blocked.example']);
  const result = await m.commands.invoke('browser_navigate', { url: 'https://blocked.example/private' }, { kind: 'mcp', sessionId: 'agent', folderId: m.mine.id });
  expect(result).toMatchObject({ ok: false });
  expect(m.asked).toEqual([]);
});


it('records page changes after a prompt consumes the previous digest', async () => {
  const m = await start();
  const own = await m.open(m.mine.id, 'https://example.com/a');
  await m.contribute('agent');
  m.emitSession({ type: 'session.hook', sessionId: 'agent', hookEvent: 'UserPromptSubmit', payload: {} });
  m.fire({ type: 'crashed', leafId: own });
  await vi.waitFor(() => expect(m.digests.get('agent')).toContain('crashed'));
});


it('applies host denials to requests of an agent tab while allowing loopback', async () => {
  const m = await start(['blocked.example', '127.0.0.1']);
  const { leafId } = await m.handle.service.openTab({ folderId: m.mine.id, url: 'https://allowed.example/', createdBy: 'agent' });
  expect(m.requestAllowed(leafId, 'https://allowed.example/path')).toBe(true);
  expect(m.requestAllowed(leafId, 'https://blocked.example/path')).toBe(false);
  expect(m.requestAllowed(leafId, 'http://127.0.0.1:8080/path')).toBe(true);
});
