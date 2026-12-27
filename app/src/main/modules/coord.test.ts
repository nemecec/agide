import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAccessBroker } from '../../core/access/InMemoryAccessBroker';
import { AccessError } from '../../core/access/types';
import type { AgentsService } from '../../core/agents/index';
import { CommandRegistry } from '../../core/commands/index';
import type { Caller } from '../../core/commands/types';
import { FakeClock, settle } from '../../core/coord/fakes';
import { NO_MACHINE_LOCKS, type AcquireResult, type Lease } from '../../core/coord/index';
import type { VolumeStats } from '../../core/coord/leases/measurers';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import type { Notice, NoticeDelivery } from '../../core/inbox/delivery/types';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import type { ProfileService, ProfileSettings, ResolvedProfile } from '../../core/profile/index';
import { createMachineLocks, machineLockDirectory, type MachineLocksDeps, type MachineLocksOpening } from '../../core/coord/lockdir/createMachineLocks';
import { LEDGER_FILE } from '../../core/coord/lockdir/SqliteMachineLocks';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { LaunchContributors, type LaunchContext } from '../../core/session/index';
import type { SessionId, SessionInfo } from '../../core/session/types';
import { openStore, type Database } from '../../core/store/index';
import type { RuntimeEvent } from '../../core/swarm/runtime/types';
import type { TasksService } from '../../core/tasks/index';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { startAppModules, type AppModules } from '../appForTests';
import type { ModuleHandle } from '../context';
import type { AppMcpServer } from '../../core/mcp/index';
import { init, type CoordModuleService } from './coord';
import type { SwarmModuleService } from './swarm';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The coordination module over the fakes of its deps and a fake clock: the order of its start (the migration before the stores
 * and the factories, the built-ins, the first disk reading), the forward of the stream-json background tasks, the ends of sessions,
 * folders and leaves, the events on the app bus, the notices on the shared planner and the timer that dispose clears. The last case
 * runs the real module graph, where the commands answer.
 */

const MINUTE = 60_000;

/** A swarm for the facts of a message: the session that started it and its agents. */
interface TestSwarm {
  readonly id: string;
  readonly callerSessionId?: string;
  readonly agents: readonly { readonly name: string; readonly sessionId: string }[];
}

/** The session service of the tests, with the time of the last status change that the idle rule reads. */
class TimedSessions extends FakeSessionService {
  readonly since = new Map<SessionId, string>();

  override get(id: SessionId): SessionInfo | undefined {
    const session = super.get(id);
    const since = this.since.get(id);
    return session === undefined || since === undefined ? session : { ...session, statusSince: since };
  }
}

const handles: ModuleHandle<CoordModuleService>[] = [];
const dbs: Database[] = [];
const roots: string[] = [];
afterEach(() => {
  try {
    for (const handle of handles.splice(0)) void handle.dispose?.();
    for (const db of dbs.splice(0)) db.close();
  } finally {
    removeTrees(...roots.splice(0));
  }
});

/** A fresh app root, which holds the lock directory of the machine; the cleanup removes it. */
function appRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'coord-root-'));
  roots.push(root);
  return root;
}

function start(
  options: {
    readonly db?: Database;
    readonly profile?: ResolvedProfile;
    readonly dataDir?: string;
    readonly free?: number;
    readonly statfs?: (path: string) => Promise<VolumeStats>;
    readonly dockerDf?: (signal: AbortSignal) => Promise<string>;
    readonly openMachineLocks?: (deps: MachineLocksDeps) => MachineLocksOpening;
    /** The session that started each task session, as the task starts record it. */
    readonly startedBy?: ReadonlyMap<string, string>;
    /** Swarms that the user or an agent started, for the facts of a message. */
    readonly swarms?: readonly TestSwarm[];
    /** How long a call that raised an access request waits for the decision; default 0, which returns at once. */
    readonly accessWaitSeconds?: number;
  } = {},
) {
  const db = options.db ?? openStore(':memory:');
  dbs.push(db);
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new TimedSessions();
  const clock = new FakeClock();
  const bus = createAppEventBus();
  const events: AppEvent[] = [];
  bus.onAny((event) => events.push(event));
  const notices: Notice[] = [];
  const planner = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
  const delivery: NoticeDelivery = { enqueue: (notice) => (notices.push(notice), planner.enqueue(notice)), cancel: (id) => planner.cancel(id), takeContext: (id) => planner.takeContext(id), flush: (id) => planner.flush(id), retry: (id) => planner.retry(id) };
  let settings: ProfileSettings = { coord: {} } as unknown as ProfileSettings;
  const updates: unknown[] = [];
  const profile = {
    id: 'default',
    settings: () => settings,
    store: {
      updateSettings: (_id: string, change: Partial<ProfileSettings>) => {
        updates.push(change);
        settings = { ...settings, ...change };
        return settings;
      },
    },
  } as unknown as ProfileService;
  const runtimeListeners = new Set<(event: RuntimeEvent) => void>();
  const swarms = options.swarms ?? [];
  const swarm = {
    runtime: { subscribe: (listener: (event: RuntimeEvent) => void) => (runtimeListeners.add(listener), () => runtimeListeners.delete(listener)) },
    manager: {
      list: () => swarms.map((entry) => ({ id: entry.id })),
      isUnreadAgent: () => false,
      status: (id: string) => {
        const found = swarms.find((entry) => entry.id === id);
        if (found === undefined) throw new Error('no swarm');
        return { id: found.id, callerSessionId: found.callerSessionId, definition: { messaging: 'caller' }, agents: found.agents.map((agent) => ({ name: agent.name, role: 'worker', sessionId: agent.sessionId })) };
      },
    },
  } as unknown as SwarmModuleService;
  const agents = { store: { list: () => [] } } as unknown as AgentsService;
  /** The sessions whose leaf lies at the top level. */
  const atTop = new Set<string>();
  const statfsCalls: string[] = [];
  let free = options.free ?? 40_000;
  const commands = new CommandRegistry();
  const launch = new LaunchContributors();
  let coordService: CoordModuleService | undefined;
  const access = new InMemoryAccessBroker({
    inbox,
    delivery,
    settings: () => ({ waitSeconds: options.accessWaitSeconds ?? 0, requestHours: 24 }),
    sessionTitle: (sessionId) => sessions.get(sessionId)?.title,
    isLive: (sessionId) => {
      const status = sessions.get(sessionId)?.status;
      return status !== undefined && status !== 'exited';
    },
    related: (action, target, requesterSessionId) => action === 'message.reach' && coordService?.startedTask(target.id, requesterSessionId) === true,
  });
  const handle = init(
    { events: bus, commands, db, dataDir: options.dataDir ?? '/nonexistent', ...(options.profile === undefined ? {} : { profile: options.profile }) },
    { tree, profile, sessions, folderOf: (id) => (atTop.has(id) ? undefined : sessions.get(id)?.folderId), inbox, mcp: {} as AppMcpServer, delivery, agents, swarm, tasks: { startedBy: (id: string) => options.startedBy?.get(id) } as unknown as TasksService, launch, access, registry: { isAssistantSession: () => false, isAssistantLeaf: () => false, sessions: () => [{ leafId: 'deleted-assistant' }] } as never },
    {
      clock,
      homeDir: '/home/u',
      statfs:
        options.statfs ??
        (async (path): Promise<VolumeStats> => {
          statfsCalls.push(path);
          return { bavail: free * 256, bsize: 4096 };
        }),
      dockerDf: options.dockerDf ?? (async () => ''),
      appStarted: () => 0,
      ...(options.openMachineLocks === undefined ? {} : { openMachineLocks: options.openMachineLocks }),
    },
  );
  handles.push(handle);
  const coord = handle.service;
  coordService = coord;
  const runtime = (event: RuntimeEvent) => runtimeListeners.forEach((listener) => listener(event));
  const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
  const ui = async (id: string, input: unknown): Promise<unknown> => {
    const result = await commands.invoke(id, input, { kind: 'ui' });
    if (!result.ok) throw new Error(`${id}: ${result.error.code} ${result.error.message}`);
    return result.value;
  };
  return { db, tree, inbox, sessions, atTop, clock, events, notices, profile, updates, coord, handle, access, commands, runtime, folder, statfsCalls, setFree: (mib: number) => (free = mib), runtimeListeners, ui, launch };
}

