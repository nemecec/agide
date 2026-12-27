import { bookLine, lineMayGo } from './noticeGuard';
import type { SessionId, TextDelivery } from '../../session/types';
import type { DeliverySessions, Notice, NoticeDelivery, NoticeSource } from './types';

/** How long a typed line has to start a turn before the session counts as free for the next line. */
export const LINE_TURN_LIMIT_MS = 15_000;

/** How long a line that was refused waits for its next try when nothing reports a change: longer than the time an earlier text counts as on its way (`textSettleMs` of the session service). */
export const REFUSED_RETRY_MS = 2_500;

/** Why a session gets no line now: one is being typed, one was sent since the last idle, or a permission dialog could take the Enter. */
interface Hold {
  readonly kind: 'typing' | 'sent' | 'refused';
  /** Ends the hold when nothing else does; a line that is being typed always reports its end. */
  readonly timer?: ReturnType<typeof setTimeout>;
}

/**
 * The delivery planner of 0043 section 4.4, shared by asks, access requests, leases and messages. An idle PTY session gets
 * the notice line typed and submitted, an idle stream-json session gets it as a user message; a session that is busy, waiting,
 * starting, exited or unknown keeps it queued for the next `UserPromptSubmit` (as context) or the next idle. So does a PTY
 * session whose permission dialog can show while it reads idle: the notice waits for `retry`.
 *
 * One line per idle: after a line went to a session, further notices of that session wait until `flush` reports the
 * next idle. The typed line starts a turn, and the `UserPromptSubmit` of that turn takes the other queued notices as
 * context, so several answers never become several typed prompts in a row. A line that starts no turn (the session is
 * idle `LINE_TURN_LIMIT_MS` later) frees the session for the next line. A notice keeps its place in the queue until its
 * line was submitted, so a line that was stopped before the text or before the Enter comes again; the session service submits
 * a line that lies in the prompt alone, before any other text. A port that throws reports `failed` and
 * the notice is not queued again. The planner only ever sends the `noticeLine` and `contextLine` it was given, which
 * the owners make from their own record ids.
 */
/** A contextOnly notice waits for the next prompt. */
export class SessionNoticePlanner implements NoticeDelivery {
  private readonly queued = new Map<string, Notice>();
  private readonly deadlines = new Map<SessionId, { at: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly holds = new Map<SessionId, Hold>();
  /** The line that is being typed, per session. A notice that replaces another one with the same line is delivered by it too. */
  private readonly typing = new Map<SessionId, string>();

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

  submitted(sessionId: SessionId, text: string): void {
    for (const notice of this.queuedFor(sessionId)) {
      if (notice.noticeLine !== text) continue;
      this.queued.delete(notice.recordId);
      notice.onDelivered('notice');
    }
  }

  cancel(recordId: string): void {
    this.queued.delete(recordId);
  }

  takeContext(sessionId: SessionId): readonly { readonly recordId: string; readonly contextLine: string }[] {
    const taken = this.queuedFor(sessionId).filter((notice) => this.typing.get(sessionId) !== notice.noticeLine);
    for (const notice of taken) this.queued.delete(notice.recordId);
    for (const notice of taken) notice.onDelivered('context');
    return taken.map((notice) => ({ recordId: notice.recordId, contextLine: notice.contextLine }));
  }

  flush(sessionId: SessionId): void {
    if (this.holds.get(sessionId)?.kind !== 'typing') this.release(sessionId);
    this.deliverNext(sessionId);
  }

  retry(sessionId: SessionId, delayMs = 0): void {
    if (delayMs > 0) {
      clearTimeout(this.deadlines.get(sessionId)?.timer);
      const timer = setTimeout(() => {
        this.deadlines.delete(sessionId);
        this.retry(sessionId);
      }, delayMs);
      timer.unref?.();
      this.deadlines.set(sessionId, { at: Date.now() + delayMs, timer });
    }
    if (this.holds.get(sessionId)?.kind === 'refused') this.release(sessionId);
    this.deliverNext(sessionId);
  }

  /** The notices that wait for a session, oldest first. */
  queuedFor(sessionId: SessionId): Notice[] {
    return [...this.queued.values()].filter((notice) => notice.sessionId === sessionId);
  }

  private release(sessionId: SessionId): void {
    clearTimeout(this.holds.get(sessionId)?.timer);
    this.holds.delete(sessionId);
  }

  private hold(sessionId: SessionId, kind: 'sent' | 'refused'): void {
    const timer = setTimeout(() => this.flush(sessionId), kind === 'refused' ? REFUSED_RETRY_MS : LINE_TURN_LIMIT_MS);
    timer.unref?.();
    this.holds.set(sessionId, { kind, timer });
  }

  private deliverNext(sessionId: SessionId): void {
    if (Date.now() < (this.deadlines.get(sessionId)?.at ?? 0)) return;
    if (this.holds.has(sessionId)) return;
    const state = this.sessions.state(sessionId);
    if (state?.status !== 'idle') return;
    const notice = this.queuedFor(sessionId).find((queued) => queued.contextOnly !== true && lineMayGo(queued));
    if (notice === undefined) return;
    if (state.dialogPossible === true) {
      this.hold(sessionId, 'refused');
      return;
    }
    const ended = bookLine(notice);
    if (ended === undefined) return;
    try {
      if (state.launchPath === 'pty') {
        this.holds.set(sessionId, { kind: 'typing' });
        this.typing.set(sessionId, notice.noticeLine);
        this.sessions.typeLine(sessionId, notice.noticeLine, (delivery) => {
          this.typed(sessionId, notice.noticeLine, delivery);
          ended(delivery);
        }, notice.guard);
        return;
      }
      this.sessions.writeUserMessage(sessionId, notice.noticeLine);
    } catch {
      ended({ sent: false, typed: false, reason: 'the line could not start' });
      this.typing.delete(sessionId);
      this.holds.delete(sessionId);
      this.queued.delete(notice.recordId);
      notice.onDelivered('failed');
      this.deliverNext(sessionId);
      return;
    }
    ended({ sent: true });
    this.hold(sessionId, 'sent');
    this.queued.delete(notice.recordId);
    notice.onDelivered('stdin');
  }

  /** A notice that was cancelled while its line was typed, or replaced by one with another line, reports nothing. */
  private typed(sessionId: SessionId, line: string, delivery: TextDelivery): void {
    this.typing.delete(sessionId);
    this.hold(sessionId, delivery.sent ? 'sent' : 'refused');
    if (delivery.sent) this.submitted(sessionId, line);
  }
}
