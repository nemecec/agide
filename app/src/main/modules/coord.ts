import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { AccessBroker } from '../../core/access/index';
import type { AgentsService } from '../../core/agents/index';
import type { AssistantRegistry } from '../../core/assistant/index';
import {
  pruneTrustedSenders,
  registerCoordCommands,
  resolveCoordSettings,
  type AppLeases,
  type CoordClock,
  type CoordEvent,
  type MachineLocks,
  type MessageService,
} from '../../core/coord/index';
import { CoordAlerts } from '../../core/coord/leases/alerts';
import { CoordSweep } from '../../core/coord/leases/CoordSweep';
import { createLeaseHandlers, writeCoordSettings, type CoordSettingsPort } from '../../core/coord/leases/createLeaseHandlers';
import { CoordMeasurer, type MeasureIo } from '../../core/coord/leases/measurers';
import { SessionLeaseService } from '../../core/coord/leases/SessionLeaseService';
import { BackgroundTaskCounts, coordSessionsOf } from '../../core/coord/leases/sessionPorts';
import { SqliteLeaseLog } from '../../core/coord/leases/SqliteLeaseLog';
import { migrateCoord, SqliteResourceStore, type ResourceStore } from '../../core/coord/leases/SqliteResourceStore';
import { createMachineLocks, type MachineLocksDeps, type MachineLocksOpening } from '../../core/coord/lockdir/createMachineLocks';
import { registerLockdirCommands } from '../../core/coord/lockdir/lockdirCommands';
import { LockdirService } from '../../core/coord/lockdir/LockdirService';
import { createMessageHandlers } from '../../core/coord/messages/createMessageHandlers';
import { createMessageService } from '../../core/coord/messages/createMessageService';
import { MessageLaunchContributor } from '../../core/coord/messages/messageLaunchContributor';
import { brokerReachGrants, createReachAccessHandler } from '../../core/coord/messages/reachAccess';
import type { InboxService, NoticeDelivery } from '../../core/inbox/index';
import { hostTools } from '../../core/isolation/hostTools';
import type { AppMcpServer } from '../../core/mcp/index';
import type { ProfileService } from '../../core/profile/index';
import type { LaunchContributors, SessionId, SessionService } from '../../core/session/index';
import type { TasksService } from '../../core/tasks/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import { messageFactsOf } from './coordFacts';
import type { SwarmModuleService } from './swarm';

export interface CoordDeps {
  /** Folder scopes of resources, holders and messages. */
  readonly tree: TreeService;
  /** The profile's `coord` settings. */
  readonly profile: ProfileService;
  /** Status, titles and ends of sessions. */
  readonly sessions: SessionService;
  /** The folder whose agents reach a session, from the session module: none while its leaf lies at the top level. */
  readonly folderOf: (sessionId: SessionId) => string | undefined;
  /** The wait and floor alerts. */
  readonly inbox: InboxService;
  readonly mcp: AppMcpServer;
  /** The planner that `ask` and `access` share; the notices of leases and messages go through it, and the ask module drives it. */
  readonly delivery: NoticeDelivery;
  /** The live app-started count of `app-agents`. */
  readonly agents: AgentsService;
  /** Swarm callers, agents and `messaging`, for the message scope; the runtime, whose `background_tasks` events give the count of stream-json sessions. */
  readonly swarm: SwarmModuleService;
  /** The task starts, from which the message facts take a session's parent (`startedBy`). */
  readonly tasks: TasksService;
  /** The allow rules of the message tools at each PTY launch. */
  readonly launch: LaunchContributors;
  /** The broker that holds the requests of a swarm agent to message a task session it started (`message.reach`) and the user's grants. */
  readonly access: AccessBroker;
  /** Tells the sessions of the assistant apart. */
  readonly registry: AssistantRegistry;
}

export interface CoordModuleService {
  readonly leases: SessionLeaseService;
  /** The app's own work in the same queue: the check executor books through it (`review-check`). */
  readonly appLeases: AppLeases;
  readonly messages: MessageService;
  /** The lock directory of the machine (0050 section 14, amendment 3). */
  readonly machine: MachineLocks;
  /** The resource definitions of the profile. */
  readonly resources: ResourceStore;
  /** The state of the lock directory, its retries and the machine locks it swaps in when it opens. */
  readonly lockdir: LockdirService;
  /** Whether the requester started the task session (`task_start` or `swarm_start`): the relation that the access broker checks for `message.reach`. */
  startedTask(taskSessionId: SessionId, requesterSessionId: SessionId): boolean;
}

