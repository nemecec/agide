import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COORD_COMMANDS, DEFAULT_COORD_SETTINGS, LEASE_COMMANDS, type CoordCommandId, type MachineLocks } from '../../core/coord/index';
import { createMachineLocks } from '../../core/coord/lockdir/createMachineLocks';
import { LOCKDIR_COMMANDS } from '../../core/coord/lockdir/lockdirCommands';
import { toolsFrom } from '../../core/mcp/tools';
import { DEFAULT_PROFILE_ID, FileProfileStore, profilePaths } from '../../core/profile/index';
import { openStore } from '../../core/store/index';
import { TaskStartStore } from '../../core/tasks/index';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The coordination module in the real module graph: its place in the order of init, the built-in resources of a new profile,
 * the commands that the lease and message handlers answer, the agent tools of each tool set, the end of every lease when the app
 * closes and the events that reach the app bus. The handlers' own rules have their tests beside the handlers; here each command
 * is invoked once to show that the module registers the built handlers.
 */

/** The names of the modules whose `init` ran, in the order they ran. */
const inits = vi.hoisted(() => {
  const order: string[] = [];
  const recorded = <M extends { init: (...args: never[]) => unknown }>(name: string, actual: M): M => ({
    ...actual,
    init: (...args: Parameters<M['init']>) => {
      order.push(name);
      return actual.init(...args);
    },
  });
  return { order, recorded };
});
vi.mock('./session', async (importOriginal) => inits.recorded('session', await importOriginal<typeof import('./session')>()));
vi.mock('./swarm', async (importOriginal) => inits.recorded('swarm', await importOriginal<typeof import('./swarm')>()));
vi.mock('./coord', async (importOriginal) => inits.recorded('coord', await importOriginal<typeof import('./coord')>()));
vi.mock('./review', async (importOriginal) => inits.recorded('review', await importOriginal<typeof import('./review')>()));

vi.mock('./imports', async (importOriginal) => inits.recorded('imports', await importOriginal<typeof import('./imports')>()));

let dir: string;
let app: AppModules | undefined;
let probe: MachineLocks | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coord-graph-'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'config'));
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    probe?.dispose();
    probe = undefined;
    vi.unstubAllEnvs();
  } finally {
    removeTrees(dir);
  }
});

const ui = { kind: 'ui' } as const;

/** A valid input for every command; the ids of leases and sessions are unknown, so those commands answer with a typed error. */
const INPUTS: Readonly<Record<CoordCommandId, unknown>> = {
  resource_list: {},
  resource_acquire: { parts: [{ resourceId: 'app-agents', amount: 1 }], reason: 'graph test', waitSeconds: 0 },
  resource_lease_status: { leaseId: 'unknown-lease' },
  resource_renew: { leaseId: 'unknown-lease' },
  resource_release: { leaseId: 'unknown-lease' },
  resource_lease_revoke: { leaseId: 'unknown-lease' },
  resource_queue_move: { leaseId: 'unknown-lease' },
  resource_set_paused: { resourceId: 'app-agents', paused: false },
  resource_define: { definition: { id: 'graph-device', title: 'Graph device', kind: 'exclusive' } },
  resource_update: { resourceId: 'graph-device', changes: { title: 'Graph device, renamed' } },
  resource_delete: { resourceId: 'graph-device' },
  resource_reorder: { resourceIds: ['app-agents', 'disk-home'] },
  resource_set_builtin: { resourceId: 'docker-disk', on: false },
  coord_settings: {},
  coord_settings_set: {},
  coord_lease_log: {},
  message_peers: {},
  message_send: { to: { session: 'unknown-session' }, subject: 'graph test', body: 'body' },
  message_read: {},
  message_list: {},
  message_mute_sender: { sessionId: 'unknown-session', muted: false },
};

