import { statSync } from 'node:fs';
import type { HookEndpoint } from '../../core/hooks/index';
import {
  createSummaryHandlers,
  createViewHandlers,
  registerSummaryCommands,
  registerViewCommands,
  HookItemMapper,
  InboxNotifier,
  ItemContext,
  registerInboxCommands,
  registerTaskCommands,
  Scheduler,
  SqliteInboxService,
  SqliteTaskStore,
  ViewTracker,
  type InboxService,
} from '../../core/inbox/index';
import { resolveInboxSettings } from '../../core/inbox/inboxSettings';
import { startRetention } from '../../core/inbox/retention';
import type { Timers } from '../../core/inbox/ViewTracker';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

const SESSION_SURFACE = 'claude-session';

/** Real timers that never keep the process alive. */
const unrefTimers: Timers = {
  setTimeout: (work, ms) => {
    const handle = setTimeout(work, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

function transcriptSize(path: string): number | undefined {
  try {
    return statSync(path).size;
  } catch {
    return undefined;
  }
}

/**
 * Inbox module. Owner: w-inbox.
 * The SQLite item store and the task store, the hook mapping from `session.hook` events, the `inbox_*`, `task_*`
 * and `reminder_*` commands, the notifier and the scheduler. The unread count reaches the profile registry and the
 * dock badge through `inbox.unread_changed` on the bus; the profile module owns both. A click on a notification
 * runs `inbox_open_item`, a wake from sleep ticks the scheduler, and done items older than the profile's
 * `inbox.retentionDays` are removed at the start and every 24 hours.
 */
export async function init(
  ctx: ModuleContext,
  deps: { tree: TreeService; sessions: SessionService; hooks: HookEndpoint; profile: ProfileService },
): Promise<ModuleHandle<InboxService>> {
  const { tree, sessions, profile } = deps;
  const inbox = new SqliteInboxService(ctx.db, tree);
  const tasks = new SqliteTaskStore(ctx.db, tree);
  const context = new ItemContext(ctx.db, tree, sessions);
  const views = new ViewTracker(inbox);
  const now = () => new Date();

  const notifier = new InboxNotifier({
    sink: { notify: (notification) => ctx.desktop?.notify(notification) },
    now,
    titleFor: (item) => `${profile.definition().name} - ${context.projectName(item) ?? 'Agide'}`,
    onOpen: (itemId) => void ctx.commands.invoke('inbox_open_item', { itemId }, { kind: 'ui' }),
  });
  const mapper = new HookItemMapper({
    inbox,
    tree,
    sessions,
    now,
    isInView: (sessionId) => views.isInView(sessionId),
    notifyNow: (item) => notifier.notifyNow(item),
    transcriptSize,
  });
  const scheduler = new Scheduler({
    db: ctx.db,
    store: tasks,
    inbox,
    tree,
    now,
    timers: unrefTimers,
    onWake: (items) => items.forEach((item) => notifier.notifyNow(item)),
    onError: (error) => console.error('scheduler:', error),
  });

  const unsubscribers = [
    inbox.subscribe((event) => {
      ctx.events.emit(event);
      if (event.type === 'inbox.unread_changed') return;
      notifier.onEvent(event);
      if (event.item.sessionId !== undefined && views.isInView(event.item.sessionId)) views.refresh();
    }),
    sessions.subscribe((event) => {
      if (event.type === 'session.hook') mapper.handle(event.sessionId, event.hookEvent, event.payload);
      else if (event.type === 'session.closed') mapper.forget(event.sessionId);
    }),
    tree.subscribe((event) => {
      if (event.type !== 'tree.node_moved') return;
      const node = event.node;
      if (node.kind === 'leaf' && node.surfaceType === SESSION_SURFACE) inbox.moveSessionItems(node.surfaceId, node.parentId);
    }),
  ];

  const unregister = [
    registerInboxCommands(ctx.commands, { inbox, tree, context, views }),
    registerTaskCommands(ctx.commands, { tasks, tree, events: ctx.events, onScheduleChanged: () => scheduler.tick() }),
    registerViewCommands(ctx.commands, createViewHandlers({ db: ctx.db, events: ctx.events, inbox, tree, sessions, tracker: views })),
    registerSummaryCommands(ctx.commands, createSummaryHandlers({ db: ctx.db, events: ctx.events, inbox, tree, sessions, profile })),
  ];

  ctx.events.emit({ type: 'inbox.unread_changed', count: inbox.unreadCount() });
  scheduler.start();
  const stopRetention = startRetention({
    inbox,
    now,
    retentionDays: () => resolveInboxSettings(profile.settings().inbox).retentionDays,
    timers: unrefTimers,
    onError: (error) => console.error('inbox retention:', error),
  });
  const offResume = ctx.desktop?.onResume?.(() => scheduler.tick());

  return {
    service: inbox,
    dispose: () => {
      offResume?.();
      stopRetention();
      scheduler.stop();
      views.dispose();
      for (const off of [...unregister, ...unsubscribers]) off();
      inbox.dispose();
    },
  };
}

