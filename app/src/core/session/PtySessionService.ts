import { entersOf, isUserInput, promptInput } from './terminalInput';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { dirname, join } from 'node:path';
import * as nodePty from 'node-pty';
import { EventBus, type Unsubscribe } from '../events/EventBus';
import { DEFAULT_HOOK_SETTINGS, type HookSettings } from '../hooks/hookSettings';
import { hookRouting, httpHookEntries, loopbackEntry, type HookRouting } from '../hooks/httpHookSettings';
import { HTTP_HOOK_EVENTS, type GateRecorder, type HookEndpoint, type HookRequest } from '../hooks/types';
import { LocalProvider } from '../isolation/LocalProvider';
import type { AgentEnvironment, HookDelivery, HookTarget, IsolationProvider, McpEndpoint, NetworkPolicy, ProfileLaunchSpec, ProviderCapabilities, PtyCommand } from '../isolation/types';
import { startsWithTaskNotification } from '../agents/normalise/taskNotification';
import { resolveClaudeBinary } from './env';
import { DEFAULT_PROFILE_ID, type ProfileId } from '../profile/types';

import { adoptedSession, checkFork, createSessionId, hasCaseAlias, publicSessionEvent, requireFreeTranscript, validAdoptionIds, validId, type TranscriptExists } from './adoption';
import { HookInbox } from './HookInbox';
import { buildLaunchArgs, launchSettings } from './launchArgs';
import { mergeContributions, type LaunchContext, type LaunchContributor } from './launchContributions';
import { OutputBuffer } from './OutputBuffer';
import { TerminalOutputFilter, terminalSize } from './TerminalOutputFilter';
import { sessionDirectoryRefusal } from './sessionDirectoryRule';
import { logDropped, requireAbsoluteFile } from '../isolation/hostTools';
import { MemorySessionStore, type PersistedSession, type SessionStore } from './SessionStore';
import { PERMISSION_REQUEST_CLOSED, statusAfterHook, subagentsAfterHook } from './status';
import type { StreamProcess, StreamSpawner } from './streamSpawner';
import {
  SessionError,
  type PermissionMode,
  type SessionAdoptInput,
  type SessionCreateInput,
  type SessionEvent,
  type SessionId,
  type SessionInfo,
  type SessionRecord,
  type SessionService,
  type SessionStatus,
  type TextDelivery,
  type TypingGuard,
} from './types';

interface SessionLaunchProfile extends ProfileLaunchSpec {
  readonly provider?: IsolationProvider;
  readonly hookSettings?: HookSettings;
  readonly cliCrossSession?: boolean;
  readonly transcriptConfigDir?: string | undefined;
}

export interface PtySessionServiceOptions {
  /** Directory that holds one hook inbox directory per session. */
  readonly eventsDir: string;
  /** Where the sessions run (0018). Defaults to a `LocalProvider`, which runs `claude` on the host. */
  readonly provider?: IsolationProvider;
  /** The profile the sessions belong to (0017). Defaults to `default`. */
  readonly profileId?: ProfileId;
  /**
   * The profile's launch inputs, read before every launch so a changed profile applies to the next start:
   * `CLAUDE_CONFIG_DIR`, `GH_CONFIG_DIR`, extra environment and tool files. Defaults to `baseEnv` plus `env` with
   * no Claude directory, which is milestone 1 behaviour.
   */
  readonly profileLaunch?: () => SessionLaunchProfile;
  /** Port of the app HTTP listener, read before every launch. */
  readonly appPort?: () => number;
  /**
   * The app MCP server config for a session, or undefined for a session without it. The service writes it to a
   * 0600 file in the session's directory and passes the file path, so the bearer token is not in the process
   * arguments. `endpoint` is the address of the app server as the CLI inside the environment must use it.
   */
  readonly mcpConfig?: (session: SessionInfo, endpoint: McpEndpoint) => object | undefined | Promise<object | undefined>;
  /** Directory of the session files of the default provider. Defaults to `sessions` next to `eventsDir`. */
  readonly sessionFilesDir?: string;
  /** Permission mode of a session that names none. Defaults to `default`, the CLI's prompting mode. */
  readonly defaultPermissionMode?: PermissionMode;
  /** Path of the `claude` executable of the default provider. Defaults to `resolveClaudeBinary()`. */
  readonly claudeBinary?: string;
  /** Defaults to a store in memory. */
  readonly store?: SessionStore;
  readonly transcriptLookup?: (session: SessionInfo, configDir: string | undefined) => TranscriptExists | undefined;
  /** Environment the launched process inherits when `profileLaunch` is absent. Defaults to `process.env`. */
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Variables added after the scrub when `profileLaunch` is absent. */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Arguments appended to every launch, such as `--model`. Runs before each spawn, for `create` and for
   * `resume`. Secrets do not belong here: process arguments are readable by every process of the user.
   */
  readonly extraArgs?: (session: SessionInfo) => readonly string[] | Promise<readonly string[]>;
  /** Called with the session when a launch fails, for `create` and for `resume`, so a grant issued for it can be revoked. */
  readonly onLaunchFailed?: (session: SessionInfo) => void;
  /** Absolute paths the CLI may not read or edit, passed as permission rules in `--settings`. */
  readonly denyPaths?: readonly string[];
  /** The root of the app data: a launch in a directory that `sessionDirectoryRefusal` refuses fails before the provider prepares anything, and a refused resume leaves the session as it is. Without it no directory is refused. */
  readonly appRoot?: string;
  /**
   * The provider a launch uses, read before every launch so a changed profile setting applies to the next start.
   * Defaults to `provider`.
   */
  readonly selectProvider?: (session: SessionInfo) => IsolationProvider;
  /** The network policy the provider enforces for a launch. Defaults to `unrestricted`. */
  readonly networkPolicy?: (session: SessionInfo) => NetworkPolicy;
  /**
   * Spawns sessions whose `launchPath` is `stream-json` (0038). The service prepares the environment, hooks,
   * `mcp.json`, contributions and base arguments as for a PTY launch and hands the spawn to it. Without it such
   * a launch fails with `launch_failed`.
   */
  readonly streamSpawner?: StreamSpawner;
  /** Modules that add settings, arguments, environment, MCP servers or session files to every launch (0029). */
  readonly contributors?: () => readonly LaunchContributor[];
  /** Pause between typed text and the Enter key in `sendText`. */
  readonly submitDelayMs?: number;
  /**
   * How long after its Enter a text counts as on its way when the session's status does not change, so that agent text
   * waits for it (0043 section 16). A status change ends the wait sooner. Defaults to 2 seconds.
   */
  readonly textSettleMs?: number;
  /** Pause between the first `SessionStart` and the typing of the create prompt. */
  readonly firstPromptDelayMs?: number;
  /** Time between SIGTERM and SIGKILL when a process does not end. */
  readonly killTimeoutMs?: number;
  readonly newId?: () => SessionId;
  /**
   * The app's hook endpoint (0043 section 4.1). With it, sessions whose profile uses the `http` transport post their
   * hooks to it; without it every session uses `inbox-dir`.
   */
  readonly hookEndpoint?: HookEndpoint;
  /** The profile's hook settings, read before every launch. Defaults to `DEFAULT_HOOK_SETTINGS`. */
  readonly hookSettings?: () => HookSettings;
  /**
   * The rule for the mode of every launch, `create` and `resume`, with the capabilities of the provider that the launch uses
   * (0028 section 1): it throws to refuse the launch, before a grant is issued and anything starts. Defaults to no check.
   */
  readonly checkMode?: (mode: PermissionMode, capabilities: ProviderCapabilities) => void;
  /** Whether the launch runs under the CLI's own Bash sandbox from the profile's permission settings. Defaults to false. */
  readonly bashSandbox?: (session: SessionInfo, capabilities: ProviderCapabilities) => boolean;
  /** The `sandbox` of the user's own settings when it turns the Bash sandbox on (`readUserSandbox`). Defaults to none. */
  readonly userSandbox?: (profile: ProfileLaunchSpec) => Readonly<Record<string, unknown>> | undefined;
  /**
   * The app's `GateRecorder` (0043 section 4.1): it receives the gate content the permissions contributor writes for each
   * launch, and records the inspector's decision on each `PreToolUse` that arrives over `http`.
   */
  readonly gates?: GateRecorder & { set(sessionId: SessionId, gate: unknown): void; forget(sessionId: SessionId): void };
  /** The profile's `coord.cliCrossSession`, read before every launch: true keeps the CLI's own channel between sessions open. Defaults to closed. */
  readonly cliCrossSession?: () => boolean;
}