const mcp = (sessionId: string, folderId: string): Caller & { kind: 'mcp' } => ({ kind: 'mcp', sessionId, folderId });

async function acquire(m: ReturnType<typeof start>, sessionId: string, resourceId = 'desktop'): Promise<AcquireResult> {
  return m.coord.leases.acquire(mcp(sessionId, m.folder.id), { parts: [{ resourceId, amount: 1 }], reason: `work of ${sessionId}`, waitSeconds: 0 });
}

const leaseOf = (result: AcquireResult): Lease => (result as { lease: Lease }).lease;

describe('the coordination module', () => {
  it('migrates module coord before it builds the stores, writes the built-ins at the first start and starts the disk reading', async () => {
    const m = start();
    expect(m.db.prepare("SELECT version FROM schema_versions WHERE module = 'coord'").get(), 'migration 1 ran').toEqual({ version: 1 });
    expect(m.coord.resources.list().map((definition) => [definition.id, definition.builtin]), 'the built-ins on by default').toEqual([
      ['disk-home', true],
      ['app-agents', true],
    ]);
    expect(m.statfsCalls, 'the home volume read started during init').toEqual(['/home/u']);
    await settle();
    expect(m.coord.leases.resources({ kind: 'ui' })[0]?.figure?.value, 'the first figure').toBe(40_000);
    expect(m.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('coord_messages', 'coord_lease_log') ORDER BY name").all(), 'the tables the factories use').toEqual([{ name: 'coord_lease_log' }, { name: 'coord_messages' }]);
  });

  it('returns from init while a disk reading hangs, and serves the disk once a reading answers', async () => {
    let answer: (stats: VolumeStats) => void = () => undefined;
    const m = start({ statfs: () => new Promise((resolve) => (answer = resolve)) });
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const queued = await m.coord.leases.acquire(mcp(session.id, m.folder.id), { parts: [{ resourceId: 'disk-home', amount: 1024 }], reason: 'build', waitSeconds: 0 });
    expect(queued.status, 'no figure yet: the request waits').toBe('queued');
    await m.clock.advance(2000);
    expect(m.coord.leases.resources({ kind: 'ui' })[0]?.figure, 'the reading timed out').toBeUndefined();
    answer({ bavail: 40_000 * 256, bsize: 4096 });
    await m.clock.advance(6000);
    expect(m.coord.leases.status({ kind: 'ui' }, leaseOf(queued).leaseId).state, 'served after the reading').not.toBe('queued');
  });

  it('counts the open background tasks of a stream-json session from the runtime events, so the idle rule waits for them', async () => {
    const m = start();
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    const agent = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent', launchPath: 'stream-json' });
    const other = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    m.sessions.since.set(agent.id, m.clock.now().toISOString());
    const held = leaseOf(await acquire(m, agent.id));
    await acquire(m, other.id);
    m.runtime({ type: 'background_tasks', sessionId: agent.id, tasks: [{ task_id: 'e2e' }] });
    await m.clock.advance(6 * MINUTE);
    expect(m.coord.leases.status({ kind: 'ui' }, held.leaseId).yieldAskedAt, 'a running background task keeps the holder from being asked').toBeUndefined();
    m.runtime({ type: 'background_tasks', sessionId: agent.id, tasks: [] });
    await m.clock.advance(2000);
    expect(m.coord.leases.status({ kind: 'ui' }, held.leaseId).yieldAskedAt, 'asked once the task ended').toBeDefined();
    expect(m.notices.map((notice) => [notice.recordId, notice.source]), 'the question went through the shared planner').toContainEqual([`yield:${held.leaseId}`, 'coord']);
  });

  it('ends the leases of a session that exits or is closed, and drops the unread messages and the mute of a closed one', async () => {
    const m = start();
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    m.coord.resources.define({ id: 'phone', title: 'Phone', kind: 'exclusive' });
    const first = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const second = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    for (const session of [first, second]) m.tree.createLeaf({ titleSource: 'user', title: session.id, parentId: m.folder.id, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id });
    const exited = leaseOf(await acquire(m, first.id));
    const closed = leaseOf(await acquire(m, second.id, 'phone'));
    expect(m.coord.messages.send(mcp(first.id, m.folder.id), { to: { session: second.id }, subject: 'build', body: 'done' }).results, 'delivered').toHaveLength(1);
    m.coord.messages.mute(second.id, true);
    const unread = (sessionId: string) => (m.db.prepare('SELECT count(*) AS n FROM coord_message_recipients WHERE session_id = ?').get(sessionId) as { n: number }).n;
    expect([unread(second.id), m.coord.messages.mutedSenders()], 'an unread message and a mute').toEqual([1, [second.id]]);
    m.sessions.exit(first.id);
    await m.sessions.close(second.id);
    expect([m.coord.leases.status({ kind: 'ui' }, exited.leaseId).endReason, m.coord.leases.status({ kind: 'ui' }, closed.leaseId).endReason], 'both ended with their session').toEqual(['session_ended', 'session_ended']);
    expect(m.coord.leases.history({ limit: 10 }).length, 'written to the history').toBe(2);
    expect([unread(second.id), m.coord.messages.mutedSenders()], 'the deliveries and the mute of the closed session are gone').toEqual([0, []]);
  });

  it('offers a waiting session its lease through the shared planner with the source coord', async () => {
    const m = start();
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    const first = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const second = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const held = leaseOf(await acquire(m, first.id));
    const waiting = leaseOf(await acquire(m, second.id));
    m.coord.leases.release(mcp(first.id, m.folder.id), held.leaseId);
    expect(m.notices.at(-1), 'the offer line').toMatchObject({ recordId: waiting.leaseId, source: 'coord', sessionId: second.id, noticeLine: `Lease ${waiting.leaseId} is ready. Take it with resource_lease_status.` });
  });

  it('counts a session at the top level as within no folder: its waiting request for a resource of a folder ends', async () => {
    const m = start();
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive', folderId: m.folder.id });
    const first = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const second = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const held = leaseOf(await acquire(m, first.id));
    const waiting = leaseOf(await acquire(m, second.id));
    m.atTop.add(second.id);
    m.coord.leases.release(mcp(first.id, m.folder.id), held.leaseId);
    expect(m.coord.leases.status({ kind: 'ui' }, waiting.leaseId).state, 'the request').toBe('ended');
    expect(m.coord.leases.resources(mcp(second.id, m.folder.id)).map((view) => view.definition.id), 'the resources it sees').not.toContain('desktop');
  });

  it('ends the leases of the resources a removed folder takes with it, and drops a removed leaf from the trusted senders', async () => {
    const m = start();
    const inner = m.tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: m.folder.id });
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive', folderId: inner.id });
    const leaf = m.tree.createLeaf({ titleSource: 'user', title: 'S', parentId: inner.id, surfaceType: 'note', surfaceId: 'n1' });
    const kept = m.tree.createLeaf({ titleSource: 'user', title: 'T', parentId: m.folder.id, surfaceType: 'note', surfaceId: 'n2' });
    m.profile.store.updateSettings('default', { coord: { trustedSenders: [leaf.id, kept.id] } } as never);
    const session = await m.sessions.create({ folderId: inner.id, cwd: '/nonexistent' });
    const held = leaseOf(await m.coord.leases.acquire(mcp(session.id, inner.id), { parts: [{ resourceId: 'desktop', amount: 1 }], reason: 'x', waitSeconds: 0 }));
    m.tree.remove(inner.id);
    expect(m.coord.resources.get('desktop'), 'the definition went with its folder').toBeUndefined();
    // The history holds ended leases only; a status read would end an orphaned lease itself, so it proves nothing here.
    expect(m.coord.leases.history({ limit: 10 }).map((lease) => [lease.leaseId, lease.endReason]), 'its lease ended in the same step').toEqual([[held.leaseId, 'resource_removed']]);
    expect(m.profile.settings().coord?.trustedSenders, 'the removed leaf is no longer trusted').toEqual([kept.id]);
    expect(m.events.filter((event) => event.type === 'coord.settings_changed'), 'the change is announced, so the pane reads the settings again').toEqual([{ type: 'coord.settings_changed', keys: ['trustedSenders'] }]);
  });

  it('forwards the events of leases, figures and definitions to the app bus', async () => {
    const m = start();
    await settle();
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    await acquire(m, session.id);
    m.setFree(39_000);
    await m.clock.advance(5000);
    const types = new Set(m.events.map((event) => event.type));
    expect([...types].filter((type) => type.startsWith('coord.')).sort(), 'every kind of lease event').toEqual(['coord.figure_changed', 'coord.lease_changed', 'coord.resource_changed']);
    const figures = m.events.flatMap((event) => (event.type === 'coord.figure_changed' ? [[event.resourceId, event.value]] : []));
    expect(figures, 'the init reading, the first app-started count and the disk poll').toEqual([
      ['disk-home', 40_000],
      ['app-agents', 0],
      ['disk-home', 39_000],
    ]);
  });

  it('reads the disk again after a grant and a release of a disk part', async () => {
    const m = start();
    await settle();
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const held = leaseOf(await m.coord.leases.acquire(mcp(session.id, m.folder.id), { parts: [{ resourceId: 'disk-home', amount: 1024 }], reason: 'run', waitSeconds: 0 }));
    await settle();
    m.coord.leases.release(mcp(session.id, m.folder.id), held.leaseId);
    expect(m.statfsCalls.length, 'init, the grant and the release').toBe(3);
  });

  it('reads the new folder of a disk resource that moved, and judges its floor alert by the figure there', async () => {
    const free = new Map([['/home/u', 1000], ['/data', 3072 + 100]]);
    const read: string[] = [];
    const m = start({
      statfs: async (path) => {
        read.push(path);
        return { bavail: (free.get(path) ?? 0) * 256, bsize: 4096 };
      },
    });
    await settle();
    await m.clock.advance(1000);
    const floor = () => m.inbox.list({ states: ['new', 'seen', 'snoozed'] }).filter((item) => item.origin === 'coord:floor');
    expect(floor(), 'the home volume is below the floor').toHaveLength(1);
    m.coord.resources.update('disk-home', { measure: { source: 'disk', folder: '/data', floorMiB: 3072 } });
    expect(read.at(-1), 'the new folder is read at once').toBe('/data');
    await settle();
    await m.clock.advance(1000);
    expect(floor(), 'above the floor there, inside the margin: resolved').toEqual([]);
  });

  it('reads Docker at once for a resource switched to the Docker measure, and drops the figure of one switched to none', async () => {
    let runs = 0;
    const m = start({ dockerDf: () => ((runs += 1), runs === 1 ? Promise.resolve('{"Size":"2GB"}') : new Promise<string>(() => undefined)) });
    m.coord.resources.define({ id: 'scratch', title: 'Scratch', kind: 'counted', unit: 'MiB', measure: { source: 'disk', folder: '/home/u', floorMiB: 1024 } });
    await settle();
    const figureOf = () => m.coord.leases.resources({ kind: 'ui' }).find((view) => view.definition.id === 'scratch')?.figure?.value;
    expect(figureOf(), 'the free space').toBe(40_000);
    m.coord.resources.update('scratch', { measure: { source: 'docker-disk', limitMiB: 80_000 } });
    expect(runs, 'Docker read at once').toBe(1);
    await settle();
    expect(figureOf(), 'the Docker use').toBe(Math.round(2e9 / (1024 * 1024)));
    m.coord.resources.update('scratch', { measure: { source: 'none' }, capacity: 4 });
    expect(figureOf(), 'no figure').toBeUndefined();
    m.coord.resources.remove('scratch');
    m.coord.resources.define({ id: 'scratch', title: 'Scratch', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 80_000 } });
    expect([runs, figureOf()], 'defined again while Docker does not answer: the old figure was dropped').toEqual([2, undefined]);
  });

  it('writes coord_settings_set to the profile and announces coord.settings_changed on the app bus once', async () => {
    const m = start();
    m.profile.store.updateSettings('default', { coord: { messages: { retentionDays: 3 } } } as never);
    await m.ui('coord_settings_set', { messages: { enabled: false } });
    expect(m.profile.settings().coord, 'merged into the stored settings').toEqual({ messages: { retentionDays: 3, enabled: false } });
    expect(m.events.filter((event) => event.type === 'coord.settings_changed'), 'one event with the key').toEqual([{ type: 'coord.settings_changed', keys: ['messages'] }]);
    expect(await m.ui('coord_settings', {}), 'read back resolved').toMatchObject({ settings: { messages: { retentionDays: 3, enabled: false } } });
  });

  it('applies a shorter disk poll interval at the next tick, without a restart', async () => {
    const m = start();
    await m.ui('coord_settings_set', { diskPollSeconds: 3600 });
    await m.clock.advance(5000);
    expect(m.statfsCalls.length, 'init and the first poll').toBe(2);
    await m.clock.advance(10_000);
    expect(m.statfsCalls.length, 'the next poll is an hour away').toBe(2);
    await m.ui('coord_settings_set', { diskPollSeconds: 10 });
    await m.clock.advance(1000);
    expect(m.statfsCalls.length, 'read at the next tick').toBe(3);
    await m.clock.advance(10_000);
    expect(m.statfsCalls.length, 'then every ten seconds').toBe(4);
  });

  it('applies a lower wait alert threshold without a restart', async () => {
    const m = start();
    m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    const first = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const second = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    await acquire(m, first.id);
    expect((await acquire(m, second.id)).status, 'the second waits').toBe('queued');
    await m.clock.advance(2 * MINUTE);
    expect(m.inbox.list().filter((item) => item.origin === 'coord:wait'), 'no alert under the default of 15 minutes').toEqual([]);
    await m.ui('coord_settings_set', { waitAlertMinutes: 1 });
    await m.clock.advance(1000);
    expect(m.inbox.list().filter((item) => item.origin === 'coord:wait').length, 'the alert at the next tick').toBe(1);
  });

  it('switches a built-in off and on through resource_set_builtin, ending its leases and announcing the change', async () => {
    const m = start();
    await settle();
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const held = leaseOf(await m.coord.leases.acquire(mcp(session.id, m.folder.id), { parts: [{ resourceId: 'disk-home', amount: 1024 }], reason: 'run', waitSeconds: 0 }));
    await m.ui('resource_set_builtin', { resourceId: 'disk-home', on: false });
    expect(m.coord.leases.history({ limit: 10 }).map((lease) => [lease.leaseId, lease.endReason]), 'the lease ended').toEqual([[held.leaseId, 'resource_removed']]);
    expect(m.notices.filter((notice) => notice.recordId === held.leaseId).length, 'the holder is told').toBe(1);
    const on = (await m.ui('resource_set_builtin', { resourceId: 'disk-home', on: true })) as { measure: unknown; rank: number };
    expect([on.measure, on.rank], 'the home folder the module knows, last in the order').toEqual([{ source: 'disk', folder: '/home/u', floorMiB: 3072 }, 2]);
    expect(m.events.filter((event) => event.type === 'coord.resource_changed' && event.resourceId === 'disk-home').length, 'off and on announced').toBe(2);
  });

  it('posts the floor alert from its timer, and stops the timer and a Docker run at dispose', async () => {
    let docker: AbortSignal | undefined;
    const m = start({ free: 1000, dockerDf: (signal) => ((docker = signal), new Promise<string>(() => undefined)) });
    m.coord.resources.define({ id: 'docker-disk', title: 'Docker disk', kind: 'counted', unit: 'MiB' });
    await settle();
    expect(m.inbox.list().filter((item) => item.origin === 'coord:floor'), 'no alert before the first tick').toEqual([]);
    await m.clock.advance(1000);
    expect(m.inbox.list().filter((item) => item.origin === 'coord:floor').length, 'the floor alert').toBe(1);
    expect(m.clock.pending, 'the timer runs').toBeGreaterThan(0);
    await m.handle.dispose?.();
    handles.splice(handles.indexOf(m.handle), 1);
    expect(m.clock.pending, 'no timer after dispose').toBe(0);
    expect(docker?.aborted, 'the Docker run was stopped').toBe(true);
    expect(m.runtimeListeners.size, 'the runtime listener is gone').toBe(0);
  });
});

