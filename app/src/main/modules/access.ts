import { registerAccessCommands, resolveAccessSettings, type AccessBroker } from '../../core/access/index';
import { ACCESS_TEST_HOOK_KEY, createAccessTestHook } from '../../core/access/accessTestHook';
import { createAccessHandlers } from '../../core/access/createAccessHandlers';
import { SqliteAccessBroker } from '../../core/access/SqliteAccessBroker';
import type { NoticeDelivery } from '../../core/inbox/index';
import type { InboxService } from '../../core/inbox/index';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
import type { Database } from '../../core/store/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

export interface AccessDeps {
  readonly inbox: InboxService;
  readonly sessions: SessionService;
  readonly profile: ProfileService;
  readonly delivery: NoticeDelivery;
  /** The tree for the broker's own folder check before each action runs; the owners check the folder as well. */
  readonly tree?: TreeService;
}

/** The SQLite broker on the app database, over the inbox items, the shared notice planner and the sessions' state. */
export function createAccessBroker(db: Database, deps: AccessDeps): SqliteAccessBroker {
  const { inbox, sessions, profile, delivery, tree } = deps;
  return new SqliteAccessBroker({
    db,
    inbox,
    delivery,
    settings: () => resolveAccessSettings(profile.settings().access),
    sessionTitle: (sessionId) => sessions.get(sessionId)?.title,
    isLive: (sessionId) => {
      const status = sessions.get(sessionId)?.status;
      return status !== undefined && status !== 'exited';
    },
    ...(tree === undefined ? {} : { inScope: (target, folderId) => tree.get(target.nodeId) !== undefined && tree.isWithin(target.nodeId, folderId) }),
  });
}

/**
 * Access module (0043 section 4.10). Owner: w-access. It follows `inbox`, whose items announce the requests and whose table
 * the request table refers to. The owners of notes and mounts (0044) register their actions on the broker. A session's
 * grants end and its pending reads and removals expire when its process exits; when it is closed, its open changes and
 * writes stay for the user, and no notice of a decision is queued for it. Hidden end-to-end runs get a test hook
 * under `__agideAccess` that puts a fake action in the place of an owner.
 */
export function init(ctx: ModuleContext, deps: AccessDeps): ModuleHandle<AccessBroker> {
  const broker = createAccessBroker(ctx.db, deps);
  const testing = process.env['AGIDE_HIDDEN'] === '1' ? createAccessTestHook(broker) : undefined;
  if (testing) (globalThis as Record<string, unknown>)[ACCESS_TEST_HOOK_KEY] = testing.hook;
  const unsubscribers = [
    broker.subscribe((record) =>
      ctx.events.emit({ type: 'access.request_changed', requestId: record.requestId, state: record.state, callState: record.callState, delivery: record.delivery }),
    ),
    broker.subscribeGrants((sessionId) => ctx.events.emit({ type: 'access.grants_changed', sessionId })),
    deps.sessions.subscribe((event) => {
      if (event.type === 'session.exited') broker.sessionEnded(event.session.id);
      else if (event.type === 'session.closed') broker.sessionClosed(event.sessionId);
    }),
    registerAccessCommands(ctx.commands, createAccessHandlers({ broker, settings: () => resolveAccessSettings(deps.profile.settings().access) })),
  ];
  return {
    service: testing?.broker ?? broker,
    dispose: () => {
      for (const off of unsubscribers) off();
      broker.dispose();
      if (testing) delete (globalThis as Record<string, unknown>)[ACCESS_TEST_HOOK_KEY];
    },
  };
}