/** What a launch context tells contributors beyond `LaunchContext`: the hook transport of the session (0043 section 4.1). */
export interface HookLaunchContext extends LaunchContext {
  readonly hookTransport: HookDelivery['kind'];
}

/** The events a session under `http` still reads from its hook directory: the command hooks the CLI keeps (P45). */
const FILE_EVENTS_UNDER_HTTP: ReadonlySet<string> = new Set(['SessionStart', 'SessionEnd']);

/**
 * A text of `sendText` that was typed and has no Enter yet. After a refusal before the Enter it lies in the prompt of the CLI,
 * where a second text would be appended to it.
 */
interface UnsubmittedText {
  /** A guard or an error stopped its Enter. */
  stopped: boolean;
  readonly text: string;
  /** Raw terminal input of the user came after it. */
  touched: boolean;
  /** That input held an Enter: the next prompt that the CLI takes is what the user made of the text. */
  entered: boolean;
  /** The user submitted a prompt that holds it. */
  submitted: boolean;
}

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;

/** A launch from its reservation until its caller has an answer. */
interface PendingLaunch {
  readonly kind: 'create' | 'resume';
  readonly abort: AbortController;
  stopped?: boolean;
  checkMode?: () => void;
  /** Settles when a process runs or the preparation has failed. */
  completion: Promise<void>;
  completed?: boolean;
}

interface Entry {
  /** User input after the last prompt taken by the CLI. */
  promptInput?: { readonly last: string; readonly entered: boolean } | undefined;
  /** Submitting Enters since the last prompt hook. */
  enters: number;
  info: SessionRecord;
  transcriptExists?: ((id: SessionId) => boolean) | undefined;
  readonly output: OutputBuffer;
  readonly outputFilter: TerminalOutputFilter;
  cols: number;
  rows: number;
  process?: nodePty.IPty | undefined;
  /** The process of a stream-json session; `process` stays undefined for it. */
  stream?: StreamProcess | undefined;
  environment?: AgentEnvironment | undefined;
  inbox?: HookInbox | undefined;
  /** Resolves when the current process has ended. */
  ended?: Promise<void>;
  /**
   * Resolves when the current process leaves `starting`: on its first `SessionStart` or when it ends. Until then
   * the CLI may show the folder-trust dialog or not read its terminal yet, so typed prompts wait for it.
   */
  started: Promise<void>;
  markStarted?: (() => void) | undefined;
  /** First prompt, typed once after the first `SessionStart`; it goes with the process it was given for. */
  pendingPrompt?: string | undefined;
  /** Runs between the first `SessionStart` and the typing of the first prompt. */
  promptTimer?: ReturnType<typeof setTimeout> | undefined;
  /** True while `mcp.json` exists; the first `SessionStart` removes it, since the CLI has read it by then. */
  mcpFileWritten?: boolean;
  /** True while the settings file with the hook token exists; the first `SessionStart` removes it (the CLI keeps its hooks, w-hooks real-CLI check). */
  settingsFileWritten?: boolean;
  /** The hook transport of the current process. */
  hookTransport?: HookDelivery['kind'];
  typing: Promise<void>;
  /** Texts of `sendText` that are queued, being typed, or submitted with no status change since their Enter. */
  textsOnTheirWay: number;
  unsubmitted?: UnsubmittedText | undefined;
  /** Called at the next status change: the waits of submitted texts. */
  readonly statusWaiters: Set<() => void>;
  /** The agent ids of the subagents of the current process that run (`subagentsAfterHook`). */
  subagents: ReadonlySet<string>;
  closing?: Promise<void> | undefined;
  pendingLaunch?: PendingLaunch | undefined;
  shutdownCompletion?: Promise<void> | undefined;
  releasing?: Promise<void> | undefined;
  removeInboxOnExit?: boolean;
}

function persistedOf(info: SessionRecord): PersistedSession {
  const { id, folderId, title, cwd, launchPath, permissionMode, createdAt, forkFrom, importId } = info;
  return {
    id, folderId, title, cwd, launchPath, permissionMode, createdAt,
    ...(forkFrom === undefined ? {} : { forkFrom }),
    ...(importId === undefined ? {} : { importId }),
  };
}

function newEntry(info: SessionRecord, input?: SessionCreateInput): Entry {
  return {
    info,
    output: new OutputBuffer(),
    outputFilter: new TerminalOutputFilter(),
    ...terminalSize(input?.cols ?? DEFAULT_COLS, input?.rows ?? DEFAULT_ROWS),
    pendingPrompt: input?.prompt,
    typing: Promise.resolve(),
    textsOnTheirWay: 0,
    enters: 0,
    statusWaiters: new Set(),
    subagents: new Set(),
    started: Promise.resolve(),
  };
}

const newLaunch = (kind: PendingLaunch['kind']): PendingLaunch => ({ kind, abort: new AbortController(), completion: Promise.resolve() });

const SENT: TextDelivery = { sent: true };
const EARLIER_TEXT = 'earlier text of the session is still on its way; send again once the session took it';
const UNSUBMITTED_TEXT = 'an earlier text lies in the prompt of the session without its Enter; submit that line in the terminal, or clear it and submit another prompt, before sending another text';
const SUBMITTED_EARLIER = 'an earlier text lay in the prompt and was submitted first; send this text again when the session is idle';
const EDITED_TEXT = 'the terminal got other input before the Enter, so the text lies in the prompt without it; submit that line in the terminal, or clear it and submit another prompt';
const LAUNCH_STOPPED = 'the session was stopped before its process started';
const typingFailed = (typed: boolean, error: unknown): TextDelivery => ({ sent: false, typed, reason: `the typing failed: ${error instanceof Error ? error.message : String(error)}` });