describe('the coordination module and the messages of swarm agents to the task sessions they start', () => {
  /** A swarm agent `agent` of a swarm that `caller` started, and `task`, which `agent` started with `task_start`, each with a leaf. */
  async function world(extra: { readonly started?: boolean; readonly accessWaitSeconds?: number } = {}) {
    const started = new Map<string, string>();
    const swarms: TestSwarm[] = [];
    const m = start({ startedBy: started, swarms, ...(extra.accessWaitSeconds === undefined ? {} : { accessWaitSeconds: extra.accessWaitSeconds }) });
    const caller = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const agent = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const task = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    for (const session of [caller, agent, task]) m.tree.createLeaf({ titleSource: 'user', title: session.id, parentId: m.folder.id, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id });
    swarms.push({ id: 'sw', callerSessionId: caller.id, agents: [{ name: 'impl', sessionId: agent.id }] });
    if (extra.started !== false) started.set(task.id, agent.id);
    const target = (sessionId: string) => ({ kind: 'session' as const, id: sessionId, nodeId: m.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === sessionId)?.id ?? '' });
    const message = { messageId: 'msg_00000000-0000-4000-8000-000000000001', subject: 'status', body: 'all green' };
    const ask = (requester: string, taskId: string) => m.access.request(mcp(requester, m.folder.id), 'message.reach', target(taskId), message, new AbortController().signal);
    const pendingId = async (requester: string, taskId: string): Promise<string> => ((await ask(requester, taskId)) as { requestId: string }).requestId;
    return { m, caller, agent, task, target, message, ask, pendingId, started };
  }

  it('registers the message.reach action on the broker at init and takes it away at dispose', async () => {
    const { m, agent, task, ask } = await world();
    expect(await ask(agent.id, task.id), 'the module answers for the action').toMatchObject({ access: 'pending' });
    await m.handle.dispose?.();
    await expect(ask(agent.id, task.id), 'no owner after dispose').rejects.toBeInstanceOf(AccessError);
  });

  it('answers whether a requester started a task session from the task starts and the swarm callers', async () => {
    const { m, caller, agent, task } = await world();
    expect(m.coord.startedTask(task.id, agent.id), 'the agent is the starter of the task session').toBe(true);
    expect(m.coord.startedTask(task.id, caller.id), 'the caller of the swarm is not').toBe(false);
    expect(m.coord.startedTask(agent.id, caller.id), 'the caller of a swarm is the starter of its agents').toBe(true);
    expect(m.coord.startedTask('unknown', agent.id), 'nobody started an unknown session').toBe(false);
    expect(m.coord.startedTask(agent.id, agent.id), 'a session is not its own starter').toBe(false);
  });

  it('reads the grants of the broker when it applies the scope table, for the pair of the grant only', async () => {
    const { m, agent, task, pendingId } = await world();
    const send = () => m.coord.messages.send(mcp(agent.id, m.folder.id), { to: { session: task.id }, subject: 'status', body: 'text' });
    expect(send().results, 'under ask the message waits for the user').toEqual([{ sessionId: task.id, outcome: 'access_pending' }]);
    await m.access.decide(await pendingId(agent.id, task.id), { allow: 'session' });
    expect(send().results, 'the grant puts the pair in scope').toEqual([{ sessionId: task.id, outcome: 'delivered' }]);
    expect(m.access.grants(agent.id).map((grant) => [grant.action, grant.target.id]), 'one grant held').toEqual([['message.reach', task.id]]);
  });

  it('files the request of a send through message_send on the leaf of the task session', async () => {
    const { m, agent, task, target } = await world();
    const sent = await m.commands.invoke('message_send', { to: { session: task.id }, subject: 'status', body: 'text' }, mcp(agent.id, m.folder.id));
    expect(sent, 'the entry names the request that the broker holds').toMatchObject({ ok: true, value: { recipients: 0, outOfScope: 0, results: [{ sessionId: task.id, outcome: 'access_pending', requestId: expect.any(String) }] } });
    const requestId = (sent as { value: { results: { requestId: string }[] } }).value.results[0]?.requestId ?? '';
    expect(m.access.get(requestId), 'a request of the pair, shown on the leaf of the task session').toMatchObject({ sessionId: agent.id, action: 'message.reach', target: target(task.id), state: 'pending' });
  });

  it('delivers the stored message of the request when the user allows it, under the limits of the service', async () => {
    const { m, agent, task, pendingId } = await world();
    const decided = await m.access.decide(await pendingId(agent.id, task.id), { allow: 'once' });
    expect(decided, 'allowed and performed').toMatchObject({ state: 'allowed', performed: true });
    expect(m.coord.messages.list({ limit: 10 }).map((message) => [message.messageId, message.fromSessionId, message.body]), 'stored under the id of the request').toEqual([['msg_00000000-0000-4000-8000-000000000001', agent.id, 'all green']]);
    expect(await m.coord.messages.read(mcp(task.id, m.folder.id), { limit: 5, waitSeconds: 0 }), 'the task session reads it').toHaveLength(1);
  });

  it('refuses the delivery for a task session that the requester did not start', async () => {
    const { m, caller, task, pendingId } = await world();
    const decided = await m.access.decide(await pendingId(caller.id, task.id), { allow: 'once' });
    expect(decided, 'the relation of the broker refuses it').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(m.coord.messages.list({ limit: 10 }), 'nothing stored').toEqual([]);
  });

  it('writes the always choice to the profile as coord_settings_set does and announces it once', async () => {
    const { m, agent, task, pendingId } = await world();
    m.profile.store.updateSettings('default', { coord: { messages: { retentionDays: 3 } } } as never);
    await m.access.decide(await pendingId(agent.id, task.id), { allow: 'always' });
    expect(m.profile.settings().coord, 'merged into the stored settings').toEqual({ messages: { retentionDays: 3 }, swarmMayMessageStartedTasks: 'allow' });
    expect(m.events.filter((event) => event.type === 'coord.settings_changed'), 'one event with the key').toEqual([{ type: 'coord.settings_changed', keys: ['swarmMayMessageStartedTasks'] }]);
    expect(await m.ui('coord_settings', {}), 'read back resolved').toMatchObject({ settings: { swarmMayMessageStartedTasks: 'allow' } });
  });

  it('leaves the setting alone when the delivery is refused at the decision', async () => {
    const { m, agent, task, pendingId } = await world();
    const id = await pendingId(agent.id, task.id);
    m.coord.messages.mute(agent.id, true);
    await m.access.decide(id, { allow: 'always' });
    expect(m.profile.settings().coord, 'no setting written').toEqual({});
    expect(m.events.filter((event) => event.type === 'coord.settings_changed'), 'no event').toEqual([]);
  });

  it('withdraws the requests and ends the grants about a task session when it exits', async () => {
    const { m, agent, task, pendingId } = await world();
    const granted = await pendingId(agent.id, task.id);
    await m.access.decide(granted, { allow: 'session' });
    const target = { kind: 'session' as const, id: task.id, nodeId: '' };
    expect(m.access.check(agent.id, 'message.reach', target), 'the grant holds').toBe('allow');
    const open = await pendingId(agent.id, task.id);
    m.sessions.exit(task.id);
    expect(m.access.check(agent.id, 'message.reach', target), 'the grant goes with the task session').toBe('ask');
    expect(m.access.get(open)?.state, 'the open request ends withdrawn').toBe('withdrawn');
  });

  it('withdraws the requests and ends the grants about a task session when it is closed', async () => {
    const { m, agent, task, pendingId } = await world();
    await m.access.decide(await pendingId(agent.id, task.id), { allow: 'session' });
    const target = { kind: 'session' as const, id: task.id, nodeId: '' };
    const open = await pendingId(agent.id, task.id);
    await m.sessions.close(task.id);
    expect(m.access.check(agent.id, 'message.reach', target), 'the grant ended').toBe('ask');
    expect(m.access.get(open)?.state, 'withdrawn').toBe('withdrawn');
  });

  it('calls withdrawTarget with the id of the session that exits and the id of the session that is closed, and with no other id', async () => {
    const { m, agent, task, caller } = await world();
    const withdrawn: string[] = [];
    const original = m.access.withdrawTarget.bind(m.access);
    m.access.withdrawTarget = (id: string): void => {
      withdrawn.push(id);
      original(id);
    };
    m.sessions.exit(task.id);
    await m.sessions.close(agent.id);
    expect(withdrawn, 'the exit of the task session, then the close of the agent').toEqual([task.id, agent.id]);
    expect(withdrawn.includes(caller.id), 'a session that stays is not withdrawn').toBe(false);
  });
});

