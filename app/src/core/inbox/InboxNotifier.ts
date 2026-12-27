import type { InboxEvent, InboxItem } from './types';

export interface NotifierSink {
  notify(notification: { title: string; body: string; onClick?: () => void }): void;
}

/** The reminder that a permission dialog waits in a terminal (0043 section 4.2). One notification per expiry, whatever else the session notified. */
export const TERMINAL_DIALOG_ORIGIN = 'hooks:terminal_dialog';

export interface InboxNotifierOptions {
  readonly sink: NotifierSink;
  readonly now: () => Date;
  /** Profile name and project name for the title. */
  readonly titleFor: (item: InboxItem) => string;
  /** Shows only the titles when false. */
  readonly showBody?: boolean;
  readonly throttleMs?: number;
  /** Runs when the user clicks a notification, with the id of its item; the module opens the item. */
  readonly onOpen?: (itemId: string) => void;
}

const THROTTLE_MS = 60_000;
/** Reminders that notify in one window, whatever their schedules. Many can be due at once, as after a long absence. */
const REMINDER_LIMIT = 5;

/** What shares one throttle window: a session, the runs of one schedule, or everything else without a session. */
function throttleKey(item: InboxItem): string {
  if (item.sessionId !== undefined) return `session:${item.sessionId}`;
  if (item.source === 'scheduler') return `schedule:${(item.payload as { scheduleId?: string } | undefined)?.scheduleId ?? item.id}`;
  return '';
}

/**
 * Decides which items raise a macOS notification (0021 sections 8 and 10). Items from agents, the app and the
 * scheduler notify when created. Hook items notify only on request, after the prompt signal that shows the
 * user has not answered, except failures and alerts. Low urgency never notifies, and `status` items only at high.
 * One notification per session per throttle window, and one per schedule for reminders, which belong to no session, up to
 * a limit for all of them; the terminal-dialog reminder is exempt and does not use the window up.
 */
export class InboxNotifier {
  private readonly lastByKey = new Map<string, number>();
  private reminders: number[] = [];

  constructor(private readonly options: InboxNotifierOptions) {}

  onEvent(event: InboxEvent): void {
    if (event.type !== 'inbox.item_changed') return;
    if (event.change !== 'created' && event.change !== 'coalesced') return;
    if (this.notifiesOnArrival(event.item)) this.notifyNow(event.item);
  }

  /** Notifies for an item that waited for a later signal. */
  notifyNow(item: InboxItem): void {
    if (item.urgency === 'low' || item.state !== 'new') return;
    if (item.kind === 'status' && item.urgency !== 'high' && item.origin !== 'hook:Stop') return;
    if (item.origin !== TERMINAL_DIALOG_ORIGIN) {
      const key = throttleKey(item);
      const now = this.options.now().getTime();
      const last = this.lastByKey.get(key);
      // A clock that goes back ends the window.
      const inWindow = (at: number): boolean => at <= now && now - at < (this.options.throttleMs ?? THROTTLE_MS);
      if (last !== undefined && inWindow(last)) return;
      if (item.source === 'scheduler') {
        this.reminders = this.reminders.filter(inWindow);
        if (this.reminders.length >= REMINDER_LIMIT) return;
        this.reminders.push(now);
      }
      this.lastByKey.set(key, now);
    }
    const { onOpen } = this.options;
    this.options.sink.notify({
      title: this.options.titleFor(item),
      body: this.options.showBody === false ? '' : item.message,
      ...(onOpen === undefined ? {} : { onClick: () => onOpen(item.id) }),
    });
  }

  private notifiesOnArrival(item: InboxItem): boolean {
    if (item.source !== 'hook') return true;
    return item.kind === 'failure' || item.kind === 'alert';
  }
}