/** Runs the interactive `claude` CLI in a PTY per session (0004). */
export class PtySessionService implements SessionService {
  private shuttingDown = false;
  private readonly closingSessionIds = new Set<SessionId>();
  private readonly entries = new Map<SessionId, Entry>();
  private readonly events = new EventBus<SessionEvent>();
  private readonly launchingIds = new Set<SessionId>();
  private readonly store: SessionStore;
  private readonly provider: IsolationProvider;
  /** The environments that hold session files, for the quit. */
  private readonly environments = new Set<AgentEnvironment>();
  /** The environments whose launch has ended. */
  private readonly released = new WeakSet<AgentEnvironment>();
  private readonly profileId: ProfileId;
  private readonly defaultPermissionMode: PermissionMode;
  private readonly submitDelayMs: number;
  private readonly textSettleMs: number;
  private readonly firstPromptDelayMs: number;
  private readonly killTimeoutMs: number;
  private readonly newId: () => SessionId;
  private readonly offHooks: Unsubscribe | undefined;

  constructor(private readonly options: PtySessionServiceOptions) {
    this.store = options.store ?? new MemorySessionStore();
    this.profileId = options.profileId ?? DEFAULT_PROFILE_ID;
    this.defaultPermissionMode = options.defaultPermissionMode ?? 'default';
    this.provider =
      options.provider ??
      new LocalProvider({
        sessionFilesDir: options.sessionFilesDir ?? join(dirname(options.eventsDir), 'sessions'),
        claudeBinary: options.claudeBinary ?? resolveClaudeBinary(options.baseEnv ?? process.env),
      });
    this.submitDelayMs = options.submitDelayMs ?? 300;
    this.textSettleMs = options.textSettleMs ?? 2000;
    this.firstPromptDelayMs = options.firstPromptDelayMs ?? 1500;
    this.killTimeoutMs = options.killTimeoutMs ?? 2000;
    this.newId = options.newId ?? randomUUID;
    this.offHooks = options.hookEndpoint?.subscribe((request) => this.onHttpHook(request));
    for (const row of this.store.load()) {
      this.entries.set(row.id, newEntry({ ...row, status: 'exited' }));
    }
  }

  adopt(input: SessionAdoptInput): SessionRecord {
    const info = adoptedSession(input, this.defaultPermissionMode);
    if (info.forkFrom !== undefined) {
      const exists = this.options.transcriptLookup?.(info, this.profileLaunch().transcriptConfigDir);
      requireFreeTranscript(info.id, exists);
    }
    this.reserve(info);
    this.entries.set(info.id, newEntry(info));
    this.emit({ type: 'session.created', session: info });
    return info;
  }

  async create(input: SessionCreateInput): Promise<SessionRecord> {
    if (this.shuttingDown) throw closedError();
    const id = createSessionId(input.id, this.newId);
    const info: SessionRecord = {
      id,
      folderId: input.folderId,
      title: input.title ?? 'Claude session',
      cwd: input.cwd,
      launchPath: input.launchPath ?? 'pty',
      permissionMode: input.permissionMode ?? this.defaultPermissionMode,
      status: 'starting',
      createdAt: new Date().toISOString(),
    };
    this.reserve(info, input.id === undefined ? 'launch_failed' : 'invalid_input');
    const entry = newEntry(info, input);
    this.entries.set(info.id, entry);
    const launch = (entry.pendingLaunch = newLaunch('create'));
    try {
      await this.launch(entry, launch);
      this.assertLaunchOpen(entry);
      this.emit({ type: 'session.created', session: entry.info });
      this.assertLaunchOpen(entry);
      return entry.info;
    } catch (error) {
      return await this.failLaunch(entry, error, () => this.discard(entry));
    } finally { this.endLaunch(entry, launch); }
  }

  async resume(id: SessionId): Promise<SessionRecord> {
    const entry = this.require(id);
    this.assertLaunchOpen(entry, false);
    if (entry.pendingLaunch !== undefined || entry.info.status !== 'exited') throw new SessionError('already_running', `session ${id} runs`);
    const { exitCode: _exit, ...info } = entry.info;
    if (!validAdoptionIds(info.id, info.forkFrom) || this.hasCaseAlias(id)) {
      entry.info = info;
      throw new SessionError('launch_failed', 'invalid or ambiguous stored session or fork parent id');
    }
    try {
      // A directory that is gone is not a question for the rule: the launch reports it.
      if (isDirectory(info.cwd)) this.refuseDirectory(info, () => this.providerOf(info, this.profileLaunch().provider));
    } catch (error) {
      throw launchFailure(error);
    }
    // Background tasks die with their process: a new process starts with an unknown count.
    const { backgroundTasks: _tasks, ...running } = info;
    const launch = (entry.pendingLaunch = newLaunch('resume'));
    this.setInfo(entry, () => ({ ...running, status: 'starting' }));
    try {
      await this.launch(entry, launch);
      this.assertLaunchOpen(entry);
      return entry.info;
    } catch (error) {
      return await this.failLaunch(entry, error, () => this.markExited(entry));
    } finally { this.endLaunch(entry, launch); }
  }

  async close(id: SessionId): Promise<void> {
    const entry = this.require(id);
    entry.pendingLaunch?.abort.abort(closedError());
    entry.closing ??= Promise.resolve().then(async () => {
      await this.shutdownEntry(entry);
      const { environment } = entry;
      // The release at the end of the launch can have failed.
      if (environment !== undefined && this.environments.has(environment)) await this.release(id, environment);
      this.own(entry, () => this.options.hookEndpoint?.revoke(id));
      this.own(entry, () => this.options.gates?.forget(id));
      this.own(entry, () => this.removeInbox(id));
      // The row goes last: until then the session can be resumed and closed again.
      this.own(entry, () => this.store.remove(id));
      this.closingSessionIds.add(id);
      this.entries.delete(id);
      try { this.emit({ type: 'session.closed', sessionId: id }); }
      finally { this.closingSessionIds.delete(id); }
    }).catch((error: unknown) => {
      entry.closing = undefined;
      if (entry.pendingLaunch?.completed) entry.pendingLaunch = undefined;
      if (!entry.process && !entry.stream) this.markExited(entry);
      throw error;
    });
    await entry.closing;
  }

  async stop(id: SessionId): Promise<void> {
    const entry = this.require(id);
    if (entry.pendingLaunch) {
      entry.pendingLaunch.stopped = true;
      entry.pendingLaunch.abort.abort();
    }
    entry.removeInboxOnExit = true;
    await this.shutdownEntry(entry);
  }

  setPermissionMode(id: SessionId, permissionMode: PermissionMode): void {
    const entry = this.require(id);
    if (entry.info.permissionMode === permissionMode) return;
    this.setInfo(entry, (info) => ({ ...info, permissionMode }));
    this.store.save(persistedOf(entry.info));
    try { entry.pendingLaunch?.checkMode?.(); }
    catch (error) { entry.pendingLaunch?.abort.abort(error); }
  }

