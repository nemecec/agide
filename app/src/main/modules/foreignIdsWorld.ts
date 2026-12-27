import { databaseRows } from './foreignState';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { vi } from 'vitest';
import { FakeCdp, PATTERN_WORKER, sampleDescribeNode, samplePageTree } from '../../core/browser/fakeCdp';
import { PageSession } from '../../core/browser/PageSession';
import type { TabInfo } from '../../core/browser/runtime';
import type { BrowserTabState } from '../../core/browser/types';
import { CommandRegistry, type Caller, type CommandResult, type ToolSet } from '../../core/commands/index';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { captureFixture, changesetRecord, policySnapshot } from '../../core/review/fakes/fixtures';
import type { McpGrant } from '../../core/mcp/index';
import { openStore } from '../../core/store/index';
import type { BrowserViews } from '../browser/views';
import { initModules } from '../modules';
import { effects, endTerminals, ids, NEUTRAL, nextId } from './foreignIdsFakes';

/** The world of `foreignIds.test.ts`: the module graph of the app with two sibling folders that hold one of everything. */

/** Every id made while a folder is filled starts with the prefix of the folder; every title, path and text holds its word. */
export const OWN = { prefix: 'a0a0a0a0', word: 'near-word' } as const;
export const FOREIGN = { prefix: 'b0b0b0b0', word: 'far-word' } as const;
/** The word in the title of the folder that holds both. An agent reads the id of that folder in its tree, and never the title. */
export const ABOVE = 'above-word';

/** Browser pages without Electron: each shows its URL and title, and every use is an effect. */
class RecordingViews implements BrowserViews {
  private readonly infos = new Map<string, TabInfo>();
  private readonly pages = new Map<string, Promise<PageSession>>();
  private readonly used = (leafId: string, what: string): void => void effects.push({ subject: leafId, what });
  closing(): boolean {
    return false;
  }
  ensure(leafId: string, state: BrowserTabState): void {
    if (!this.infos.has(leafId)) this.infos.set(leafId, { url: state.url, title: state.title, loading: false, canGoBack: true, canGoForward: true, crashed: false });
  }
  info(leafId: string): TabInfo | undefined {
    return this.infos.get(leafId);
  }
  page(leafId: string): Promise<PageSession> {
    this.used(leafId, 'page');
    const known = this.pages.get(leafId);
    if (known) return known;
    const shown = this.infos.get(leafId);
    const cdp = new FakeCdp()
      .on('Page.getFrameTree', { frameTree: { frame: { id: `frame-${leafId}` } } })
      .on('Page.createIsolatedWorld', { executionContextId: 77 })
      .on('Runtime.evaluate', (params: Record<string, unknown>) => {
        const expression = String(params['expression']);
        if (params['contextId'] === 77) return { result: { value: expression.includes('JSON.stringify([...found])') ? '[]' : false } };
        if (expression === 'location.href') return { result: { value: shown?.url } };
        return { result: { value: `Text of ${shown?.title}` } };
      })
      .on('Accessibility.getFullAXTree', samplePageTree())
      .on('DOM.describeNode', sampleDescribeNode)
      .on('Page.getLayoutMetrics', { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } })
      .on('Page.captureScreenshot', { data: 'cG5n' });
    const page = new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
    const attached = page.attach().then(() => page);
    this.pages.set(leafId, attached);
    return attached;
  }
  detach(leafId: string): void {
    this.pages.delete(leafId);
  }
  async load(leafId: string, url: string): Promise<void> {
    this.used(leafId, `load ${url}`);
    this.infos.set(leafId, { ...(this.infos.get(leafId) as TabInfo), url });
  }
  history(leafId: string, action: string): void {
    this.used(leafId, action);
  }
  destroy(leafId: string): void {
    this.used(leafId, 'destroy');
  }
  place(): void {}
  onEvent(): () => void {
    return () => undefined;
  }
  setLive(): void {}
  async suspend(): Promise<[]> {
    return [];
  }
  resume(): void {}
  async visibleViews(): Promise<[]> {
    return [];
  }
  async clearSiteData(): Promise<void> {}
  openDevTools(): void {}
  zoom(): void {}
  focus(): void {}
  setActingProbe(): void {}
  setRequestPolicy(): void {}
  setStateSource(): void {}
  async openExternal(url: string): Promise<void> {
    effects.push({ subject: url, what: 'opened in Chrome' });
  }
}

