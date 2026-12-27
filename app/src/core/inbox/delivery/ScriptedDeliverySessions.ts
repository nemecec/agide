import type { LaunchPath, SessionId, SessionStatus, TextDelivery, TypingGuard } from '../../session/types';
import type { DeliverySessions, DeliveryState } from './types';

/** A `DeliverySessions` that tests drive: set a session's status, read what was typed or written. */
export class ScriptedDeliverySessions implements DeliverySessions {
  readonly guards: (TypingGuard | undefined)[] = [];
  readonly typed: { sessionId: SessionId; line: string }[] = [];
  readonly written: { sessionId: SessionId; line: string }[] = [];
  /** A thrown error stands for a terminal that no longer takes input. */
  failWith: Error | undefined;
  /** How a typed line ends; a function that answers nothing leaves the line on its way, and the test ends it with `end`. */
  typing: () => TextDelivery | undefined = () => ({ sent: true });
  private readonly open: ((delivery: TextDelivery) => void)[] = [];
  private readonly known = new Map<SessionId, DeliveryState>();

  set(sessionId: SessionId, status: SessionStatus, launchPath: LaunchPath = 'pty', dialogPossible = false): void {
    this.known.set(sessionId, { status, launchPath, dialogPossible });
  }

  state(sessionId: SessionId): DeliveryState | undefined {
    return this.known.get(sessionId);
  }

  typeLine(sessionId: SessionId, line: string, ended: (delivery: TextDelivery) => void, guard?: TypingGuard): void {
    this.guards.push(guard);
    if (this.failWith) throw this.failWith;
    this.typed.push({ sessionId, line });
    const delivery = this.typing();
    if (delivery === undefined) this.open.push(ended);
    else ended(delivery);
  }

  /** Ends the oldest line that is on its way. */
  end(delivery: TextDelivery): void {
    this.open.shift()?.(delivery);
  }

  writeUserMessage(sessionId: SessionId, line: string): void {
    if (this.failWith) throw this.failWith;
    this.written.push({ sessionId, line });
  }
}