  /** Ends every process and keeps the sessions, so the next start lists them as exited. For app quit. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const entry of this.entries.values()) entry.pendingLaunch?.abort.abort(closedError());
    const stopped = await Promise.allSettled([...this.entries.values()].map((entry) => entry.closing !== undefined || entry.pendingLaunch?.kind === 'create' ? this.close(entry.info.id) : (entry.shutdownCompletion = this.shutdownEntry(entry))));
    const disposed = await Promise.allSettled([...this.environments].map((environment) => environment.dispose()));
    this.offHooks?.();
    const failures = [...stopped, ...disposed].filter((result) => result.status === 'rejected').map((result) => result.reason);
    if (failures.length > 0) throw new AggregateError(failures, 'Could not release sessions');
  }

  sendText(id: SessionId, text: string, guard?: TypingGuard): Promise<TextDelivery> {
    const entry = this.requireRunning(id);
    if (guard !== undefined && entry.textsOnTheirWay > 0) return Promise.resolve({ sent: false, typed: false, reason: EARLIER_TEXT });
    if (entry.stream !== undefined) {
      // Without a guard a write that fails throws to the caller: the notice planner marks its notice failed, and the UI gets the error.
      if (guard === undefined) {
        entry.stream.sendText(text);
        return Promise.resolve(SENT);
      }
      return Promise.resolve(this.streamText(entry.stream, text, guard));
    }
    // A text without a guard belongs to the user: its sender gets the error, as for a session that is not running.
    if (guard === undefined && entry.textsOnTheirWay === 0 && entry.unsubmitted !== undefined) throw new SessionError('prompt_taken', UNSUBMITTED_TEXT);
    const proc = entry.process;
    const started = entry.started;
    entry.textsOnTheirWay += 1;
    const arrived = (): void => {
      entry.textsOnTheirWay -= 1;
    };
    // `typeText` answers every failure as a delivery and never rejects, so the count goes down on every path, before the reply.
    const delivery = entry.typing
      .then(() => this.typeText(entry, proc, started, text, guard))
      .then((result) => {
        if (result.sent && entry.process === proc && entry.info.status !== 'exited') void this.nextStatusChange(entry).then(arrived);
        else arrived();
        return result;
      });
    entry.typing = delivery.then(() => undefined);
    return delivery;
  }

  /** Whether a subagent of the session's current process runs: its permission dialog can show while the session reads idle (0043 section 16). */
  subagentRunning(id: SessionId): boolean {
    return (this.entries.get(id)?.subagents.size ?? 0) > 0;
  }

  /** Whether the prompt field can hold text that is not submitted: input of the user since the last prompt, or a text whose Enter was stopped (0054 section 3.10). */
  inputSincePrompt(id: SessionId): boolean {
    const entry = this.entries.get(id);
    return entry !== undefined && (entry.promptInput !== undefined || entry.unsubmitted?.stopped === true);
  }

  write(id: SessionId, data: string, source: 'user' | 'app' = 'user'): void {
    const entry = this.requirePty(id);
    if (entry.unsubmitted !== undefined && source === 'user' && isUserInput(data)) {
      entry.unsubmitted.touched = true;
      if (data.includes('\r')) entry.unsubmitted.entered = true;
    }
    if (source === 'user') this.noteInput(entry, promptInput(data));
    entry.process?.write(data);
  }

  private noteInput(entry: Entry, input: string): void {
    if (input === '') return;
    const { count, last, atEnd } = entersOf(entry.promptInput?.last ?? '', input);
    // The CLI queues an Enter of a running turn, so that prompt is taken later than the input behind it.
    const idle = entry.info.status === 'idle';
    if (idle) entry.enters += count;
    entry.promptInput = { last, entered: idle && atEnd };
  }

  /** A guarded text of a stream-json session goes to the process at once; a guard or a write that throws stops it with the error. */
  private streamText(stream: StreamProcess, text: string, guard: TypingGuard): TextDelivery {
    try {
      const reason = guard();
      if (reason !== undefined) return { sent: false, typed: false, reason };
      stream.sendText(text);
      return SENT;
    } catch (error) {
      return typingFailed(false, error);
    }
  }

  /**
   * Types the text and its Enter; a guard or a write that throws stops the text with the error, never with a rejection.
   *
   * A text that was typed and not submitted never goes in together with another one. It lies in the prompt until its own Enter:
   * the next guarded text whose guard passes presses only that Enter. The same text is then sent; any other text is answered as
   * not typed and comes again later. Once raw terminal input came after it, the app does not know what the prompt holds, so it
   * presses nothing and types nothing until the CLI took a prompt (`promptTaken`) or the process ended.
   */
  private async typeText(entry: Entry, proc: nodePty.IPty | undefined, started: Promise<void>, text: string, guard: TypingGuard | undefined): Promise<TextDelivery> {
    let typed = false;
    try {
      await started;
      if (entry.process !== proc) return { sent: false, typed: false, reason: 'the session ended before the text was typed' };
      const beforeText = guard?.();
      if (beforeText !== undefined) return { sent: false, typed: false, reason: beforeText };
      const lies = entry.unsubmitted;
      if (lies !== undefined) {
        if (guard === undefined || lies.touched) throw new Error(UNSUBMITTED_TEXT);
        typed = lies.text === text;
        proc?.write('\r');
        entry.enters += 1;
        entry.unsubmitted = undefined;
        this.emit({ type: 'session.text_submitted', sessionId: entry.info.id, text: lies.text });
        if (typed) return SENT;
        this.onItsWay(entry);
        return { sent: false, typed: false, reason: SUBMITTED_EARLIER };
      }
      proc?.write(text.includes('\n') ? `\x1b[200~${text}\x1b[201~` : text);
      const pending: UnsubmittedText = { text, touched: false, entered: false, submitted: false, stopped: false };
      entry.unsubmitted = pending;
      typed = true;
      await sleep(this.submitDelayMs, entry.ended);
      if (pending.submitted) return SENT;
      if (entry.process !== proc || entry.info.status === 'exited') return { sent: false, typed: true, reason: 'the session ended before the Enter' };
      if (entry.unsubmitted !== pending || pending.touched) return { sent: false, typed: true, reason: EDITED_TEXT };
      const beforeEnter = guard?.();
      if (beforeEnter !== undefined) {
        pending.stopped = true;
        return { sent: false, typed: true, reason: beforeEnter };
      }
      proc?.write('\r');
      entry.enters += 1;
      entry.unsubmitted = undefined;
      return SENT;
    } catch (error) {
      if (typed && entry.unsubmitted !== undefined) entry.unsubmitted.stopped = true;
      // A typing failure of a UI text is logged.
      if (guard === undefined) console.error(`typing into session ${entry.info.id} failed`, error);
      return typingFailed(typed, error);
    }
  }

  /** Only one final Enter at idle can free input when the CLI takes a prompt. */
  private inputTaken(entry: Entry, hookEvent: string, payload: Readonly<Record<string, unknown>>): void {
    const cleared = hookEvent === 'SessionStart' && payload['source'] === 'clear';
    if (hookEvent !== 'UserPromptSubmit' && !cleared) return;
    const prompt = payload['prompt'];
    const took = cleared || (typeof prompt === 'string' && !startsWithTaskNotification(prompt));
    if (took && entry.enters === 1 && entry.promptInput?.entered === true) entry.promptInput = undefined;
    entry.enters = 0;
  }