describe('the coordination module in the real module graph', () => {
  it('starts after session and swarm and before review', async () => {
    inits.order.length = 0;
    app = await startAppModules({ dataDir: dir });
    expect(inits.order, 'the order in which the modules ran their init').toEqual(['session', 'swarm', 'coord', 'review', 'imports']);
  });

  it('lists the built-in resources that are on by default for the user', async () => {
    app = await startAppModules({ dataDir: dir });
    expect(app.services.coord.leases.resources(ui).map((view) => view.definition.id), 'free disk and the app-started count').toEqual(['disk-home', 'app-agents']);
  });

  it('registers every command with its built handler', async () => {
    app = await startAppModules({ dataDir: dir });
    expect(Object.keys(INPUTS).sort(), 'an input for every command of the registry').toEqual(Object.keys(COORD_COMMANDS).sort());
    for (const [id, input] of Object.entries(INPUTS)) {
      expect(app.commands.get(id), `${id} is registered`).toBeDefined();
      const result = await app.commands.invoke(id, input, ui);
      if (!result.ok) {
        expect(result.error.code, `${id} answers the user with a typed error of its handler`).not.toBe('not_built');
        expect(result.error.code, `${id} accepts its input`).not.toBe('invalid_input');
      }
    }
  });

  it('registers the commands of the machine lock state for the window only, and the allow rules of the message tools for launches', async () => {
    app = await startAppModules({ dataDir: dir });
    for (const id of Object.keys(LOCKDIR_COMMANDS)) expect(app.commands.get(id), `${id} is registered for the window and is no agent tool`).toMatchObject({ ui: {}, mcp: false });
    expect(await app.commands.invoke('coord_lockdir_state', {}, ui), 'a profile without a lock directory runs alone and available').toEqual({ ok: true, value: { available: true, localLeases: false } });
    expect(await app.commands.invoke('coord_lockdir_retry', {}, ui), 'nothing to retry').toEqual({ ok: true, value: { started: false } });
    expect(toolsFrom(app.commands, 'app', 'default').map((tool) => tool.name), 'no agent tool').not.toContain('coord_lockdir_state');
    expect(app.services.coord.lockdir.state(), 'the state of the service').toEqual({ available: true, localLeases: false });
  });

  it('answers the reads of the user with the state of a new profile', async () => {
    app = await startAppModules({ dataDir: dir });
    const list = await app.commands.invoke('resource_list', {}, ui);
    expect(list.ok, 'resource_list answers').toBe(true);
    const resources = list.ok ? (list.value as { resources: { definition: { id: string } }[] }).resources : [];
    expect(
      resources.map((view) => view.definition.id),
      'resource_list answers the built-in resources',
    ).toEqual(['disk-home', 'app-agents']);
    expect(await app.commands.invoke('coord_settings', {}, ui), 'coord_settings answers the resolved settings').toEqual({ ok: true, value: { settings: DEFAULT_COORD_SETTINGS } });
    expect(await app.commands.invoke('message_list', {}, ui), 'message_list answers no messages and no muted senders').toEqual({ ok: true, value: { messages: [], muted: [] } });
    expect(await app.commands.invoke('coord_lease_log', {}, ui), 'coord_lease_log answers an empty history').toEqual({ ok: true, value: { leases: [] } });
  });

  it('offers the agent tools to default and worker sessions and none to reviewers, and never the commands of the user', async () => {
    app = await startAppModules({ dataDir: dir });
    const coordTools = (set: 'default' | 'worker' | 'reviewer') =>
      toolsFrom(app!.commands, 'app', set)
        .map((tool) => tool.name)
        .filter((name) => name in COORD_COMMANDS)
        .sort();
    const agentTools = Object.entries(COORD_COMMANDS)
      .filter(([, spec]) => spec.mcp)
      .map(([id]) => id)
      .sort();
    expect(coordTools('default'), 'default sessions').toEqual(agentTools);
    expect(coordTools('worker'), 'swarm workers').toEqual(agentTools);
    expect(coordTools('reviewer'), 'reviewers').toEqual([]);
    expect(coordTools('default'), 'no exempt command').not.toContain('resource_lease_revoke');
    expect(Object.keys(LEASE_COMMANDS), 'the lease table').toContain('resource_define');
  });

  it('ends every lease when the app closes: the history holds them as app_stopped and the lock directory keeps no row of the profile', async () => {
    const root = join(dir, 'app-root');
    new FileProfileStore({ root, ownerId: DEFAULT_PROFILE_ID }).create({ id: DEFAULT_PROFILE_ID, name: 'Default', colour: '#5b7fa6' });
    const dbPath = join(dir, 'app.db');
    app = await startAppModules({ dbPath, dataDir: profilePaths(root, DEFAULT_PROFILE_ID).data, profile: { root, id: DEFAULT_PROFILE_ID },
      setup: { home: dir, accountHome: dir, runners: { claude: async () => ({ ok: false }), gh: async () => ({ ok: false }) } } });
    probe = createMachineLocks({ profile: { root, id: 'probe' }, dataDir: join(dir, 'probe-data') }).locks;
    for (const id of ['graph-desktop', 'graph-phone']) expect((await app.commands.invoke('resource_define', { definition: { id, title: id, kind: 'exclusive' } }, ui)).ok, `${id} defined`).toBe(true);
    expect(await app.commands.invoke('resource_acquire', { parts: [{ resourceId: 'graph-desktop', amount: 1 }], reason: 'graph test', waitSeconds: 0 }, ui), 'the user holds one').toMatchObject({ ok: true, value: { status: 'granted' } });
    await app.services.coord.appLeases.acquire('review-check', 'run-1', [{ resourceId: 'graph-phone', amount: 1 }], new AbortController().signal);
    const rowsOfProfile = () => probe!.entries().filter((entry) => entry.profileId === DEFAULT_PROFILE_ID).map((entry) => entry.resourceId);
    expect(rowsOfProfile().sort(), 'both hold their machine locks').toEqual(['graph-desktop', 'graph-phone']);
    await app.close();
    app = undefined;
    const db = openStore(dbPath);
    try {
      expect(db.prepare('SELECT holder_kind, end_reason FROM coord_lease_log ORDER BY holder_kind').all(), 'both written as ended by the quit').toEqual([
        { holder_kind: 'app', end_reason: 'app_stopped' },
        { holder_kind: 'user', end_reason: 'app_stopped' },
      ]);
    } finally {
      db.close();
    }
    expect(rowsOfProfile(), 'the rows of the profile went with it').toEqual([]);
  });

  it('forwards the events of the services to the app bus', async () => {
    app = await startAppModules({ dataDir: dir });
    const events: string[] = [];
    app.events.onAny((event) => {
      if (event.type.startsWith('coord.')) events.push(event.type);
    });
    const controller = new AbortController();
    const request = app.services.coord.appLeases.acquire('review-check', 'run-1', [{ resourceId: 'disk-home', amount: 1 }], controller.signal);
    controller.abort();
    await expect(request, 'the first disk reading has not come in, so the app request waits until the abort').rejects.toBeDefined();
    expect(events, 'lease events reached the bus').toContain('coord.lease_changed');
  });
});