describe('the coordination module and the pending requests of swarm agents when the setting goes to never', () => {
  const never = { swarmMayMessageStartedTasks: 'never' } as const;
  const asUser = (m: ReturnType<typeof start>, input: Record<string, unknown>) => m.ui('coord_settings_set', input);
  const withdrawals = (m: ReturnType<typeof start>): string[] => {
    const calls: string[] = [];
    const original = m.access.withdrawAction.bind(m.access);
    m.access.withdrawAction = (action): void => {
      calls.push(action);
      original(action);
    };
    return calls;
  };

  /** The swarm's caller, its agent and the task session the agent started, each with a leaf. */
  async function pendingWorld(extra: { readonly accessWaitSeconds?: number } = {}) {
    const started = new Map<string, string>();
    const swarms: TestSwarm[] = [];
    const m = start({ startedBy: started, swarms, ...extra });
    const caller = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const agent = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const task = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    for (const session of [caller, agent, task]) m.tree.createLeaf({ titleSource: 'user', title: session.id, parentId: m.folder.id, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id });
    swarms.push({ id: 'sw', callerSessionId: caller.id, agents: [{ name: 'impl', sessionId: agent.id }] });
    started.set(task.id, agent.id);
    const leafOf = (sessionId: string): string => m.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === sessionId)?.id ?? '';
    const message = (n: number) => ({ messageId: `msg_00000000-0000-4000-8000-00000000000${n}`, subject: 'status', body: 'all green' });
    /** Files a request of `requester` to message `to` on the broker, as `message_send` does; the call returns the pending answer when the wait is 0. */
    const raise = (requester: string, to: string, n = 1) => m.access.request(mcp(requester, m.folder.id), 'message.reach', { kind: 'session', id: to, nodeId: leafOf(to) }, message(n), new AbortController().signal);
    const pendingId = async (requester: string, to: string): Promise<string> => ((await raise(requester, to)) as { requestId: string }).requestId;
    const send = (sender: string, to: string) => m.commands.invoke('message_send', { to: { session: to }, subject: 'status', body: 'all green' }, mcp(sender, m.folder.id));
    return { m, caller, agent, task, raise, pendingId, send };
  }

  it('ends the pending request when coord_settings_set writes never: the card goes, the waiting send is answered, and a late Allow delivers nothing', async () => {
    const { m, agent, task, send } = await pendingWorld({ accessWaitSeconds: 115 });
    const waiting = send(agent.id, task.id);
    await vi.waitFor(() => expect(m.access.openRequestId(agent.id, 'message.reach', task.id), 'the send filed a request and waits for it').toBeDefined());
    const id = m.access.openRequestId(agent.id, 'message.reach', task.id) ?? '';
    expect(m.inbox.get(id)?.state, 'the card is open').toBe('new');

    await asUser(m, never);
    expect(await waiting, 'the waiting send is answered at once, with the id the agent reads the end with').toMatchObject({ ok: true, value: { recipients: 0, results: [{ sessionId: task.id, outcome: 'access_pending', requestId: id }] } });
    expect(m.access.get(id), 'the request ended withdrawn').toMatchObject({ state: 'withdrawn', performed: false });
    expect(m.inbox.get(id), 'the card is gone: its item is resolved').toMatchObject({ state: 'done', resolution: 'superseded' });
    expect(m.access.openRequestId(agent.id, 'message.reach', task.id), 'nothing is open for the pair').toBeUndefined();
    await expect(m.access.decide(id, { allow: 'once' }), 'a late Allow is refused as for any ended request').rejects.toMatchObject({ code: 'invalid_state' });
    await expect(m.access.decide(id, { allow: 'always' }), 'a late Allow always is refused too').rejects.toMatchObject({ code: 'invalid_state' });
    expect(m.coord.messages.list({ limit: 10 }), 'nothing is delivered').toEqual([]);
    expect(await m.coord.messages.read(mcp(task.id, m.folder.id), { limit: 5, waitSeconds: 0 }), 'the task session reads nothing').toEqual([]);
    expect(m.profile.settings().coord, 'the setting is never').toEqual(never);
  });

  it('answers the call that waits on the broker with the answer of a withdrawn request', async () => {
    const { m, agent, task, raise } = await pendingWorld({ accessWaitSeconds: 115 });
    const call = raise(agent.id, task.id);
    await settle();
    const id = m.access.openRequestId(agent.id, 'message.reach', task.id) ?? '';
    await asUser(m, never);
    expect(await call, 'denied as stale').toEqual({ access: 'denied', requestId: id, reason: 'stale', message: 'This request is withdrawn.' });
  });

  it('refuses a send after the write under the rule of never, and files no request', async () => {
    const { m, agent, task, send } = await pendingWorld();
    await asUser(m, never);
    expect(await send(agent.id, task.id), 'out of scope').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
    expect(m.inbox.list().filter((item) => item.origin === 'access:request'), 'no card').toEqual([]);
  });

  it('asks the broker to withdraw message.reach and nothing else, once, on the write that changes the value to never', async () => {
    const { m } = await pendingWorld();
    const calls = withdrawals(m);
    await asUser(m, { swarmMayMessageStartedTasks: 'allow' });
    await asUser(m, { swarmMayMessageStartedTasks: 'ask' });
    await asUser(m, { waitSeconds: 60 });
    expect(calls, 'no withdrawal for ask, allow and another setting').toEqual([]);
    await asUser(m, never);
    expect(calls, 'one withdrawal of the one action').toEqual(['message.reach']);
  });

  it('withdraws nothing when the write of never fails', async () => {
    const { m, agent, task, pendingId } = await pendingWorld();
    const id = await pendingId(agent.id, task.id);
    const calls = withdrawals(m);
    (m.profile.store as { updateSettings: unknown }).updateSettings = () => {
      throw new Error('disk full');
    };
    await expect(asUser(m, never), 'the write failed, so the command fails').rejects.toThrow();
    expect(calls, 'no withdrawal after a failed write').toEqual([]);
    expect([m.access.get(id)?.state, m.inbox.get(id)?.state], 'the request and its card stay open after a failed write').toEqual(['pending', 'new']);
  });

  it('leaves the pending request open when the write goes to allow or back to ask', async () => {
    const { m, agent, task, pendingId } = await pendingWorld();
    const id = await pendingId(agent.id, task.id);
    await asUser(m, { swarmMayMessageStartedTasks: 'allow' });
    expect([m.access.get(id)?.state, m.inbox.get(id)?.state], 'a write to allow leaves the request and its card').toEqual(['pending', 'new']);
    await asUser(m, { swarmMayMessageStartedTasks: 'ask' });
    expect([m.access.get(id)?.state, m.inbox.get(id)?.state], 'a write to ask leaves them too').toEqual(['pending', 'new']);
  });

  it('leaves the other pending requests open when the always choice of one writes allow', async () => {
    const { m, caller, agent, task, pendingId } = await pendingWorld();
    const first = await pendingId(agent.id, task.id);
    const second = await pendingId(caller.id, agent.id);
    await m.access.decide(first, { allow: 'always' });
    expect(m.profile.settings().coord, 'the always choice wrote allow').toEqual({ swarmMayMessageStartedTasks: 'allow' });
    expect(m.access.get(second)?.state, 'the other request stays pending').toBe('pending');
  });

  it('does nothing when a write leaves the value at never, whatever else it changes', async () => {
    const { m, agent, task, pendingId } = await pendingWorld();
    await asUser(m, never);
    const raised = await pendingId(agent.id, task.id);
    const calls = withdrawals(m);
    await asUser(m, never);
    await asUser(m, { waitSeconds: 60 });
    await asUser(m, { messages: { retentionDays: 3 } });
    expect(calls, 'no withdrawal while the value stays never').toEqual([]);
    expect(m.access.get(raised)?.state, 'a request raised after the write stays pending').toBe('pending');
  });

  it('does not touch the pending requests of other actions', async () => {
    const { m, agent, task, pendingId } = await pendingWorld();
    m.access.register({ action: 'note.read', offered: () => ['once'], detail: () => Promise.resolve({ targetTitle: 'Plan' }), perform: () => Promise.resolve('read') });
    const note = (await m.access.request(mcp(agent.id, m.folder.id), 'note.read', { kind: 'note', id: 'n1', nodeId: m.folder.id }, {}, new AbortController().signal)) as { requestId: string };
    const reach = await pendingId(agent.id, task.id);
    await asUser(m, never);
    expect(m.access.get(reach)?.state, 'the message request ended').toBe('withdrawn');
    expect(m.access.get(note.requestId)?.state, 'the note request stays pending').toBe('pending');
    expect(m.inbox.get(note.requestId)?.state, 'its card stays').toBe('new');
    expect(await m.access.decide(note.requestId, { allow: 'once' }), 'and it can be decided').toMatchObject({ state: 'allowed' });
  });

  it('ends the pending requests of every sender in the same step', async () => {
    const { m, caller, agent, task, pendingId } = await pendingWorld();
    const ids = [await pendingId(agent.id, task.id), await pendingId(caller.id, agent.id)];
    expect(ids.map((id) => m.access.get(id)?.state), 'two pending requests of two senders').toEqual(['pending', 'pending']);
    await asUser(m, never);
    expect(ids.map((id) => m.access.get(id)?.state), 'both end').toEqual(['withdrawn', 'withdrawn']);
  });
});

