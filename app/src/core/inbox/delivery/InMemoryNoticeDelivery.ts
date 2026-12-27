import { bookLine, lineMayGo } from './noticeGuard';
import type { SessionId } from '../../session/types';
import type { DeliverySessions, Notice, NoticeDelivery, NoticeDeliveryKind } from './types';

/**
 * The planner of the table in 0043 section 4.4 over a `DeliverySessions` port: an idle PTY session gets the notice
 * line typed, an idle stream-json session gets it as a user message, a busy, waiting, starting or exited session
 * keeps it queued for `flush` or the next `UserPromptSubmit`, and so does a PTY session whose permission dialog can show and
 * one that refused the line. A line is typed once until it ends. A failure of the port reports `failed`.
 */
/** A contextOnly notice waits for the next prompt. */
export class InMemoryNoticeDelivery implements NoticeDelivery {
  private readonly queued = new Map<string, Notice>();
  /** The records whose line is being typed. */
  private readonly typing = new Set<string>();

  constructor(private readonly sessions: DeliverySessions) {}

  enqueue(notice: Notice): void {
    this.queued.set(notice.recordId, notice);
    this.deliver(notice);
  }

  cancel(recordId: string): void {
    this.queued.delete(recordId);
  }

  takeContext(sessionId: SessionId): readonly { readonly recordId: string; readonly contextLine: string }[] {
    const taken = [...this.queued.values()].filter((notice) => notice.sessionId === sessionId);
    for (const notice of taken) {
      this.queued.delete(notice.recordId);
      notice.onDelivered('context');
    }
    return taken.map((notice) => ({ recordId: notice.recordId, contextLine: notice.contextLine }));
  }

  flush(sessionId: SessionId): void {
    for (const notice of [...this.queued.values()]) if (notice.sessionId === sessionId) this.deliver(notice);
  }

  retry(sessionId: SessionId): void {
    this.flush(sessionId);
  }

  private deliver(notice: Notice): void {
    if (notice.contextOnly === true) return;
    const state = this.sessions.state(notice.sessionId);
    if (state?.status !== 'idle') return;
    if (state.dialogPossible === true || this.typing.has(notice.recordId)) return;
    if (!lineMayGo(notice)) return;
    const ended = bookLine(notice);
    if (ended === undefined) return;
    const delivered = (how: NoticeDeliveryKind): void => {
      this.queued.delete(notice.recordId);
      notice.onDelivered(how);
    };
    try {
      if (state.launchPath === 'pty') {
        this.typing.add(notice.recordId);
        this.sessions.typeLine(notice.sessionId, notice.noticeLine, (delivery) => {
          this.typing.delete(notice.recordId);
          // A notice that was cancelled, taken as context or replaced by one with another line meanwhile reports nothing.
          if (delivery.sent && this.queued.get(notice.recordId)?.noticeLine === notice.noticeLine) delivered('notice');
          ended(delivery);
        }, notice.guard);
      } else this.sessions.writeUserMessage(notice.sessionId, notice.noticeLine);
    } catch {
      ended({ sent: false, typed: false, reason: 'the line could not start' });
      this.typing.delete(notice.recordId);
      delivered('failed');
      return;
    }
    if (state.launchPath !== 'pty') {
      ended({ sent: true });
      delivered('stdin');
    }
  }
}