const ui = { kind: 'ui' } as const;

/** The ids of one folder and of what it holds; `tab` is the number that the browser tools take. */
export interface Side {
  readonly helper: string;
  readonly word: string;
  readonly folder: string;
  readonly inner: string;
  readonly session: string;
  readonly sessionLeaf: string;
  readonly peer: string;
  readonly note: string;
  readonly noteLeaf: string;
  readonly mount: string;
  readonly mountLeaf: string;
  readonly mountRoot: string;
  readonly task: string;
  readonly reminder: string;
  readonly item: string;
  readonly ask: string;
  readonly request: string;
  readonly tab: number;
  readonly tabLeaf: string;
  readonly swarm: string;
  readonly swarmFolder: string;
  readonly changeset: string;
  readonly resource: string;
  readonly lease: string;
  readonly message: string;
  /** A finished reader run over the page of the tab, which suggests a new folder here. */
  readonly run: string;
  /** A proposal of the janitor to close the tab. */
  readonly cleanup: string;
}

/** A resource of the whole profile; the session of the foreign folder holds it. */
export const SHARED_RESOURCE = 'shared-device';

export interface ToolAnswer {
  /** The code of a refused call, else `ok`. */
  readonly code: string;
  /** What the client of the MCP server receives. */
  readonly text: string;
  /** The result of the registry, with the details of an error, as JSON. */
  readonly raw: string;
  /** The events on the app bus during the call, as JSON, without the user's log of what agents tried. */
  readonly events: string;
}

export type World = Awaited<ReturnType<typeof startWorld>>;

