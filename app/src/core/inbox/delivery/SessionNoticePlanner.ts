import type { SessionId } from '../../session/types';
import type { DeliverySessions, Notice, NoticeDelivery, NoticeSource } from './types';

/** How long a typed line has to start a turn before the session counts as free for the next line. */
export const LINE_TURN_LIMIT_MS = 15_000;

/**
 * The delivery planner of 0043 section 4.4, shared by asks and access requests. An idle PTY session gets the notice
 * line typed and submitted, an idle stream-json session gets it as a user message; a session that is busy, waiting,
 * starting, exited or unknown keeps it queued for the next `UserPromptSubmit` (as context) or the next idle.
 *
 * One line per idle: after a line went to a session, further notices of that session wait until `flush` reports the
 * next idle. The typed line starts a turn, and the `UserPromptSubmit` of that turn takes the other queued notices as
 * context, so several answers never become several typed prompts in a row. A line that starts no turn (the session is
 * still idle `LINE_TURN_LIMIT_MS` later) frees the session for the next line. A port that throws reports `failed` and
 * the notice is not queued again. The planner only ever sends the `noticeLine` and `contextLine` it was given, which
 * the owners make from their own record ids.
 */
/** A contextOnly notice waits for the next prompt. */
export class SessionNoticePlanner implements NoticeDelivery {
  private readonly queued = new Map<string, Notice>();
  /** Sessions that got a line since their last idle, with the timer that frees them when the line started no turn. */
  private readonly sent = new Map<SessionId, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly sessions: DeliverySessions,
    /** False for a notice this session does not take; the planner then reports `failed` and queues nothing. */
    private readonly accepts: (sessionId: SessionId, source: NoticeSource | undefined) => boolean = () => true,
  ) {}

  enqueue(notice: Notice): void {
    if (!this.accepts(notice.sessionId, notice.source)) return notice.onDelivered('failed');
    this.queued.set(notice.recordId, notice);
    this.deliverNext(notice.sessionId);
  }

  cancel(recordId: string): void {
    this.queued.delete(recordId);
  }

  takeContext(sessionId: SessionId): readonly { readonly recordId: string; readonly contextLine: string }[] {
    const taken = this.queuedFor(sessionId);
    for (const notice of taken) this.queued.delete(notice.recordId);
    for (const notice of taken) notice.onDelivered('context');
    return taken.map((notice) => ({ recordId: notice.recordId, contextLine: notice.contextLine }));
  }

  flush(sessionId: SessionId): void {
    this.release(sessionId);
    this.deliverNext(sessionId);
  }

  /** The notices that wait for a session, oldest first. */
  queuedFor(sessionId: SessionId): Notice[] {
    return [...this.queued.values()].filter((notice) => notice.sessionId === sessionId);
  }

  private release(sessionId: SessionId): void {
    clearTimeout(this.sent.get(sessionId));
    this.sent.delete(sessionId);
  }

  private deliverNext(sessionId: SessionId): void {
    if (this.sent.has(sessionId)) return;
    const state = this.sessions.state(sessionId);
    if (state?.status !== 'idle') return;
    const notice = this.queuedFor(sessionId).find((queued) => queued.contextOnly !== true);
    if (notice === undefined) return;
    this.queued.delete(notice.recordId);
    try {
      if (state.launchPath === 'pty') this.sessions.typeLine(sessionId, notice.noticeLine);
      else this.sessions.writeUserMessage(sessionId, notice.noticeLine);
    } catch {
      notice.onDelivered('failed');
      this.deliverNext(sessionId);
      return;
    }
    const timer = setTimeout(() => this.flush(sessionId), LINE_TURN_LIMIT_MS);
    timer.unref?.();
    this.sent.set(sessionId, timer);
    notice.onDelivered(state.launchPath === 'pty' ? 'notice' : 'stdin');
  }
}