describe('the coordination module and the access module in the real module graph: message reach', () => {
  /** Real sessions that run a script that reads its input and does nothing, a folder and a leaf for each, and a task start that names the agent as the starter of the task session. */
  async function started() {
    const cwd = join(dir, 'work');
    mkdirSync(cwd);
    const binary = join(dir, 'test-cli');
    writeFileSync(binary, '#!/bin/sh\nwhile read -r line; do :; done\n', { mode: 0o700 });
    vi.stubEnv('AGIDE_CLAUDE_BIN', binary);
    vi.stubEnv('AGIDE_SESSION_CWD', cwd);
    const dbPath = join(dir, 'app.db');
    app = await startAppModules({ dbPath, dataDir: join(dir, 'data'), setup: { home: dir, accountHome: dir, runners: { claude: async () => ({ ok: false }), gh: async () => ({ ok: false }) } } });
    const live = app;
    const folder = live.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
    const create = async (): Promise<{ sessionId: string; leafId: string }> => {
      const result = await live.commands.invoke('session_create', { folderId: folder.id }, ui);
      if (!result.ok) throw new Error(result.error.message);
      return result.value as { sessionId: string; leafId: string };
    };
    const agent = await create();
    const task = await create();
    const stranger = await create();
    const db = openStore(dbPath);
    try {
      const taskFolder = live.services.tree.createFolder({ titleSource: 'user', title: 'Task' });
      new TaskStartStore(db).insert(
        { folderId: taskFolder.id, sourceKind: 'prompt', sourceRef: 'work', sessionId: task.sessionId, permissionMode: 'default', createdAt: new Date().toISOString() },
        { kind: 'agent', sessionId: agent.sessionId, spawnDepth: 1 },
      );
    } finally {
      db.close();
    }
    const caller = (sessionId: string) => ({ kind: 'mcp' as const, sessionId, folderId: folder.id });
    const message = { messageId: 'msg_00000000-0000-4000-8000-000000000001', subject: 'status', body: 'all green' };
    const request = (requester: string) =>
      live.services.access.request(caller(requester), 'message.reach', { kind: 'session', id: task.sessionId, nodeId: task.leafId }, message, new AbortController().signal);
    const openRequestId = async (): Promise<string> => {
      await vi.waitFor(() => expect(live.services.inbox.list({ kinds: ['approval'] }).length, 'the request is a card').toBeGreaterThan(0));
      return live.services.inbox.list({ kinds: ['approval'] })[0]?.id ?? '';
    };
    return { live, agent, task, stranger, request, openRequestId, folder };
  }

  it('delivers the message of the request to the task session the requester started when the user allows it, through the commands of the user', async () => {
    const { live, agent, task, request, openRequestId } = await started();
    const call = request(agent.sessionId);
    const decided = await live.commands.invoke('access_decide', { requestId: await openRequestId(), decision: 'once' }, ui);
    expect(decided.ok, 'the decision is accepted').toBe(true);
    expect(await call, 'the waiting call gets the delivery').toEqual({ messageId: 'msg_00000000-0000-4000-8000-000000000001', outcome: 'delivered' });
    expect(await live.commands.invoke('message_list', {}, ui), 'the user sees the stored message').toMatchObject({ ok: true, value: { messages: [{ fromSessionId: agent.sessionId, body: 'all green', to: { session: task.sessionId } }] } });
  });

  it('refuses the delivery for a requester that did not start the task session', async () => {
    const { live, stranger, request, openRequestId } = await started();
    const call = request(stranger.sessionId);
    await live.commands.invoke('access_decide', { requestId: await openRequestId(), decision: 'once' }, ui);
    expect(await call, 'the relation of the access module reads the coordination facts: no start, no delivery').toMatchObject({ access: 'denied', reason: 'scope' });
    expect(await live.commands.invoke('message_list', {}, ui), 'nothing stored').toEqual({ ok: true, value: { messages: [], muted: [] } });
  });

  it('ends the session grant when the task session is removed from the tree', async () => {
    const { live, agent, task, request, openRequestId } = await started();
    const call = request(agent.sessionId);
    await live.commands.invoke('access_decide', { requestId: await openRequestId(), decision: 'session' }, ui);
    await call;
    const target = { kind: 'session' as const, id: task.sessionId, nodeId: task.leafId };
    expect(live.services.access.check(agent.sessionId, 'message.reach', target), 'the grant holds').toBe('allow');
    const closed = Promise.withResolvers<void>();
    const off = live.services.sessions.subscribe((event) => {
      if (event.type === 'session.closed' && event.sessionId === task.sessionId) closed.resolve();
    });
    try {
      expect((await live.commands.invoke('ui_remove_node', { nodeId: task.leafId }, ui)).ok, 'the leaf is removed').toBe(true);
      await closed.promise;
    } finally {
      off();
    }
    expect(live.services.access.check(agent.sessionId, 'message.reach', target), 'the coordination module withdrew the target at the close').toBe('ask');
  });
});