describe('the coordination module over the lock directory of the machine', () => {
  it('opens the lock directory under the app root of its profile, where another profile sees its leases', async () => {
    const root = appRoot();
    const work = start({ profile: { root, id: 'work' } });
    const home = start({ profile: { root, id: 'home' } });
    expect(work.coord.machine, 'the lock directory, not a profile alone').not.toBe(NO_MACHINE_LOCKS);
    expect(existsSync(join(root, 'coord', 'ledger.sqlite')), 'the ledger under the app root').toBe(true);
    for (const m of [work, home]) m.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    const holder = await work.sessions.create({ folderId: work.folder.id, cwd: '/nonexistent' });
    const waiter = await home.sessions.create({ folderId: home.folder.id, cwd: '/nonexistent' });
    expect((await acquire(work, holder.id)).status, 'held in the first profile').toBe('granted');
    expect((await acquire(home, waiter.id)).status, 'the second profile waits for it').toBe('queued');
  });

  it('ends every lease at dispose: the history holds them as app_stopped and the lock directory keeps no row of the profile', async () => {
    const root = appRoot();
    const work = start({ profile: { root, id: 'work' } });
    const home = start({ profile: { root, id: 'home' } });
    work.coord.resources.define({ id: 'desktop', title: 'Desktop', kind: 'exclusive' });
    work.coord.resources.define({ id: 'phone', title: 'Phone', kind: 'exclusive' });
    const session = await work.sessions.create({ folderId: work.folder.id, cwd: '/nonexistent' });
    await acquire(work, session.id);
    await work.coord.appLeases.acquire('review-check', 'run-1', [{ resourceId: 'phone', amount: 1 }], new AbortController().signal);
    const rowsOfWork = () => home.coord.machine.entries().filter((entry) => entry.profileId === 'work').map((entry) => [entry.resourceId, entry.kind]);
    expect(rowsOfWork().sort(), 'both leases hold their machine locks').toEqual([['desktop', 'lock'], ['phone', 'lock']]);
    await work.handle.dispose?.();
    handles.splice(handles.indexOf(work.handle), 1);
    expect(work.db.prepare('SELECT holder_kind, end_reason FROM coord_lease_log ORDER BY holder_kind').all(), 'both written as ended by the quit').toEqual([
      { holder_kind: 'app', end_reason: 'app_stopped' },
      { holder_kind: 'session', end_reason: 'app_stopped' },
    ]);
    expect(rowsOfWork(), 'the rows of the profile went with it').toEqual([]);
  });
});