  /**
   * Clears the mark of a text without its Enter once a hook event shows that the CLI took what lay in its prompt: at a `/clear`, at a
   * prompt that holds the text, and at the first prompt after an Enter of the user, who had removed or changed the text. Any other
   * prompt was submitted before the text was typed, and the turn that returns the result of a background task starts with no prompt
   * typed, so both leave the mark.
   */
  private promptTaken(entry: Entry, hookEvent: string, payload: Readonly<Record<string, unknown>>): void {
    const lies = entry.unsubmitted;
    if (lies === undefined) return;
    if (hookEvent === 'SessionStart' && payload['source'] === 'clear') entry.unsubmitted = undefined;
    const prompt = payload['prompt'];
    if (hookEvent !== 'UserPromptSubmit' || typeof prompt !== 'string' || startsWithTaskNotification(prompt)) return;
    lies.submitted = prompt.includes(lies.text);
    if (!lies.submitted && !lies.entered) return;
    entry.unsubmitted = undefined;
    if (lies.submitted) this.emit({ type: 'session.text_submitted', sessionId: entry.info.id, text: lies.text });
  }

  /** The Enter of an earlier text went in: agent text waits for it as for any submitted text. */
  private onItsWay(entry: Entry): void {
    entry.textsOnTheirWay += 1;
    void this.nextStatusChange(entry).then(() => (entry.textsOnTheirWay -= 1));
  }

