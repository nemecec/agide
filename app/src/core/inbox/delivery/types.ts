import type { LaunchPath, SessionId, SessionStatus, TextDelivery, TypingGuard } from '../../session/types';

/**
 * The delivery of a decision or an answer to the session that waits for it after its call returned (0043 sections
 * 4.4 and 4.10). Asks and access requests share one planner. It takes a record id and the fixed lines that the app
 * made from the id; it never takes agent text. A notice is typed into an idle PTY session or written as a user
 * message to a stream-json session, or its context line reaches the model with the next `UserPromptSubmit` reply.
 */

export type NoticeDeliveryKind = 'notice' | 'stdin' | 'context' | 'failed';

/** The service that made a notice. */
export type NoticeSource = 'ask' | 'access' | 'coord' | 'assistant';

export interface Notice {
  /**
   * The id of the record the notice announces, an id the app made. The planner keys its queue by this id and a second notice
   * of an id replaces the first, so the services that use the planner never share an id: ask ids and access request ids are inbox
   * item ids, and a service without an inbox item gives its ids a prefix of its own.
   */
  readonly recordId: string;
  /**
   * Which service made the notice. The planner of `createNoticeDelivery` queues no notice for a session of the assistant unless
   * its source is `assistant` (0054 section 3.11).
   */
  readonly source?: NoticeSource;
  readonly sessionId: SessionId;
  /** Typed into an idle PTY, or a stdin user message. */
  readonly noticeLine: string;
  /** `UserPromptSubmit` `additionalContext`. */
  readonly contextLine: string;
  /** The planner never types the line; `takeContext` gives its context line with the next prompt. */
  readonly contextOnly?: true;
  /** A refusal keeps the notice queued; delivery checks again before text and Enter. */
  readonly guard?: TypingGuard;
  /** Books the line before typing. A missing booking or a throw keeps it queued. */
  reserve?(): ((delivery: TextDelivery) => void) | undefined;
  onDelivered(delivery: NoticeDeliveryKind): void;
}

export interface NoticeDelivery {
  /** Queues the notice, replacing a queued notice of the same record; delivers at once when the session is idle. */
  enqueue(notice: Notice): void;
  /** Drops the queued notice of the record, for example when the agent read the answer. */
  cancel(recordId: string): void;
  /** A `UserPromptSubmit` of the session: takes its queued notices as context lines and reports `context` for each. */
  takeContext(sessionId: SessionId): readonly { readonly recordId: string; readonly contextLine: string }[];
  /** The session became idle or resumed: delivers its queued notices. */
  flush(sessionId: SessionId): void;
  /**
   * What held the notices of an idle session back may be gone (its dialog closed, a subagent stopped): tries again, with no line
   * more per idle. With a delay no attempt types a line before it has passed; a prompt can take the notices as context meanwhile.
   */
  retry(sessionId: SessionId, delayMs?: number): void;
  /** A line that lay in the prompt of the session was submitted there: reports `notice` for the queued notice with this line. */
  submitted?(sessionId: SessionId, text: string): void;
}

export interface DeliveryState {
  readonly status: SessionStatus;
  readonly launchPath: LaunchPath;
  /** A permission dialog of the terminal can show whatever the status says, and an Enter would answer it. Never set for a stream-json session. */
  readonly dialogPossible?: boolean;
}

/** What the planner needs of the session service. */
export interface DeliverySessions {
  /** `undefined` for a session the service does not know. */
  state(sessionId: SessionId): DeliveryState | undefined;
  /**
   * Types the line as a prompt and submits it, unless a permission dialog can show just before the text or just before the Enter.
   * Reports how it ended to `ended`, at once or later; a line that cannot start throws.
   */
  typeLine(sessionId: SessionId, line: string, ended: (delivery: TextDelivery) => void, guard?: TypingGuard): void;
  /** Writes the line as a user message on the stdin of a stream-json session. */
  writeUserMessage(sessionId: SessionId, line: string): void;
}
