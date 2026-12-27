import type { NoticeDelivery } from '../../inbox/delivery/types';
import type { SessionId } from '../../session/types';
import { MESSAGE_LINES, MESSAGE_NOTICE_MINUTES, messageRecordId, type CoordClock } from '../types';

interface NoticeState {
  queued: boolean;
  lastDeliveredAt?: number;
  cancelDeferred?: () => void;
}

const SPACING_MS = MESSAGE_NOTICE_MINUTES * 60_000;

/**
 * The notice of unread messages (0050 section 5.6): one record per session, `msgs:<sessionId>` from the source `coord`, with the
 * fixed lines of `MESSAGE_LINES`. A notice that is still queued is replaced, so a flood gives one line. After a delivered notice
 * the next one waits until `MESSAGE_NOTICE_MINUTES` have passed, so senders cannot start turns of an idle session at their own rate.
 * Reading all messages cancels the waiting notice, so a notice that goes out at the end of the wait has messages behind it. A failed delivery
 * does not start the spacing.
 */
export class MessageNotices {
  private readonly states = new Map<SessionId, NoticeState>();

  constructor(
    private readonly deps: {
      readonly clock: CoordClock;
      readonly delivery: NoticeDelivery;
      readonly unreadCount: (sessionId: SessionId) => number;
    },
  ) {}

  /** A message for the session arrived. */
  notify(sessionId: SessionId): void {
    const state = this.stateOf(sessionId);
    const now = this.deps.clock.now().getTime();
    if (!state.queued && state.lastDeliveredAt !== undefined && now - state.lastDeliveredAt < SPACING_MS) {
      // A clock that stepped back would otherwise defer the notice by the length of the step.
      state.cancelDeferred ??= this.deps.clock.setTimer(Math.min(SPACING_MS, state.lastDeliveredAt + SPACING_MS - now), () => {
        delete state.cancelDeferred;
        this.enqueue(sessionId, state);
      });
      return;
    }
    this.enqueue(sessionId, state);
  }

  /** The session read its messages, or is gone: the queued or deferred notice goes. */
  cancel(sessionId: SessionId): void {
    this.deps.delivery.cancel(messageRecordId(sessionId));
    const state = this.states.get(sessionId);
    if (state === undefined) return;
    state.queued = false;
    state.cancelDeferred?.();
    delete state.cancelDeferred;
  }

  forget(sessionId: SessionId): void {
    this.cancel(sessionId);
    this.states.delete(sessionId);
  }

  dispose(): void {
    for (const sessionId of this.states.keys()) this.cancel(sessionId);
    this.states.clear();
  }

  private stateOf(sessionId: SessionId): NoticeState {
    const known = this.states.get(sessionId);
    if (known !== undefined) return known;
    const state: NoticeState = { queued: false };
    this.states.set(sessionId, state);
    return state;
  }

  private enqueue(sessionId: SessionId, state: NoticeState): void {
    state.cancelDeferred?.();
    delete state.cancelDeferred;
    if (this.deps.unreadCount(sessionId) === 0) return;
    state.queued = true;
    this.deps.delivery.enqueue({
      recordId: messageRecordId(sessionId),
      source: 'coord',
      sessionId,
      ...MESSAGE_LINES,
      onDelivered: (kind) => {
        state.queued = false;
        if (kind !== 'failed') state.lastDeliveredAt = this.deps.clock.now().getTime();
        else state.cancelDeferred ??= this.deps.clock.setTimer(SPACING_MS, () => {
          delete state.cancelDeferred;
          this.enqueue(sessionId, state);
        });
      },
    });
  }
}
