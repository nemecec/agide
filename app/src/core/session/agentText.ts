import type { SessionInfo, SessionStatus } from './types';

/**
 * The start of every line that `session_send_text` types for an agent (0043 section 16) and of every message that
 * `swarm_send` sends from an agent to a swarm agent. Behind it a slash command, the `!` of bash mode or the `#` of memory
 * is plain prompt text, and the receiving model reads that the text is not the user's. The transcript scan of the session
 * references relies on a sender of agent text doing one of these: it starts the text with this prefix, it types
 * a notice template that holds only an id that the app made, or it puts the agent-derived text inside an untrusted-data
 * block (`untrustedDataBlock` in `core/coord/untrusted.ts`). Text that the app composes and types, such as a send-back, has
 * its agent-derived parts in blocks. A new sender must do one of them.
 */
export const AGENT_TEXT_PREFIX = 'Message from another agent session (not the user): ';
/**
 * The longest text of `session_send_text`, for every caller, in UTF-16 code units (what zod's `max` counts), as for a
 * `swarm_send` message.
 */
export const AGENT_TEXT_MAX = 8_000;

/**
 * Controls (C0, DEL, C1), format characters (bidirectional controls, invisible marks, the byte order mark, the tag
 * characters, of which the unassigned ones too), lone surrogates and the line and paragraph separators.
 */
const REFUSED = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\u{e0000}-\u{e007f}]/u;
/** The zero width non-joiner and joiner: scripts and emoji sequences need them. */
const JOINERS = /[\u200c\u200d]/gu;

/** The line typed for an agent's `text`. */
export function agentLine(text: string): string {
  return `${AGENT_TEXT_PREFIX}${text}`;
}

/**
 * Why `text` may not be typed for an agent into a session of `launchPath`, or `undefined` when it may (0043 section 7).
 * An agent types plain text on one line into a terminal, so it presses no key such as Esc, Shift+Tab, Ctrl+C or Enter.
 * A stream-json session takes the text as one JSON user message, where a newline presses no key.
 */
export function agentTextRefusal(text: string, launchPath: SessionInfo['launchPath']): string | undefined {
  const stream = launchPath === 'stream-json';
  const checked = (stream ? text.replaceAll('\n', '') : text).replace(JOINERS, '');
  if (!REFUSED.test(checked)) return undefined;
  return stream
    ? 'the text holds a control, format or separator character other than a newline, or a lone surrogate (such as an escape, a tab, a bidirectional mark or the line separator); an agent sends plain text only'
    : 'the text holds a control, format or separator character, or a lone surrogate (such as an escape, a newline, a bidirectional mark or the line separator); an agent types plain text on one line into a terminal session';
}

const NOT_IDLE: Readonly<Record<Exclude<SessionStatus, 'idle'>, string>> = {
  busy: 'the session is working on a turn; send the text once it is idle',
  starting: 'the session is starting; send the text once it is idle',
  waiting: 'the session waits on a permission request, which only the user answers',
  exited: 'the session is not running',
};

/** What the app knows of a session beyond its status: a permission dialog that may show, a subagent that runs. */
export interface AgentTargetState {
  /** A permission request of the session waits for the user (`HeldApprovalBroker.holdsDialog`). */
  readonly dialogOpen: boolean;
  /** A subagent of a terminal session runs (`PtySessionService.subagentRunning`); false for a stream-json session. */
  readonly subagentRunning: boolean;
}

/**
 * Why an agent may not type into `target` now, or `undefined` when it may (0043 section 16): only into another session, under
 * `typingRefusal`. The command checks it before the typing and again just before the text and just before the Enter.
 */
export function agentTargetRefusal(callerSessionId: string, target: Pick<SessionInfo, 'id' | 'status'>, state: AgentTargetState): string | undefined {
  if (target.id === callerSessionId) return 'an agent cannot type into its own session';
  return typingRefusal(target, state);
}

/**
 * Why no text may be typed into `target` now but the user's own, or `undefined` when it may: the session waits at its prompt
 * (`idle`), has no permission request open for the user and no subagent that runs (terminal sessions), since the dialog of a
 * subagent can show while the session reads idle. The text of agents and the notice lines of the app share it.
 */
export function typingRefusal(target: Pick<SessionInfo, 'status'>, { dialogOpen, subagentRunning }: AgentTargetState): string | undefined {
  if (target.status !== 'idle') return NOT_IDLE[target.status];
  if (dialogOpen) return 'a permission request of the session waits for the user, who alone answers it';
  if (subagentRunning) return 'a subagent of the session still runs, and its permission dialog can show while the session reads idle; send the text once the subagent has stopped';
  return undefined;
}