/** What the module reads from the machine; the tests replace it. */
export interface CoordIo extends MeasureIo {
  readonly clock: CoordClock;
  /** The folder of the built-in `disk-home`. */
  readonly homeDir: string;
  /** Opens the lock directory of the machine; default `createMachineLocks`. */
  readonly openMachineLocks?: (deps: MachineLocksDeps) => MachineLocksOpening;
}

/** Real time, with timers that do not keep the process alive. */
export const SYSTEM_CLOCK: CoordClock = {
  now: () => new Date(),
  setTimer: (ms, run) => {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

const DOCKER_DF_TIMEOUT_MS = 30_000;

function systemIo(agents: AgentsService): CoordIo {
  return {
    clock: SYSTEM_CLOCK,
    homeDir: homedir(),
    statfs: (path) => statfs(path),
    dockerDf: async (signal) => (await hostTools().run('docker', ['system', 'df', '--format', '{{json .}}'], { timeout: DOCKER_DF_TIMEOUT_MS, signal })).stdout,
    appStarted: () => agents.store.list({ states: ['running', 'waiting'] }).filter((record) => record.origin === 'app-started').length,
  };
}

/**
 * Coordination module (0050 section 5.14). It comes after swarm and right before review: it uses the shared `NoticeDelivery`,
 * posts inbox items, reads the app-started count of agents and the swarm runtime, and must exist before review, whose check
 * executor books through `appLeases`. It runs migration 1 of module `coord` (the resource, lease log and message tables) before
 * it builds anything, then builds the stored definitions (which write the built-in resources once), the lease log, the measurer,
 * whose first disk readings run in the background, the lock directory (`LockdirService` over `createMachineLocks`, which retries an
 * open that failed and swaps the lock directory in when it opens), the lease service over the
 * sessions and the message service (`createMessageService`). A request for a disk resource waits for the first reading, which
 * the lease service's sweep picks up. Session ends end leases; a stream-json session's `background_tasks` events give its count
 * for the idle rule; a removed folder takes its resources with it, and a removed leaf leaves the trusted senders. A sweep timer
 * polls the figures and checks the alerts. PTY launches get the allow rules of the message tools (`MessageLaunchContributor`). The
 * state of the lock directory reaches the window through `coord_lockdir_state` and `coord.lockdir_changed`. Dispose runs in
 * reverse: the timer stops; the measurer stops a Docker run and returns
 * the polls that wait for a disk reading; the commands go; the lease service ends the app holders and writes every lease that has
 * not ended to the history as ended `app_stopped`; the retries of the lock directory stop; the message service returns its waiting reads; the subscriptions go. Swarm
 * disposes after this module.
 */
export function init(ctx: ModuleContext, deps: CoordDeps, io: CoordIo = systemIo(deps.agents)): ModuleHandle<CoordModuleService> {
  // Every service reads the settings through this call on each use, so a change applies without a restart.
  const settings = () => resolveCoordSettings(deps.profile.settings().coord);
  // Every write of the `coord` settings passes through `write`. A change of `swarmMayMessageStartedTasks` to `never` ends the
  // requests that wait for the user's yes to a message to a task session.
  const profileSettings: CoordSettingsPort = {
    stored: () => deps.profile.settings().coord,
    write: (next) => {
      const before = settings().swarmMayMessageStartedTasks;
      deps.profile.store.updateSettings(deps.profile.id, { coord: next });
      if (before !== 'never' && resolveCoordSettings(next).swarmMayMessageStartedTasks === 'never') deps.access.withdrawAction('message.reach');
    },
  };
  const leafExists = (leafId: string): boolean => deps.tree.get(leafId)?.kind === 'leaf';
  const isAssistantLeaf = (leafId: string): boolean => deps.registry.isAssistantLeaf(leafId) || deps.registry.sessions().some(row => row.leafId === leafId);
  migrateCoord(ctx.db);
  const resources = new SqliteResourceStore(ctx.db, { homeDir: io.homeDir, now: () => io.clock.now(), isFolder: (id) => deps.tree.get(id)?.kind === 'folder' });
  const log = new SqliteLeaseLog(ctx.db, () => io.clock.now());
  const backgroundTasks = new BackgroundTaskCounts();
  const measurer = new CoordMeasurer({ clock: io.clock, resources, io, emit: (event) => ctx.events.emit(event) });
  void measurer.pollDisks();
  const openMachineLocks = io.openMachineLocks ?? createMachineLocks;
  const lockdir = new LockdirService({
    clock: io.clock,
    open: (reports) => openMachineLocks({ dataDir: ctx.dataDir, ...(ctx.profile === undefined ? {} : { profile: ctx.profile }), onError: reports.onError, onRecover: reports.onRecover }),
  });
  const machine = lockdir.machine;
  const folderWithin = (folderId: string, ancestorId: string): boolean => folderId === ancestorId || deps.tree.isWithin(folderId, ancestorId);
  const sessions = coordSessionsOf({ session: (id) => deps.sessions.get(id), folderOf: deps.folderOf, folderWithin, streamTasks: (id) => backgroundTasks.get(id) });
  const leases = new SessionLeaseService({ clock: io.clock, settings, resources, sessions, delivery: deps.delivery, measurer, machine, log });
  const facts = messageFactsOf({ sessions: deps.sessions, tree: deps.tree, isWithin: sessions.isWithin, swarm: deps.swarm, tasks: deps.tasks, isAssistantSession: (id) => deps.registry.isAssistantSession(id) });
  const messages = createMessageService({ db: ctx.db, clock: io.clock, settings, delivery: deps.delivery, facts, reach: brokerReachGrants(deps.access) });
  const emit = (event: CoordEvent): void => ctx.events.emit(event);

  const offs = [
    leases.subscribe((event) => {
      ctx.events.emit(event);
      // The disk figures follow each grant and release.
      if (event.type === 'coord.lease_changed' && (event.state === 'held' || event.state === 'ended') && event.resourceIds.some((id) => resources.get(id)?.measure.source === 'disk')) void measurer.pollDisks();
    }),
    messages.subscribe((event) => ctx.events.emit(event)),
    lockdir.subscribe((state) => ctx.events.emit({ type: 'coord.lockdir_changed', ...state })),
    deps.launch.register(new MessageLaunchContributor()),
    deps.access.register(
      createReachAccessHandler({
        messages,
        facts,
        // The same write and announcement as `coord_settings_set`.
        allowStartedTasks: () => void writeCoordSettings({ profileSettings, leafExists, isAssistantLeaf, emit }, { swarmMayMessageStartedTasks: 'allow' }),
      }),
    ),
    registerLockdirCommands(ctx.commands, lockdir),
    resources.subscribe((event) => {
      // The leases of a removed definition end in the same step as the removal.
      if (event.type === 'removed') leases.resourceRemoved(event.resourceId);
      // A figure read by another measure goes; a resource measured anew is read at once.
      measurer.forgetStale();
      const source = resources.get(event.resourceId)?.measure.source;
      if (source === 'disk') void measurer.pollDisks();
      else if (source === 'docker-disk') void measurer.pollDocker();
      ctx.events.emit({ type: 'coord.resource_changed', resourceId: event.resourceId });
    }),
    deps.swarm.runtime.subscribe((event) => backgroundTasks.observe(event)),
    deps.sessions.subscribe((event) => {
      if (event.type === 'session.exited') {
        backgroundTasks.forget(event.session.id);
        leases.sessionEnded(event.session.id);
        deps.access.withdrawTarget(event.session.id);
      } else if (event.type === 'session.closed') {
        backgroundTasks.forget(event.sessionId);
        leases.sessionEnded(event.sessionId);
        messages.sessionRemoved(event.sessionId);
        deps.access.withdrawTarget(event.sessionId);
      }
    }),
    deps.tree.subscribe((event) => {
      if (event.type !== 'tree.subtree_removed') return;
      resources.reload();
      const current = settings().trustedSenders;
      const pruned = pruneTrustedSenders(current, leafExists);
      if (pruned.length === current.length) return;
      // The same write and announcement as `coord_settings_set`: the pane reads the settings again on the event.
      profileSettings.write({ ...profileSettings.stored(), trustedSenders: pruned });
      ctx.events.emit({ type: 'coord.settings_changed', keys: ['trustedSenders'] });
    }),
  ];
  const alerts = new CoordAlerts({ inbox: deps.inbox, clock: io.clock, settings, resources, measurer, leases });
  const unregister = registerCoordCommands(
    ctx.commands,
    createLeaseHandlers({ leases, resources, settings, profileSettings, leafExists, isAssistantLeaf, homeDir: io.homeDir, emit }),
    createMessageHandlers({ messages, settings, access: deps.access, leafOf: (sessionId) => facts.session(sessionId)?.leafId }),
  );
  const sweep = new CoordSweep({ clock: io.clock, settings, measurer, alerts, leases });
  sweep.start();
  return {
    service: { leases, appLeases: leases.app, messages, machine, resources, lockdir, startedTask: (taskSessionId, requesterSessionId) => facts.session(taskSessionId)?.parentSessionId === requesterSessionId },
    dispose: () => {
      sweep.stop();
      measurer.dispose();
      unregister();
      leases.dispose();
      lockdir.dispose();
      messages.dispose();
      for (const off of offs) off();
    },
  };
}
