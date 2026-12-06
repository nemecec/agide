import { homedir } from 'node:os';
import type { AgentsService } from '../../core/agents/index';
import {
  DEFAULT_BUILTINS,
  InMemoryLeaseService,
  builtinDefinition,
  registerCoordCommands,
  resolveCoordSettings,
  type AppLeases,
  type CoordClock,
  type LeaseService,
  type MachineLocks,
  type MessageService,
  type ResourceDefinition,
  type ResourceSource,
} from '../../core/coord/index';
import { createLeaseHandlers } from '../../core/coord/leases/createLeaseHandlers';
import { createMachineLocks } from '../../core/coord/lockdir/createMachineLocks';
import { createMessageHandlers } from '../../core/coord/messages/createMessageHandlers';
import { createMessageService } from '../../core/coord/messages/createMessageService';
import type { InboxService, NoticeDelivery } from '../../core/inbox/index';
import type { AppMcpServer } from '../../core/mcp/index';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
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
  /** The wait and floor alerts. */
  readonly inbox: InboxService;
  readonly mcp: AppMcpServer;
  /** The planner that `ask` and `access` share; the notices of leases and messages go through it. */
  readonly delivery: NoticeDelivery;
  /** The live app-started count of `app-agents`. */
  readonly agents: AgentsService;
  /** Swarm callers, agents and `messaging`, for the message scope; the runtime, whose `background_tasks` events w-leases reads. */
  readonly swarm: SwarmModuleService;
  /** The task starts, from which the message facts take a session's parent (`startedBy`). */
  readonly tasks: TasksService;
}

export interface CoordModuleService {
  readonly leases: LeaseService;
  /** The app's own work in the same queue: the check executor books through it (`review-check`). */
  readonly appLeases: AppLeases;
  readonly messages: MessageService;
  /** The lock directory of the machine (0050 section 14, amendment 3). */
  readonly machine: MachineLocks;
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

/**
 * Coordination module (0050 section 5.14). It comes after swarm and right before review: it uses the shared `NoticeDelivery`,
 * posts inbox items, reads the app-started count of agents and the swarm facts, and must exist before review, whose check
 * executor books through `appLeases`. This stub stands in for the pieces the builders fill: the leases live in the in-memory
 * service over the built-in definitions, no figure is measured, the messages come from `createMessageService` (w-messages), the
 * lock directory from `createMachineLocks` (w-lockdir), the idle facts from `SessionInfo.statusSince` and `backgroundTasks`, the
 * message facts from `coordFacts.ts` (w-messages, which gets the swarm and tasks services here), and the commands are registered
 * with the handlers of `createLeaseHandlers` and `createMessageHandlers`, which answer `not_built`. Migration 1 of module `coord` holds the lease and the message tables; w-leases runs it here before it calls either factory, once it builds the stores. Dispose runs in reverse: the
 * commands go, app holders end with `app_stopped`, waiting reads return, then swarm disposes.
 */
export function init(ctx: ModuleContext, deps: CoordDeps): ModuleHandle<CoordModuleService> {
  const settings = () => resolveCoordSettings(deps.profile.settings().coord);
  const definitions: readonly ResourceDefinition[] = DEFAULT_BUILTINS.map((id, rank) => builtinDefinition(id, homedir(), rank));
  const resources: ResourceSource = { list: () => definitions };
  const machine = createMachineLocks({ dataDir: ctx.dataDir, ...(ctx.profile === undefined ? {} : { profile: ctx.profile }) });
  const folderOf = (sessionId: string) => deps.sessions.get(sessionId)?.folderId;
  const isWithin = (sessionId: string, folderId: string): boolean => {
    const folder = folderOf(sessionId);
    return folder !== undefined && (folder === folderId || deps.tree.isWithin(folder, folderId));
  };
  const leaseService = new InMemoryLeaseService({
    clock: SYSTEM_CLOCK,
    settings,
    resources,
    sessions: {
      info: (sessionId) => {
        const session = deps.sessions.get(sessionId);
        if (session === undefined) return undefined;
        const idleSince = session.status === 'idle' ? session.statusSince : undefined;
        // An unknown count counts as none: a `Stop` without the list, and every stream-json session (swarm agents) until w-leases
        // forwards their `background_tasks` runtime event. The idle rule asks before it ends a lease, so a holder with a running
        // background task can still answer with a renewal; probe P88 settles whether `Stop` always carries the list.
        return { title: session.title, status: session.status, backgroundTasks: session.backgroundTasks ?? 0, ...(idleSince === undefined ? {} : { idleSince }) };
      },
      isWithin,
    },
    delivery: deps.delivery,
    measurer: { figure: () => undefined },
    machine,
  });
  const messages = createMessageService({
    db: ctx.db,
    clock: SYSTEM_CLOCK,
    settings,
    delivery: deps.delivery,
    facts: messageFactsOf({ sessions: deps.sessions, tree: deps.tree, isWithin, swarm: deps.swarm, tasks: deps.tasks }),
  });
  const offEvents = [leaseService.subscribe((event) => ctx.events.emit(event)), messages.subscribe((event) => ctx.events.emit(event))];
  const unregister = registerCoordCommands(ctx.commands, createLeaseHandlers({ leases: leaseService, resources, settings }), createMessageHandlers({ messages, settings }));
  return {
    service: { leases: leaseService, appLeases: leaseService.app, messages, machine },
    dispose: () => {
      unregister();
      for (const off of offEvents) off();
      leaseService.dispose();
      messages.dispose();
    },
  };
}