  /** Resolves at the session's next status change, or after `textSettleMs` when none comes. */
  private nextStatusChange(entry: Entry): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        entry.statusWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.textSettleMs);
      timer.unref();
      entry.statusWaiters.add(done);
    });
  }

  resize(id: SessionId, cols: number, rows: number): void {
    const entry = this.requirePty(id);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
      throw new RangeError(`invalid terminal size ${cols}x${rows}`);
    }
    const size = terminalSize(cols, rows);
    entry.cols = size.cols;
    entry.rows = size.rows;
    entry.process?.resize(size.cols, size.rows);
  }

  /** Moves the session to another folder, for example after its leaf moved. */
  setFolder(id: SessionId, folderId: string): void {
    const entry = this.require(id);
    this.setInfo(entry, (info) => ({ ...info, folderId }));
    this.store.save(persistedOf(entry.info));
  }

  /** The recent terminal output, for a renderer that reloaded. */
  readOutput(id: SessionId): string {
    return this.require(id).output.read();
  }

  get(id: SessionId): SessionRecord | undefined {
    return this.entries.get(id)?.info;
  }

  list(): SessionRecord[] {
    return [...this.entries.values()].map((entry) => entry.info);
  }

  subscribe(listener: (event: SessionEvent) => void): Unsubscribe {
    return this.events.onAny(listener);
  }

  private async launch(entry: Entry, launch: PendingLaunch): Promise<void> {
    this.launchingIds.add(entry.info.id);
    this.assertLaunchOpen(entry);
    const started: (() => void)[] = [];
    launch.completion = Promise.resolve().then(() => this.prepareAndSpawn(entry, launch.kind === 'resume', started)).finally(() => { launch.completed = true; });
    await launch.completion;
    if (launch.abort.signal.aborted || this.shuttingDown || entry.closing) {
      await this.endProcess(entry);
      this.cleanUp(() => this.options.onLaunchFailed?.(entry.info));
      if (entry.environment !== undefined && this.environments.has(entry.environment)) await this.release(entry.info.id, entry.environment).catch(logCleanup);
      this.assertLaunchOpen(entry);
    }
    for (const notify of started) {
      this.assertLaunchOpen(entry);
      try { notify(); } catch { console.warn('Could not notify a session launch contributor.'); }
    }
  }

  /**
   * Answers the caller of a launch that threw. When a close or a quit cancelled the launch, that one ends the process and
   * reports its own failures, and this caller gets "session was closed" afterwards. `failed` runs for every other failure.
   */
  private async failLaunch(entry: Entry, error: unknown, failed: () => void): Promise<never> {
    const owns = (): boolean => !this.shuttingDown && entry.closing === undefined && this.entries.get(entry.info.id) === entry;
    if (owns() && (entry.process || entry.stream)) {
      // A check that fails after the start ends the process before the session reads as exited.
      await this.endProcess(entry).catch(logCleanup);
      this.cleanUp(() => this.options.onLaunchFailed?.(entry.info));
    }
    if (owns()) {
      // A process that could not be ended keeps its session as it is, so that a stop or a close can try again.
      if (!entry.process && !entry.stream) failed();
      throw error;
    }
    await entry.closing?.catch(() => undefined);
    await entry.shutdownCompletion?.catch(() => undefined);
    throw closedError();
  }

  /** A failed close has let go of the launch already, and another launch can own the entry since. */
  private endLaunch(entry: Entry, launch: PendingLaunch): void {
    if (entry.pendingLaunch === undefined || entry.pendingLaunch === launch) this.launchingIds.delete(entry.info.id);
    if (entry.pendingLaunch === launch) entry.pendingLaunch = undefined;
  }

  private assertLaunchOpen(entry: Entry, checkMode = true): void {
    if (this.shuttingDown || entry.closing !== undefined || this.entries.get(entry.info.id) !== entry) throw closedError();
    const launch = entry.pendingLaunch;
    if (launch?.stopped) throw new SessionError('launch_failed', LAUNCH_STOPPED);
    if (launch?.abort.signal.aborted) throw launchFailure(launch.abort.signal.reason);
    if (checkMode) launch?.checkMode?.();
  }

  private async contribution<T>(entry: Entry, value: T | Promise<T>): Promise<T> {
    this.assertLaunchOpen(entry);
    const { signal } = entry.pendingLaunch!.abort;
    let abort = (): void => undefined;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => { try { this.assertLaunchOpen(entry); } catch (error) { reject(error); } };
      signal.addEventListener('abort', abort, { once: true });
    });
    try { const result = await Promise.race([value, cancelled]); this.assertLaunchOpen(entry); return result; }
    finally { signal.removeEventListener('abort', abort); }
  }

  /** Throws when no session may run in the directory of the session (`sessionDirectoryRefusal`). */
  private refuseDirectory(info: SessionRecord, provider: () => IsolationProvider): void {
    const { appRoot } = this.options;
    const refusal = appRoot === undefined ? undefined : sessionDirectoryRefusal(info.cwd, appRoot, () => provider().capabilities);
    if (refusal !== undefined) throw new SessionError('launch_failed', refusal.reason);
  }

  private providerOf(info: SessionRecord, ofProfile: IsolationProvider | undefined): IsolationProvider {
    return ofProfile ?? this.options.selectProvider?.(info) ?? this.provider;
  }

  private async prepareAndSpawn(entry: Entry, resume: boolean, started: (() => void)[]): Promise<void> {
    entry.removeInboxOnExit = false;
    let info = entry.info;
    const goesOn = (): void => {
      this.assertLaunchOpen(entry);
    };
    /** Every wait of the preparation ends here, so a session that was closed or stopped meanwhile gets no grant and no process. */
    const step = async <T>(work: T | Promise<T>): Promise<T> => {
      const value = await work;
      goesOn();
      return value;
    };
    mkdirSync(this.options.eventsDir, { recursive: true, mode: 0o700 });
    const inboxDir = this.inboxDir(info.id);
    let environment: AgentEnvironment | undefined;
    try {
      if (!statSync(info.cwd).isDirectory()) throw new Error(`${info.cwd} is not a directory`);
      const { provider: profileProvider, transcriptConfigDir, hookSettings: profileHooks, cliCrossSession, ...profile } = this.profileLaunch();
      const provider = this.providerOf(info, profileProvider);
      this.refuseDirectory(info, () => provider);
      entry.pendingLaunch!.checkMode = () => this.options.checkMode?.(entry.info.permissionMode, provider.capabilities);
      this.assertLaunchOpen(entry);
      if (info.forkFrom !== undefined) {
        entry.transcriptExists = this.options.transcriptLookup?.(info, transcriptConfigDir);
        info = this.reconcileFork(info, entry);
        entry.info = info;
      }
      const check = await step(provider.check());
      if (!check.ok) throw new Error(check.fix === undefined ? check.reason : `${check.reason}. ${check.fix}`);
      const prepared = await provider.prepare({
        key: { profileId: this.profileId },
        profile,
        workspace: { mode: 'bind', hostPath: info.cwd },
        network: this.options.networkPolicy?.(info) ?? { mode: 'unrestricted' },
        appEndpoint: { port: this.options.appPort?.() ?? 0 },
      });
      environment = prepared;
      entry.environment = prepared;
      this.environments.add(prepared);
      this.assertLaunchOpen(entry);
      info = entry.info;
      const endpoint = prepared.mcpEndpoint(info.id);
      const userSandbox = this.options.userSandbox?.(profile);
      const hookSettings = profileHooks ?? this.options.hookSettings?.() ?? DEFAULT_HOOK_SETTINGS;
      const delivery = this.hookDelivery(info, prepared, provider.capabilities, inboxDir, endpoint, hookSettings, userSandbox !== undefined);
      entry.hookTransport = delivery.kind;
      const config = (await this.contribution(entry, this.options.mcpConfig?.(info, endpoint))) as { mcpServers?: Record<string, object> } | undefined;
      const contributions = [];
      for (const contributor of this.options.contributors?.() ?? []) {
        const context: HookLaunchContext = {
          session: info,
          transcriptConfigDir,
          resume,
          permissionMode: info.permissionMode,
          provider: { id: provider.id, capabilities: provider.capabilities },
          hookDir: delivery.dir,
          hookTransport: delivery.kind,
          toEnv: (hostPath) => prepared.paths.toEnv(hostPath),
          mcpUrl: endpoint.url,
          writeSessionFile: (name, content) => {
            this.assertLaunchOpen(entry);
            if (this.released.has(prepared)) throw new SessionError('not_running', `the launch of session ${info.id} has ended`);
            if (name === 'gate.json') this.options.gates?.set(info.id, parseJson(content));
            return prepared.writeSessionFile(info.id, name, content);
          },
        };
        const contribution = await this.contribution(entry, contributor.contribute(context));
        contributions.push({ id: contributor.id, contribution });
        if (contribution.onStarted) started.push(contribution.onStarted);
      }
      const merged = mergeContributions(contributions);
      const fullConfig = config === undefined ? undefined : { ...config, mcpServers: { ...config.mcpServers, ...merged.mcpServers } };
      const mcpConfigPath = fullConfig === undefined ? undefined : await step(prepared.writeSessionFile(info.id, 'mcp.json', JSON.stringify(fullConfig)));
      entry.mcpFileWritten = mcpConfigPath !== undefined;
      const input = {
        sessionId: info.id,
        ...(info.forkFrom === undefined ? {} : { forkFrom: info.forkFrom }),
        resume,
        permissionMode: info.permissionMode,
        inboxDir: delivery.dir,
        mcpConfigPath,
        denyPaths: this.options.denyPaths ?? [],
        settings: merged.settings,
        replacesBaseHooks: merged.replacesBaseHooks,
        extraArgs: [...merged.args, ...((await this.contribution(entry, this.options.extraArgs?.(info))) ?? [])],
        cliCrossSession: cliCrossSession ?? this.options.cliCrossSession?.() ?? false,
        ...(delivery.kind === 'http'
          ? {
              httpHooks: httpHookEntries({ url: delivery.url, token: delivery.token }, hookSettings),
              ...(delivery.loopbackInSandbox ? { loopbackEntry: loopbackEntry(delivery.url) } : {}),
              ...(userSandbox === undefined ? {} : { userSandbox }),
            }
          : {}),
      };
      // Under `http` the hook entries carry the session's token, so the settings go into a 0600 file and the arguments hold its path only.
      const settingsPath = delivery.kind === 'http' ? await step(prepared.writeSessionFile(info.id, 'settings.json', JSON.stringify(launchSettings(input)))) : undefined;
      entry.settingsFileWritten = settingsPath !== undefined;
      const launchArgs = () => {
        info = entry.info;
        this.options.checkMode?.(info.permissionMode, provider.capabilities);
        return buildLaunchArgs({ ...input, permissionMode: info.permissionMode, ...(settingsPath === undefined ? {} : { settingsPath }) });
      };
      if (info.launchPath === 'stream-json') {
        await this.launchStream(entry, prepared, inboxDir, resume, launchArgs, merged.env);
        return;
      }
      /** A mode that the user chooses while the provider builds the command gives another command. */
      const ptyCommand = async (): Promise<PtyCommand> => {
        const command = await prepared.ptyCommand({ sessionId: info.id, cwd: info.cwd, args: launchArgs(), cols: entry.cols, rows: entry.rows, env: merged.env });
        goesOn();
        return info.permissionMode === entry.info.permissionMode ? command : ptyCommand();
      };
      const command = await ptyCommand();
      logDropped(info.id, command);
      const inbox = new HookInbox(inboxDir, (record) => this.onFileHook(entry, record));
      let proc: nodePty.IPty;
      try {
        requireAbsoluteFile(command);
        this.assertLaunchOpen(entry);
        proc = nodePty.spawn(command.file, [...command.args], {
          name: 'xterm-256color',
          cols: entry.cols,
          rows: entry.rows,
          cwd: command.cwd,
          env: { ...command.env },
        });
      } catch (error) {
        inbox.dispose();
        throw error;
      }
      environment.attach(info.id, proc.pid);
      entry.started = new Promise<void>((resolve) => (entry.markStarted = resolve));
      entry.inbox = inbox;
      entry.process = proc;
      entry.ended = new Promise<void>((resolve) => {
        proc.onExit(({ exitCode, signal }) => {
          if (entry.process === proc) this.onExit(entry, exitCode, signalName(signal));
          resolve();
        });
      });
      proc.onData((data) => {
        if (entry.process !== proc) return;
        this.appendOutput(entry, entry.outputFilter.write(data));
      });
    } catch (error) {
      entry.pendingPrompt = undefined;
      if (environment !== undefined) await this.release(info.id, environment).catch(logCleanup);
      this.cleanUp(() => this.own(entry, () => this.options.hookEndpoint?.revoke(info.id)));
      this.cleanUp(() => this.own(entry, () => this.options.gates?.forget(info.id)));
      this.cleanUp(() => this.options.onLaunchFailed?.(info));
      if (!this.shuttingDown && entry.closing === undefined) this.cleanUp(() => this.removeInbox(info.id));
      throw launchFailure(error);
    }
  }

  private async launchStream(entry: Entry, environment: AgentEnvironment, inboxDir: string, resume: boolean, launchArgs: () => readonly string[], env: Readonly<Record<string, string>>): Promise<void> {
    if (this.options.streamSpawner === undefined) throw new Error('no stream-json runtime is configured');
    const inbox = new HookInbox(inboxDir, (record) => this.onFileHook(entry, record));
    let stream: StreamProcess;
    try {
      this.assertLaunchOpen(entry);
      const commandOf = environment.processCommand.bind(environment);
      const processCommand: AgentEnvironment['processCommand'] = async (input) => {
        const mode = entry.info.permissionMode;
        const streamCommand = await commandOf({ ...input, args: launchArgs() });
        this.assertLaunchOpen(entry);
        return mode === entry.info.permissionMode ? streamCommand : processCommand(input);
      };
      environment.processCommand = processCommand;
      stream = await this.options.streamSpawner.spawn({ session: entry.info, resume, environment, args: launchArgs(), env, beforeSpawn: () => this.assertLaunchOpen(entry) });
    } catch (error) {
      inbox.dispose();
      throw error;
    }
    environment.attach(entry.info.id, stream.pid);
    entry.started = new Promise<void>((resolve) => (entry.markStarted = resolve));
    entry.inbox = inbox;
    entry.stream = stream;
    entry.ended = new Promise<void>((resolve) => {
      stream.onExit((exitCode, signal) => {
        if (entry.stream === stream) this.onExit(entry, exitCode ?? -1, signal);
        resolve();
      });
    });
  }

  /**
   * Chooses the session's hook transport (0043 section 4.1) and asks the environment for the delivery. Under `http` the
   * endpoint issues a new token for the launch; a delivery that falls back to `inbox-dir` gives the token back.
   */
  private hookDelivery(
    info: SessionRecord,
    environment: AgentEnvironment,
    capabilities: ProviderCapabilities,
    inboxDir: string,
    mcp: McpEndpoint,
    settings: HookSettings,
    userSandbox: boolean,
  ): HookDelivery {
    const hooks = this.options.hookEndpoint;
    const bashSandbox = userSandbox || (this.options.bashSandbox?.(info, capabilities) ?? false);
    const routing = hookRouting({ settings, bashSandbox, endpoint: hooks !== undefined && capabilities.hookTransports.includes('http') });
    const grant = routing.transport === 'http' ? hooks?.grant(info.id, mcp.hostHeader) : undefined;
    const target: HookTarget & HookRouting = { inboxHostDir: inboxDir, httpPath: `/hooks/${encodeURIComponent(info.id)}`, token: grant?.token ?? '', ...routing };
    const delivery = environment.hookDelivery(info.id, target);
    if (delivery.kind !== 'http' && grant !== undefined) hooks?.revoke(info.id);
    return delivery;
  }

  /** A request of the hook endpoint: the payload of an authenticated `http` hook of a session of this service. */
  private onHttpHook(request: HookRequest): void {
    const entry = this.entries.get(request.sessionId);
    if (entry?.hookTransport !== 'http' || !HTTP_HOOK_EVENTS.includes(request.event)) return;
    const { agide_gate: _claimed, ...payload } = request.payload;
    // The inspector's record comes from the app's own gate, never from the payload (0043 section 4.1).
    this.onHook(entry, this.options.gates?.record(request.sessionId, payload) ?? payload);
  }

  /** A payload file of the hook directory. Under `http` only the command hooks of `SessionStart` and `SessionEnd` write there, so any other file is dropped. */
  private onFileHook(entry: Entry, record: unknown): void {
    const event = typeof record === 'object' && record !== null ? (record as { hook_event_name?: unknown }).hook_event_name : undefined;
    // The close signal of a held request is the app's own (status.ts); a payload file never carries it, whatever the transport.
    if (event === PERMISSION_REQUEST_CLOSED) return;
    if (entry.hookTransport === 'http' && (typeof event !== 'string' || !FILE_EVENTS_UNDER_HTTP.has(event))) return;
    this.onHook(entry, record);
  }

  private profileLaunch(): SessionLaunchProfile {
    if (this.options.profileLaunch) return this.options.profileLaunch();
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.options.baseEnv ?? process.env)) if (value !== undefined) env[key] = value;
    const extraEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.options.env ?? {})) if (value !== undefined) extraEnv[key] = value;
    return { claudeConfigDir: undefined, env, extraEnv, toolFiles: [] };
  }

  private onHook(entry: Entry, record: unknown): void {
    if (typeof record !== 'object' || record === null) return;
    const hookEvent = (record as { hook_event_name?: unknown }).hook_event_name;
    if (typeof hookEvent !== 'string') return;
    const payload = record as Readonly<Record<string, unknown>>;
    this.inputTaken(entry, hookEvent, payload);
    // Before the event: a listener that asks for the running subagents at a `SubagentStop` gets the state after it.
    entry.subagents = subagentsAfterHook(entry.subagents, entry.info.status, hookEvent, payload);
    this.promptTaken(entry, hookEvent, payload);
    this.emit({ type: 'session.hook', sessionId: entry.info.id, hookEvent, payload: record });
    if (hookEvent === 'SessionStart' && entry.mcpFileWritten) {
      entry.mcpFileWritten = false;
      void entry.environment?.removeSessionFile(entry.info.id, 'mcp.json').catch(() => undefined);
    }
    if (hookEvent === 'SessionStart' && entry.settingsFileWritten) {
      entry.settingsFileWritten = false;
      void entry.environment?.removeSessionFile(entry.info.id, 'settings.json').catch(() => undefined);
    }
    if (hookEvent === 'Stop') {
      const tasks = (record as { background_tasks?: unknown }).background_tasks;
      this.setInfo(entry, ({ backgroundTasks: _previous, ...info }) => (Array.isArray(tasks) ? { ...info, backgroundTasks: tasks.length } : info));
    }
    const next = statusAfterHook(entry.info.status, hookEvent);
    if (next === undefined) return;
    const wasStarting = entry.info.status === 'starting';
    this.setInfo(entry, (info) => ({ ...info, status: next }));
    if (wasStarting && next === 'idle' && entry.pendingPrompt !== undefined) {
      const prompt = entry.pendingPrompt;
      entry.pendingPrompt = undefined;
      entry.promptTimer = setTimeout(() => void this.typeFirstPrompt(entry.info.id, prompt), this.firstPromptDelayMs);
      entry.promptTimer.unref();
    }
  }

  /** Runs only while the process lives that the prompt was given for: its exit stops the timer. */
  private async typeFirstPrompt(id: SessionId, prompt: string): Promise<void> {
    let reason: string;
    try {
      const delivery = await this.sendText(id, prompt);
      if (delivery.sent) return;
      ({ reason } = delivery);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    this.emit({ type: 'session.text_failed', sessionId: id, text: prompt, reason: `The first prompt was not sent: ${reason}` });
    console.error(`the first prompt of session ${id} was not sent: ${reason}`);
  }

  private appendOutput(entry: Entry, data: string): void {
    if (data === '') return;
    entry.output.append(data);
    this.emit({ type: 'session.output', sessionId: entry.info.id, data });
  }

  private onExit(entry: Entry, exitCode: number, signal: string | null): void {
    this.appendOutput(entry, entry.outputFilter.end());
    const removesInbox = entry.removeInboxOnExit;
    this.options.hookEndpoint?.revoke(entry.info.id);
    entry.pendingPrompt = undefined;
    clearTimeout(entry.promptTimer);
    // The last read of the inbox can hold the prompt that took the unsubmitted text.
    entry.inbox?.stop();
    entry.inbox = undefined;
    entry.unsubmitted = undefined;
    for (const waiter of [...entry.statusWaiters]) waiter();
    entry.process = undefined;
    entry.stream = undefined;
    entry.subagents = new Set();
    entry.promptInput = undefined;
    entry.enters = 0;
    entry.releasing = entry.environment && this.release(entry.info.id, entry.environment).catch(() => undefined);
    // A text that waits for the start gets its answer, also when the exit is not announced.
    entry.markStarted?.();
    entry.markStarted = undefined;
    this.options.gates?.forget(entry.info.id);
    const cancelled = entry.pendingLaunch?.abort.signal.aborted && (!entry.pendingLaunch.stopped || entry.closing !== undefined || this.shuttingDown);
    if (this.entries.get(entry.info.id) === entry && !cancelled) {
      const session = this.setInfo(entry, ({ backgroundTasks: _tasks, ...info }) => ({ ...info, status: 'exited', exitCode }));
      this.emit({ type: 'session.exited', session, exitCode, signal });
    }
    // After the event: its listeners read the last status snapshot there, and a resume by one of them has no inbox yet.
    if (removesInbox) this.cleanUp(() => this.own(entry, () => this.removeInbox(entry.info.id)));
  }

  /** Ends the session's process. A launch in preparation fails first, and a process that it had already spawned is ended like any other. */
  private async shutdownEntry(entry: Entry): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([entry.pendingLaunch?.completion.catch(() => undefined), new Promise<void>((resolve) => { timer = setTimeout(resolve, LAUNCH_END_WAIT_MS); })]);
    } finally { clearTimeout(timer); }
    if (this.entries.get(entry.info.id) !== entry) return;
    await this.endProcess(entry);
  }

  private async endProcess(entry: Entry): Promise<void> {
    const { environment } = entry;
    if ((!entry.process && !entry.stream) || !environment) { await entry.releasing; return; }
    const sessionId = entry.info.id;
    const ended = entry.ended;
    await environment.terminate(sessionId, 'SIGTERM');
    const killer = setTimeout(() => void environment.terminate(sessionId, 'SIGKILL').catch(() => undefined), this.killTimeoutMs);
    try {
      await ended;
      await entry.releasing;
    } finally {
      clearTimeout(killer);
    }
  }

  /**
   * Removes the session files of a launch that has ended and refuses the later writes of its contributors. An environment
   * whose removal fails stays listed for the next try, at the close or at the quit.
   */
  private async release(id: SessionId, environment: AgentEnvironment): Promise<void> {
    this.released.add(environment);
    await environment.releaseSession(id);
    this.environments.delete(environment);
  }

  private markExited(entry: Entry): void {
    this.setInfo(entry, (info) => ({ ...info, status: 'exited' }));
  }

  /** Replaces the info and emits a status change when the status differs. */
  private setInfo(entry: Entry, change: (info: SessionRecord) => SessionRecord): SessionRecord {
    const previous = entry.info;
    let changed = change(previous);
    if (changed.status !== previous.status && (changed.status === 'idle' || changed.status === 'exited')) {
      try {
        changed = this.reconcileFork(changed, entry);
      } catch {
        console.error('could not save session fork completion');
      }
      if (changed.status === 'exited') entry.transcriptExists = undefined;
    }
    const next = changed.status === previous.status ? changed : { ...changed, statusSince: new Date().toISOString() };
    entry.info = next;
    if (next.status !== 'starting') {
      entry.markStarted?.();
      entry.markStarted = undefined;
    }
    if (next.status !== previous.status) {
      for (const waiter of [...entry.statusWaiters]) waiter();
      this.emit({ type: 'session.status_changed', session: next, previous: previous.status });
    }
    return next;
  }

  private reconcileFork(info: SessionRecord, entry: Entry): SessionRecord {
    if (info.forkFrom === undefined || !entry.transcriptExists || this.hasCaseAlias(info.id)) return info;
    const checked = checkFork(info, entry.transcriptExists);
    if (checked !== info) this.store.save(persistedOf(checked));
    return checked;
  }

  private reserve(info: SessionRecord, code: 'invalid_input' | 'launch_failed' = 'invalid_input'): void {
    if (this.entries.has(info.id) || this.closingSessionIds.has(info.id) || this.launchingIds.has(info.id) || hasCaseAlias(info.id, [...this.entries.keys(), ...this.closingSessionIds, ...this.launchingIds]) || !this.store.insert(persistedOf(info))) {
      throw new SessionError(code, `session id ${info.id} is in use`);
    }
  }

  private own(entry: Entry, action: () => unknown): void {
    if (this.entries.get(entry.info.id) === entry) action();
  }

  /** Removes a session whose create failed. One whose row stays keeps its entry, so that a close can remove it. */
  private discard(entry: Entry): void {
    const { id } = entry.info;
    this.cleanUp(() => this.removeInbox(id));
    if (this.cleanUp(() => this.store.remove(id))) this.entries.delete(id);
    else this.markExited(entry);
  }

  /** Runs one step after a failed launch. The caller of the launch gets the cause, so an error of the step is logged; false when there was one. */
  private cleanUp(step: () => void): boolean {
    try {
      step();
      return true;
    } catch (error) {
      logCleanup(error);
      return false;
    }
  }

  private removeInbox(id: SessionId): void {
    if (validId(id) && !this.hasCaseAlias(id)) rmSync(this.inboxDir(id), { recursive: true, force: true });
  }

  private hasCaseAlias(id: SessionId): boolean {
    return hasCaseAlias(id, this.entries.keys()) || hasCaseAlias(id, this.launchingIds) || this.store.hasCaseAlias(id);
  }

  private inboxDir(id: SessionId): string {
    return join(this.options.eventsDir, id);
  }

  private require(id: SessionId): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new SessionError('not_found', `no session ${id}`);
    return entry;
  }

  private requireRunning(id: SessionId): Entry {
    const entry = this.require(id);
    if (entry.info.status === 'exited' || (!entry.process && !entry.stream)) throw new SessionError('not_running', `session ${id} has exited`);
    return entry;
  }

  /** A running PTY session; a stream-json session has no terminal to write to or resize. */
  private requirePty(id: SessionId): Entry {
    const entry = this.requireRunning(id);
    if (!entry.process) throw new SessionError('not_running', `session ${id} has no terminal`);
    return entry;
  }

  private emit(event: SessionEvent): void {
    this.events.emit(publicSessionEvent(event));
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const closedError = (): SessionError => new SessionError('launch_failed', 'session was closed');

const logCleanup = (error: unknown): void => console.error('cleanup after a failed session launch failed', error);

const launchFailure = (error: unknown): SessionError =>
  error instanceof SessionError ? error : new SessionError('launch_failed', `cannot start claude: ${error instanceof Error ? error.message : String(error)}`);

function signalName(signal: number | undefined): string | null {
  if (!signal) return null;
  return Object.entries(osConstants.signals).find(([, value]) => value === signal)?.[0] ?? String(signal);
}

export const LAUNCH_END_WAIT_MS = 3_000;

async function sleep(ms: number, ended: Promise<void> | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const elapsed = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
    await (ended === undefined ? elapsed : Promise.race([elapsed, ended]));
  } finally { clearTimeout(timer); }
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}
