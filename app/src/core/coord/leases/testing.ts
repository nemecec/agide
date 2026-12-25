import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import type { Notice, NoticeDelivery } from '../../inbox/delivery/types';
import { openStore, type Database } from '../../store/Store';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { FakeClock, FakeCoordWorld, FakeMeasurer, FakeResources, recordingDelivery } from '../fakes';
import type { LeaseHarness, LeaseHarnessOptions } from '../leaseServiceContract';
import type { MachineLocks } from '../machineLocks';
import { DEFAULT_COORD_SETTINGS, type CoordSettings } from '../settings';
import type { CoordClock, CoordSessions, Measurer, ResourceSource } from '../types';
import { SessionLeaseService } from './SessionLeaseService';
import { BackgroundTaskCounts, coordSessionsOf } from './sessionPorts';
import { SqliteLeaseLog } from './SqliteLeaseLog';
import { migrateCoord } from './SqliteResourceStore';

/** A profile database with the tree and the tables of module `coord`, in memory. */
export function coordDatabase(): Database {
  const db = openStore(':memory:');
  new SqliteTreeService(db);
  migrateCoord(db);
  return db;
}

/**
 * The scripted sessions of the contract suites seen through the session port of the module: the world answers as the session
 * service does (status, the time of the last change, the `Stop` count of a PTY session, the launch path), and the port turns
 * that into what the lease service reads. The world keeps the folders of its sessions itself, so the session's folder stands
 * for the session and the folder test asks the world. A stream-json session's count comes through `BackgroundTaskCounts`, fed
 * from the world as the runtime's `background_tasks` events would feed it.
 */
export function worldSessions(world: FakeCoordWorld): CoordSessions {
  const counts = new BackgroundTaskCounts();
  return coordSessionsOf({
    session: (sessionId) => {
      const info = world.info(sessionId);
      const state = world.state(sessionId);
      if (info === undefined || state === undefined) return undefined;
      const streamed = state.launchPath === 'stream-json';
      if (streamed) counts.observe({ type: 'background_tasks', sessionId, tasks: Array.from({ length: info.backgroundTasks }, (_, index) => ({ task_id: `t${index}` })) });
      return {
        title: info.title,
        status: info.status,
        launchPath: state.launchPath,
        ...(info.idleSince === undefined ? {} : { statusSince: info.idleSince }),
        ...(streamed ? {} : { backgroundTasks: info.backgroundTasks }),
      };
    },
    folderOf: (sessionId) => sessionId,
    folderWithin: (sessionId, folderId) => world.isWithin(sessionId, folderId),
    streamTasks: (sessionId) => counts.get(sessionId),
  });
}

/** The session-backed lease service over the fakes of the contract suite, with a lease log on its own database. */
export function sessionLeaseService(deps: {
  readonly clock: CoordClock;
  readonly settings: () => CoordSettings;
  readonly world: FakeCoordWorld;
  readonly resources: ResourceSource;
  readonly measurer: Measurer;
  readonly delivery: NoticeDelivery;
  readonly machine?: MachineLocks;
  readonly db?: Database;
}): SessionLeaseService {
  const db = deps.db ?? coordDatabase();
  return new SessionLeaseService({
    clock: deps.clock,
    settings: deps.settings,
    resources: deps.resources,
    sessions: worldSessions(deps.world),
    delivery: deps.delivery,
    measurer: deps.measurer,
    ...(deps.machine === undefined ? {} : { machine: deps.machine }),
    log: new SqliteLeaseLog(db, () => deps.clock.now()),
  });
}

/** The harness of `describeLeaseServiceContract` for the session-backed service. */
export function sessionHarness(options: LeaseHarnessOptions = {}): LeaseHarness {
  const clock = options.clock ?? new FakeClock();
  const world = new FakeCoordWorld(clock);
  const measurer = new FakeMeasurer(clock);
  const resources = new FakeResources();
  const notices: Notice[] = [];
  const delivery = recordingDelivery(new InMemoryNoticeDelivery(world), notices);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const service = sessionLeaseService({ clock, settings: () => settings, world, resources, measurer, delivery, ...(options.machine === undefined ? {} : { machine: options.machine }) });
  return { service, app: service.app, clock, world, measurer, resources, delivery, notices, settings };
}
