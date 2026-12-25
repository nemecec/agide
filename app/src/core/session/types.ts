import type { Unsubscribe } from '../events/EventBus';
import { MODE_ORDER } from '../permissions/modes';
import type { NodeId } from '../tree/types';

/** The Claude session id. The app chooses it and passes it with `--session-id`, so it is known before launch. */
export type SessionId = string;

/**
 * - `starting`: process spawned, no `SessionStart` hook yet.
 * - `idle`: waiting for the user (after `SessionStart` or `Stop`).
 * - `busy`: a turn runs (after `UserPromptSubmit`).
 * - `waiting`: a permission prompt is open (after `PermissionRequest`).
 * - `exited`: the process ended; `resume` starts a new process on the same session id.
 */
export type SessionStatus = 'starting' | 'idle' | 'busy' | 'waiting' | 'exited';

/** Decision 0004: user-facing sessions run the TUI in a PTY; app-started background agents use stream-json. */
export type LaunchPath = 'pty' | 'stream-json';

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';

/** The mode the session itself reported in an authenticated hook request (0043 section 4.3). */
export interface ReportedMode {
  readonly mode: PermissionMode;
  readonly at: string;
  /** `http`: an authenticated hook request; payload files of `inbox-dir` are never a source. */
  readonly transport: 'http';
}

/** The index of a mode in `MODE_ORDER`: strictest first, bypass last. */
export const MODE_RANK: Readonly<Record<PermissionMode, number>> = Object.fromEntries(MODE_ORDER.map((mode, rank) => [mode, rank])) as Record<PermissionMode, number>;

export interface SessionInfo {
  readonly id: SessionId;
  /** The folder the session belongs to. The app MCP server scopes this session's tool calls to it. */
  readonly folderId: NodeId;
  readonly title: string;
  readonly cwd: string;
  readonly launchPath: LaunchPath;
  /** The mode passed with `--permission-mode` at the latest launch; `setPermissionMode` changes it for the next one. */
  readonly permissionMode: PermissionMode;
  readonly status: SessionStatus;
  readonly createdAt: string;
  readonly exitCode?: number | null;
  /** The latest mode the session reported over `http`. A reported mode at or below the launch mode's rank is stored for the next launch; a looser one is shown and never stored (0043 section 4.3). */
  readonly reportedMode?: ReportedMode;
  /** When `status` last changed; the idle rule of 0050 section 5.3 reads it as the start of an idle stretch. Absent before the first change. */
  readonly statusSince?: string;
  /**
   * The open background tasks the latest `Stop` payload listed (PTY sessions). Absent when no `Stop` carried the list. Stream-json
   * sessions do not fill it: their `background_tasks` runtime event stays in the swarm runtime.
   */
  readonly backgroundTasks?: number;
}

export interface SessionRecord extends SessionInfo {
  readonly forkFrom?: SessionId;
  readonly importId?: string;
}

export type SessionAdoptInput = Pick<SessionRecord, 'id' | 'folderId' | 'cwd' | 'title' | 'forkFrom' | 'importId'> & {
  readonly permissionMode?: PermissionMode;
};

export interface SessionCreateInput {
  /** App-chosen session id, for a caller that must know it before the launch (swarm agents). Must be unused. */
  readonly id?: SessionId;
  readonly folderId: NodeId;
  /** Working directory of the `claude` process. */
  readonly cwd: string;
  readonly title?: string;
  /** Typed and submitted once the session is idle for the first time; it goes with the process of the create. */
  readonly prompt?: string;
  /** Always passed to `claude` (0004: the app sets the mode on every launch). Defaults to `default`. */
  readonly permissionMode?: PermissionMode;
  readonly launchPath?: LaunchPath;
  readonly cols?: number;
  readonly rows?: number;
}

/** `prompt_taken`: an earlier text of the app lies in the terminal's prompt without its Enter. */
export type SessionErrorCode = 'invalid_input' | 'not_found' | 'not_running' | 'already_running' | 'launch_failed' | 'limit_reached' | 'prompt_taken';

export class SessionError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