/** An app root whose lock directory holds a file in the ledger's place that is not a database: the open fails until it goes. */
function brokenLedger(): { readonly root: string; readonly ledger: string } {
  const root = appRoot();
  const directory = machineLockDirectory(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const ledger = join(directory, LEDGER_FILE);
  writeFileSync(ledger, 'not a database, not a ledger either');
  return { root, ledger };
}

const lockdirEvents = (m: ReturnType<typeof start>) => m.events.filter((event) => event.type === 'coord.lockdir_changed');

describe('the coordination module and a lock directory that cannot open', () => {
  it('gives the state set at init through coord_lockdir_state before any event, and announces the open of a later retry', async () => {
    const { root, ledger } = brokenLedger();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const m = start({ profile: { root, id: 'work' } });
      expect(await m.ui('coord_lockdir_state', {}), 'the state of the failed open').toEqual({ available: false, since: m.clock.now().toISOString(), reason: 'open_failed', localLeases: false });
      expect(lockdirEvents(m), 'no event before the renderer subscribes').toEqual([]);
      expect(warn.mock.calls.map(([message]) => String(message)), 'the reason is in the log').toEqual([expect.stringMatching(/not a database/)]);
      unlinkSync(ledger);
      await m.clock.advance(1_000);
      expect(lockdirEvents(m), 'one event with the state only: no message and no path').toEqual([{ type: 'coord.lockdir_changed', available: true, localLeases: false }]);
      expect(await m.ui('coord_lockdir_state', {}), 'available').toEqual({ available: true, localLeases: false });
      expect(existsSync(ledger), 'the ledger is made').toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('retries at the press of Retry, and answers started only while the open failed', async () => {
    const { root, ledger } = brokenLedger();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const m = start({ profile: { root, id: 'work' } });
      expect(await m.ui('coord_lockdir_retry', {}), 'a retry that fails again').toEqual({ started: true });
      expect(warn, 'the same message is not logged again').toHaveBeenCalledTimes(1);
      unlinkSync(ledger);
      expect(await m.ui('coord_lockdir_retry', {}), 'a retry that opens').toEqual({ started: true });
      expect(lockdirEvents(m).at(-1), 'available').toMatchObject({ available: true });
      expect(await m.ui('coord_lockdir_retry', {}), 'nothing to retry').toEqual({ started: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the leases held across the switch local: their renewal and release never reach the ledger, and new leases do', async () => {
    const { root, ledger } = brokenLedger();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const work = start({ profile: { root, id: 'work' } });
      for (const id of ['desktop', 'phone']) work.coord.resources.define({ id, title: id, kind: 'exclusive' });
      const session = await work.sessions.create({ folderId: work.folder.id, cwd: '/nonexistent' });
      const local = leaseOf(await acquire(work, session.id));
      unlinkSync(ledger);
      await work.clock.advance(1_000);
      expect(lockdirEvents(work).at(-1), 'available, with a local lease').toEqual({ type: 'coord.lockdir_changed', available: true, localLeases: true });
      const home = start({ profile: { root, id: 'home' } });
      const rowsOfWork = () => home.coord.machine.entries().filter((entry) => entry.profileId === 'work').map((entry) => entry.resourceId);
      expect(rowsOfWork(), 'the lease from before the switch is not in the ledger').toEqual([]);
      work.coord.leases.renew(mcp(session.id, work.folder.id), local.leaseId, { minutes: 30 });
      expect(rowsOfWork(), 'its renewal writes nothing').toEqual([]);
      expect((await acquire(work, session.id, 'phone')).status, 'a new lease').toBe('granted');
      expect(rowsOfWork(), 'the new lease is in the ledger').toEqual(['phone']);
      work.coord.leases.release(mcp(session.id, work.folder.id), local.leaseId);
      expect(rowsOfWork(), 'the release of the local lease touches no row').toEqual(['phone']);
      expect(lockdirEvents(work).at(-1), 'no local lease is left').toEqual({ type: 'coord.lockdir_changed', available: true, localLeases: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('runs alone without a retry when the lock directory and the data directory overlap', async () => {
    const root = appRoot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const m = start({ profile: { root, id: 'work' }, dataDir: join(root, 'coord', 'data') });
      expect(await m.ui('coord_lockdir_state', {}), 'overlap').toMatchObject({ available: false, reason: 'overlap' });
      expect(await m.ui('coord_lockdir_retry', {}), 'nothing to retry').toEqual({ started: false });
      await m.clock.advance(10 * MINUTE);
      expect(lockdirEvents(m), 'no change').toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('sets degraded at a fault of the open lock directory, and clears it at the next write that commits', async () => {
    let reports: Pick<MachineLocksDeps, 'onError' | 'onRecover'> = {};
    const root = appRoot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const m = start({ profile: { root, id: 'work' }, openMachineLocks: (deps) => ((reports = deps), createMachineLocks(deps)) });
      reports.onError?.('a lock was let go', 'fault');
      expect(lockdirEvents(m), 'degraded').toEqual([{ type: 'coord.lockdir_changed', available: false, since: m.clock.now().toISOString(), reason: 'degraded', localLeases: false }]);
      await m.clock.advance(10 * MINUTE);
      reports.onRecover?.();
      expect(lockdirEvents(m).at(-1), 'available again').toEqual({ type: 'coord.lockdir_changed', available: true, localLeases: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('stops its retries at dispose', async () => {
    const { root } = brokenLedger();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const m = start({ profile: { root, id: 'work' } });
      await m.handle.dispose?.();
      handles.splice(handles.indexOf(m.handle), 1);
      expect(m.clock.pending, 'no timer after dispose').toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the coordination module at the launch of a session', () => {
  it('gives a PTY launch the allow rules of the message tools and of session_label_add, and a stream-json launch none', async () => {
    const m = start();
    const contributor = m.launch.list().find((entry) => entry.id === 'coord-messages');
    expect(contributor, 'registered on the launch contributors').toBeDefined();
    const session = await m.sessions.create({ folderId: m.folder.id, cwd: '/nonexistent' });
    const contextOf = (launchPath: 'pty' | 'stream-json') => ({ session: { ...session, launchPath } }) as unknown as LaunchContext;
    expect(await contributor?.contribute(contextOf('pty')), 'PTY').toEqual({ settings: { permissions: { allow: ['mcp__app__message_send', 'mcp__app__message_read', 'mcp__app__message_peers', 'mcp__app__session_label_add'] } } });
    expect(await contributor?.contribute(contextOf('stream-json')), 'stream-json').toEqual({});
    await m.handle.dispose?.();
    handles.splice(handles.indexOf(m.handle), 1);
    expect(m.launch.list().map((entry) => entry.id), 'unregistered at dispose').not.toContain('coord-messages');
  });
});

describe('the coordination module in the real module graph', () => {
  let dir: string | undefined;
  let app: AppModules | undefined;
  afterEach(async () => {
    try {
      await app?.close();
      app = undefined;
    } finally {
      removeTrees(dir);
    }
  });

  it('answers the lease commands with their handlers', async () => {
    dir = mkdtempSync(join(tmpdir(), 'coord-module-'));
    app = await startAppModules({ dataDir: dir });
    const list = async () => {
      const listed = await app?.commands.invoke('resource_list', {}, { kind: 'ui' });
      expect(listed?.ok, 'answered').toBe(true);
      return (listed as { value: { resources: { definition: { id: string }; figure?: unknown }[] } }).value;
    };
    expect((await list()).resources.map((view) => view.definition.id), 'the built-ins').toEqual(['disk-home', 'app-agents']);
    await vi.waitFor(async () => expect((await list()).resources[0]?.figure, 'the home volume is measured').toBeDefined());
    expect(await app.commands.invoke('coord_lease_log', {}, { kind: 'ui' }), 'the history').toEqual({ ok: true, value: { leases: [] } });
  });
});

it('refuses a deleted assistant leaf from durable registry rows before writing settings', async () => {
  const m = start();
  expect(await m.commands.invoke('coord_settings_set', { trustedSenders: ['deleted-assistant'] }, { kind: 'ui' }), 'deleted assistant leaf refused').toMatchObject({ ok: false, error: { code: 'refused' } });
  expect(m.updates, 'no settings write').toEqual([]);
});