/** Starts the modules of the app without a process: the test replaces `node:child_process` and `node-pty`. */
export async function startWorld(setEnv: (name: string, value: string | undefined) => void) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agide-foreign-')));
  setEnv('HOME', dir);
  setEnv('CLAUDE_CONFIG_DIR', join(dir, 'config'));
  setEnv('AGIDE_TASK_BASE', join(dir, 'tasks'));
  setEnv('AGIDE_SESSION_CWD', undefined);
  setEnv('AGIDE_CLAUDE_BIN', process.execPath);
  setEnv('AGIDE_SWARM_RUNTIME', 'fake');
  setEnv('AGIDE_HIDDEN', undefined);
  const db = openStore(join(dir, 'profile.db'));
  const events = createAppEventBus();
  const commands = new CommandRegistry();
  const { services, dispose } = await initModules({ db, events, commands, dataDir: join(dir, 'data'), browserViews: new RecordingViews() });
  services.profile.store.updateSettings(services.profile.id, { access: { waitSeconds: 0 } });

  let seen: AppEvent[] = [];
  events.onAny((event) => seen.push(event));
  // The user answers every question about a page with "Allow once".
  events.onAny((event) => {
    if (event.type !== 'inbox.item_changed' || event.item.origin !== 'browser:approval' || event.change !== 'created') return;
    const { approvalId } = event.item.payload as { approvalId: string };
    queueMicrotask(() => void commands.invoke('browser_answer_approval', { id: approvalId, answer: 'once' }, ui));
  });

  async function as<T>(caller: Caller, id: string, input: unknown): Promise<T> {
    const result = await commands.invoke(id, input, caller);
    if (!result.ok) throw new Error(`the world is not built: ${id} answers ${result.error.code}: ${result.error.message}`);
    return result.value as T;
  }

  async function session(folderId: string, title: string, cwd: string): Promise<{ sessionId: string; leafId: string }> {
    mkdirSync(cwd, { recursive: true });
    const made = await as<{ sessionId: string; leafId: string }>(ui, 'session_create', { folderId, title, cwd, permissionMode: 'default' });
    await hook(made.sessionId, 'Stop');
    return made;
  }

  /** Posts a hook to the endpoint of the app, as the CLI of the session does. */
  async function hook(sessionId: string, hookEvent: string, payload: object = {}): Promise<void> {
    const { url, token } = services.hooks.grant(sessionId);
    const answer = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, session_id: sessionId, hook_event_name: hookEvent }) });
    if (!answer.ok) throw new Error(`the hook ${hookEvent} of the session answers ${answer.status}`);
  }

  /** Starts a swarm of one agent. That agent starts in the background: the app announces it and writes its row among the agents before the call returns. */
  async function startSwarm(agent: Caller, definition: object): Promise<{ swarmId: string; folderId: string; helper: string }> {
    const announced = new Set<string>();
    const off = events.onAny((event) => {
      if (event.type === 'agents.changed') for (const { ref } of event.records) announced.add(ref.sessionId);
    });
    try {
      const swarm = await as<{ swarmId: string; folderId: string }>(agent, 'swarm_start', { definition });
      const helper = services.swarm.manager.status(swarm.swarmId, ui).agents[0]?.sessionId ?? 'none';
      await vi.waitFor(() => {
        if (!announced.has(helper) || db.prepare('SELECT 1 FROM agents WHERE session_id = ?').get(helper) === undefined) throw new Error('the agent of the swarm has not started');
      }, 5000);
      return { swarmId: swarm.swarmId, folderId: swarm.folderId, helper };
    } finally {
      off();
    }
  }

  /** Fills a folder with one of everything. The foreign notes link to `linkTo`, so a list of backlinks meets them. */
  async function fill(where: { prefix: string; word: string }, folder: string, linkTo?: Side): Promise<Side> {
    const { word } = where;
    ids.prefix = where.prefix;
    try {
      const inner = await as<{ id: string }>(ui, 'ui_create_folder', { title: `${word} subfolder`, parentId: folder });
      const own = await session(folder, `${word} session`, join(dir, `${word}-work`));
      const peer = await session(inner.id, `${word} second session`, join(dir, `${word}-work`));
      const agent: Caller = { kind: 'mcp', sessionId: own.sessionId, folderId: folder };
      await as(ui, 'session_label_set', { sessionId: own.sessionId, ref: word === FOREIGN.word ? 'FAR-1' : 'NEAR-1', relation: 'mentioned' });

      const links = linkTo === undefined ? '' : `[n](agide:note/${linkTo.note}) [t](agide:task/${linkTo.task}) [f](agide:node/${linkTo.folder}) [i](agide:item/${linkTo.item})`;
      const note = await as<{ noteId: string; nodeId: string }>(ui, 'note_create', { folderId: inner.id, title: `${word} note`, body: `common text of ${word} ${links}\n` });
      await as(ui, 'note_set_agent_writes', { noteId: note.noteId, mode: 'apply' });
      const closed = await as<{ noteId: string }>(ui, 'note_create', { folderId: folder, title: `${word} closed note`, body: `common secret of ${word}` });
      await as(ui, 'note_set_observation', { noteId: closed.noteId, mode: 'off' });
      const request = await as<{ requestId: string }>(agent, 'note_read', { noteId: closed.noteId });

      const mountRoot = join(dir, `${word}-files`);
      mkdirSync(join(mountRoot, 'docs'), { recursive: true });
      writeFileSync(join(mountRoot, 'readme.md'), `common file of ${word}\n`);
      writeFileSync(join(mountRoot, 'theme.json'), `${word} is no JSON`);
      const mount = await services.mounts.create({ parentId: folder, path: mountRoot, title: `${word} files` });
      services.mounts.setMode(mount.id, 'read_write');
      services.mounts.setAgentAccess(mount.id, 'read');

      const task = await as<{ id: string }>(agent, 'task_create', { title: `${word} task`, notes: `common notes of ${word}`, dueAt: '2099-01-01T09:00:00Z' });
      const reminder = await as<{ id: string }>(agent, 'reminder_create', { title: `${word} reminder`, dtstart: '2099-01-01T09:00' });
      const item = await as<{ itemId: string }>(agent, 'inbox_post', { message: `common update of ${word}`, details: `details of ${word}` });
      const ask = await as<{ askId: string }>(agent, 'inbox_ask', { question: `common question of ${word}`, wait: false });

      const tab = await as<{ leafId: string }>(ui, 'browser_new_tab', { folderId: folder, url: `https://${word}.example/` });
      const { tabNumber } = await as<{ tabNumber: number }>(ui, 'browser_tab_state', { leafId: tab.leafId });

      const swarm = await startSwarm(agent, scratchSwarm(word));
      const changeset = `cs_${where.prefix}${where.prefix}`;
      const policy = policySnapshot();
      if (services.review.store.policy(policy.hash) === undefined) services.review.store.putPolicy(policy);
      const record = changesetRecord({ ...captureFixture({ seed: word, policyHash: policy.hash, swarmId: swarm.swarmId, agent: 'helper', sessionId: nextId(), files: [{ path: `src/${word}.ts`, hunks: [`+${word}`] }] }), id: changeset });
      services.review.store.insert({ ...record.changeset, state: 'awaiting_human' }, record.files, record.hunks);

      const resource = `${word}-device`;
      await as(ui, 'resource_define', { definition: { id: resource, title: `${word} device`, kind: 'exclusive', folderId: folder } });
      const { lease } = await as<{ lease: { leaseId: string } }>(agent, 'resource_acquire', { parts: [{ resourceId: resource }], reason: `common reason of ${word}`, waitSeconds: 0 });
      const sent = await as<{ messageId: string }>(agent, 'message_send', { to: { session: peer.sessionId }, subject: `common subject of ${word}`, body: `body of ${word}` });
      // The app types a notice of the message into the peer in the background; the Enter ends it.
      await vi.waitFor(() => {
        if (!effects.some(({ subject, what }) => subject.includes(peer.sessionId) && what === 'typed \r')) throw new Error('the peer has no notice of its message');
      }, 5000);

      const [run, cleanup, at] = [`read_${nextId()}`, `prop_${nextId()}`, new Date().toISOString()];
      const answer = { question: 'triage', work: 'review', urgency: 'normal', placement: folder, newFolderTitle: `${word} from a reader`, taskTitle: `${word} task from a reader`, launch: 'none', confidence: 'high' };
      db.prepare("INSERT INTO reader_runs (id, question, source_kind, source_ref, state, cost_usd, result, created_at, started_at, ended_at) VALUES (?, 'triage', 'tab', ?, 'done', 0, ?, ?, ?, ?)")
        .run(run, tab.leafId, JSON.stringify({ answer, truncated: false }), at, at, at);
      const card = { line: `Close a tab of ${word}`, facts: [], quotes: [] };
      db.prepare("INSERT INTO proposals (id, kind, origin, payload, preview, state, created_at) VALUES (?, 'cleanup', 'janitor', ?, ?, 'pending', ?)")
        .run(cleanup, JSON.stringify({ ruleId: 'rule', subject: 'agent-tab', folderId: folder, afterDays: 7, matches: [{ nodeId: tab.leafId, removes: [], since: at }] }), JSON.stringify({ ...card, matches: [{ ...card, nodeId: tab.leafId }] }), at);

      return {
        helper: swarm.helper, run, cleanup,
        word, folder, inner: inner.id, session: own.sessionId, sessionLeaf: own.leafId, peer: peer.sessionId, note: note.noteId, noteLeaf: note.nodeId,
        mount: mount.id, mountLeaf: mount.nodeId, mountRoot, task: task.id, reminder: reminder.id, item: item.itemId, ask: ask.askId, request: request.requestId,
        tab: tabNumber, tabLeaf: tab.leafId, swarm: swarm.swarmId, swarmFolder: swarm.folderId, changeset, resource, lease: lease.leaseId, message: sent.messageId,
      };
    } finally {
      ids.prefix = NEUTRAL;
    }
  }

  async function folder(where: { prefix: string; word: string }, parentId?: string): Promise<string> {
    ids.prefix = where.prefix;
    const made = await as<{ id: string }>(ui, 'ui_create_folder', { title: `${where.word} folder`, ...(parentId === undefined ? {} : { parentId }) });
    ids.prefix = NEUTRAL;
    return made.id;
  }

  const grants = new Map<string, McpGrant>();
  const clients = new Map<string, Client>();
  async function clientOf(sessionId: string, folderId: string, server: 'app' | 'agide-browser', toolSet: ToolSet): Promise<Client> {
    const key = `${sessionId} ${server}`;
    const known = clients.get(key);
    if (known) return known;
    // A second grant of a session would end the first, which the client of the other server uses.
    const grant = grants.get(sessionId) ?? services.mcp.grant(sessionId, folderId, { toolSet });
    grants.set(sessionId, grant);
    const client = new Client({ name: 'sweep', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(server === 'app' ? grant.url : `${grant.url}/browser`), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
    clients.set(key, client);
    return client;
  }

  /** Calls a tool as the MCP client of the session does, over the server of the app. */
  async function call(tool: { name: string; server: 'app' | 'agide-browser'; toolSet: ToolSet }, input: unknown, who: { session: string; folder: string }): Promise<ToolAnswer> {
    const client = await clientOf(who.session, who.folder, tool.server, tool.toolSet);
    const results: CommandResult[] = [];
    const invoke = commands.invoke.bind(commands);
    commands.invoke = async (id, args, caller, ...rest) => {
      const result = await invoke(id, args, caller, ...rest);
      if (caller.kind === 'mcp') results.push(result);
      return result;
    };
    seen = [];
    try {
      const answer = (await client.callTool({ name: tool.name, arguments: input as Record<string, unknown> })) as { isError?: boolean; content: unknown };
      const result = results.at(-1);
      const code = result === undefined ? 'no command ran' : result.ok ? 'ok' : result.error.code;
      return { code, text: JSON.stringify(answer), raw: JSON.stringify(result) ?? '', events: JSON.stringify(seen.filter((event) => event.type !== 'browser.accessed')) };
    } finally {
      commands.invoke = invoke;
    }
  }

  /** All rows related to the foreign objects, including observations, plus files and recorded effects. */
  function stateOf(side: Side): { rows: string[]; files: string[]; effects: string[] } {
    const { word: _word, ...objects } = side;
    const seeds = Object.values(objects).filter((value): value is string => typeof value === 'string');
    const rows = databaseRows(db, seeds);
    const root = side.mountRoot;
    const files = readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${relative(root, path)} ${statSync(path).isFile() ? readFileSync(path, 'utf8') : ''}`;
    });
    return { rows, files: files.sort(), effects: effects.filter((entry) => seeds.some((seed) => entry.subject.includes(seed)) || entry.subject.startsWith(`${root}/`) || entry.subject.includes(side.word) || entry.what.includes(side.word)).map((entry) => `${entry.subject}: ${entry.what}`) };
  }

  return {
    services,
    commands,
    dir,
    as,
    fill,
    folder,
    session,
    startSwarm,
    clientOf,
    call,
    stateOf,
    hook,
    async close(): Promise<void> {
      await Promise.allSettled([...clients.values()].map((client) => client.close()));
      endTerminals();
      await dispose();
      db.close();
      removeTrees(dir);
    },
  };
}

/** A swarm of one agent without a repository. */
export const scratchSwarm = (word: string) => ({ version: 1, goal: `common goal of ${word}`, budget: { usdTotal: 2 }, agents: [{ name: 'helper', prompt: `prompt of ${word}`, workspace: 'scratch' }] });