export type SessionEvent =
  /** The first prompt of a session was not sent. A `session.text_submitted` with the same text says that it went in after all. */
  | { readonly type: 'session.text_failed'; readonly sessionId: SessionId; readonly text: string; readonly reason: string }
  /** A text that lay in the prompt without its Enter was submitted, by the app or by the user. */
  | { readonly type: 'session.text_submitted'; readonly sessionId: SessionId; readonly text: string }
  | { readonly type: 'session.created'; readonly session: SessionInfo }
  | { readonly type: 'session.status_changed'; readonly session: SessionInfo; readonly previous: SessionStatus }
  /** Raw terminal output of a PTY session, in order. High frequency; consumers must not do heavy work per event. */
  | { readonly type: 'session.output'; readonly sessionId: SessionId; readonly data: string }
  /**
   * A hook payload the session's `--settings` hooks delivered (0004 decision 1). `hookEvent` is the hook name,
   * such as `Stop` or `SubagentStart`. The payload format belongs to the CLI and is not a stable contract;
   * 0009 turns these into agent records later.
   */
  | { readonly type: 'session.hook'; readonly sessionId: SessionId; readonly hookEvent: string; readonly payload: unknown }
  /** A mode the session reported in an `http` hook request, with the mode of the launch it was reported in. */
  | { readonly type: 'session.mode_reported'; readonly sessionId: SessionId; readonly reported: ReportedMode; readonly launchMode: PermissionMode }
  | { readonly type: 'session.exited'; readonly session: SessionInfo; readonly exitCode: number | null; readonly signal: string | null }
  | { readonly type: 'session.closed'; readonly sessionId: SessionId };

/**
 * A check of agent text that `sendText` runs just before it types the text and again just before the Enter: a reason
 * stops the typing there (0043 section 16).
 */
export type TypingGuard = () => string | undefined;

/** How a `sendText` ended: submitted, or stopped with the reason, after the text was typed or before. */
export type TextDelivery = { readonly sent: true } | { readonly sent: false; readonly typed: boolean; readonly reason: string };

/**
 * Runs Claude sessions. `create` and `resume` resolve once the process is spawned, not when it is ready;
 * readiness shows as `session.status_changed` to `idle`.
 */
export interface SessionService {
  adopt(input: SessionAdoptInput): SessionRecord;
  create(input: SessionCreateInput): Promise<SessionRecord>;
  /**
   * Starts a new process with `--resume <id>` for an exited session. Throws `already_running` otherwise, and `launch_failed` when
   * the provider of the launch does not qualify for the stored mode (0028 section 1).
   */
  resume(id: SessionId): Promise<SessionRecord>;
  /** Ends the process if it runs and forgets the session. Emits `session.closed`. A launch in preparation fails first. */
  close(id: SessionId): Promise<void>;
  /**
   * Ends the process (SIGTERM, then SIGKILL after the kill timeout) and keeps the session as `exited`, so it can be resumed. A launch
   * in preparation fails in place of starting a process; a session that is being created is removed.
   */
  stop(id: SessionId): Promise<void>;
  /** Stores the mode the next launch passes, for example the mode the CLI reported after a Shift+Tab switch. */
  setPermissionMode(id: SessionId, mode: PermissionMode): void;
  /**
   * Types `text` as a prompt and submits it; text sent while the session is `starting` is typed once it leaves `starting`.
   * With a `guard` (agent text) nothing waits in a queue: the text of a PTY session is refused while earlier text of the
   * session is queued, typed or submitted without a reaction of the CLI yet, and the guard can stop it before the text and
   * before the Enter. A stream-json session takes the text at once, after one check of the guard. A guard or a write that
   * throws stops the text with the error as the reason; the promise does not reject for it. Without a guard, a write to a
   * stream-json process that throws throws to the caller, before any promise, and a PTY write that throws is logged and
   * answered as not sent. A text stopped before its Enter lies in the terminal's prompt and goes in only alone: the next guarded
   * text submits it, and is sent itself only when it is the same text; a text without a guard throws `prompt_taken`.
   */
  sendText(id: SessionId, text: string, guard?: TypingGuard): Promise<TextDelivery>;
  /** Passes raw terminal input (keystrokes, paste) to the PTY unchanged. */
  write(id: SessionId, data: string, source?: 'user' | 'app'): void;
  resize(id: SessionId, cols: number, rows: number): void;
  get(id: SessionId): SessionRecord | undefined;
  list(): SessionRecord[];
  subscribe(listener: (event: SessionEvent) => void): Unsubscribe;
}
