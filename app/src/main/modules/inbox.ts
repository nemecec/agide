import type { HookItemMapperDeps } from '../../core/inbox/HookItemMapper';
import { expireProcessQuestions } from '../../core/inbox/expireProcessQuestions';
import { statSync } from 'node:fs';
import { approvalPort } from '../../core/hooks/approvals/approvalPort';
import type { HeldApprovalBroker } from '../../core/hooks/approvals/HeldApprovalBroker';
import { TerminalDialogReminders } from '../../core/hooks/approvals/terminalDialogReminder';
import type { GateRecorder, HookEndpoint } from '../../core/hooks/index';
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
import type { PostRate } from '../../core/inbox/postRate';
import { startRetention } from '../../core/inbox/retention';
import type { Timers } from '../../core/inbox/ViewTracker';
import type { ProfileService } from '../../core/profile/index';
import type { SessionService } from '../../core/session/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

/** What the app writes on the card of a held permission request. */
export type AppLineOf = NonNullable<HookItemMapperDeps['appLine']>;

export interface InboxModuleHandle extends ModuleHandle<InboxService> {
  /** Sets the function that writes the app's text on the card of a held request; a second call replaces it. The answer takes it away. */
  setAppLine(line: AppLineOf): () => void;
}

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
  deps: { tree: TreeService; sessions: SessionService; hooks: HookEndpoint; approvals: HeldApprovalBroker; gates?: GateRecorder | undefined; profile: ProfileService; postRate?: PostRate },
): Promise<InboxModuleHandle> {
  const { tree, sessions, profile } = deps;
  const inbox = new SqliteInboxService(ctx.db, tree);
  expireProcessQuestions(inbox);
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
  // Held approvals of the hook broker (0043 section 4.2): the mapper marks their items, the broker resolves them and
  // posts the terminal-dialog reminder at the limit, and the reminder resolves on the session's next events.
  const reminders = new TerminalDialogReminders({ inbox, tree, sessions });
  let appLine: AppLineOf | undefined;
  const mapper = new HookItemMapper({
    inbox,
    tree,
    sessions,
    now,
    isInView: (sessionId) => views.isInView(sessionId),
    notifyNow: (item) => notifier.notifyNow(item),
    transcriptSize,
    approvals: deps.approvals,
    reminders,
    appLine: (sessionId, toolName, input) => appLine?.(sessionId, toolName, input),
    ...(deps.gates === undefined ? {} : { gates: deps.gates }),
  });
  mapper.dropStaleHolds();
  const disconnectApprovals = deps.approvals.connect(approvalPort({ inbox, sessions, reminders }));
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
      else if (event.type === 'session.exited') mapper.exited(event.session.id, event.exitCode, event.signal);
      else if (event.type === 'session.closed') mapper.forget(event.sessionId);
    }),
    ctx.events.on('session.mode_reported', (event) => mapper.modeReported(event.sessionId, event.reported.mode, event.launchMode)),
    disconnectApprovals,
    tree.subscribe((event) => {
      if (event.type !== 'tree.node_moved') return;
      const node = event.node;
      if (node.kind === 'leaf' && node.surfaceType === SESSION_SURFACE) inbox.moveSessionItems(node.surfaceId, node.parentId);
    }),
  ];

  const unregister = [
    registerInboxCommands(ctx.commands, { inbox, tree, context, views, ...(deps.postRate === undefined ? {} : { rate: deps.postRate }) }),
    registerTaskCommands(ctx.commands, { tasks, tree, events: ctx.events, onScheduleChanged: () => scheduler.tick() }),
    registerViewCommands(ctx.commands, createViewHandlers({ db: ctx.db, events: ctx.events, inbox, tree, sessions, tracker: views })),
  ];
  const endSummaries = registerSummaryCommands(ctx.commands, createSummaryHandlers({ db: ctx.db, events: ctx.events, inbox, tree, sessions, profile }));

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
    setAppLine: (line) => {
      appLine = line;
      return () => {
        if (appLine === line) appLine = undefined;
      };
    },
    dispose: async () => {
      offResume?.();
      stopRetention();
      scheduler.stop();
      views.dispose();
      const summariesEnded = endSummaries();
      for (const off of [...unregister, ...unsubscribers]) off();
      inbox.dispose();
      // The app exits after the disposal, and only the app kills a CLI that ignores the stop signal and removes what it writes until then.
      await summariesEnded;
    },
  };
}
