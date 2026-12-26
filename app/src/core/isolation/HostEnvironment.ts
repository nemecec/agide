import { readFile } from 'node:fs/promises';
import { routingOf } from '../hooks/httpHookSettings';
import type { SessionId } from '../session/types';
import { SessionFiles } from './SessionFiles';
import {
  IsolationError,
  type AgentEnvironment,
  type ClaudeLaunch,
  type EnvironmentSpec,
  type HookDelivery,
  type HookTarget,
  type McpEndpoint,
  type ProcessLaunch,
  type ProviderId,
  type PtyCommand,
  type SessionFileName,
  type ToolLaunch,
} from './types';
import { signalProcess } from './safeSignal';

/**
 * Base of the environments whose session files, hook inbox and transcripts are plain host paths: the local
 * provider, srt and the container provider (which mounts the same paths into the container). Subclasses build
 * the command and may end more than the attached client process.
 */
export abstract class HostEnvironment implements AgentEnvironment {
  abstract readonly provider: ProviderId;
  readonly paths = { toEnv: (hostPath: string) => hostPath, toHost: (envPath: string): string | undefined => envPath };
  protected readonly pids: Map<SessionId, number>;
  protected readonly sessions: Set<SessionId>;
  protected readonly inboxes: Map<SessionId, string>;
  readonly spec: EnvironmentSpec;

  constructor(
    readonly id: string,
    spec: EnvironmentSpec,
    protected readonly files: SessionFiles,
    state: HostEnvironmentState,
  ) {
    this.spec = immutableSpec(spec);
    this.pids = state.pids;
    this.sessions = state.sessions;
    this.inboxes = state.inboxes;
  }

  abstract ptyCommand(launch: ClaudeLaunch): Promise<PtyCommand>;
  abstract processCommand(launch: ProcessLaunch): Promise<PtyCommand>;

  /** Runs the program on the host with the given environment; confined providers override it. */
  toolCommand(launch: ToolLaunch): Promise<PtyCommand> {
    const [file = '', ...args] = launch.argv;
    if (file === '') throw new IsolationError('invalid', 'a tool launch needs a command');
    return Promise.resolve({ file, args, cwd: launch.cwd, env: { ...launch.env } });
  }

  /** Host name the CLI in the environment dials for the app endpoint. */
  protected appHost(): string {
    return '127.0.0.1';
  }

  async writeSessionFile(sessionId: SessionId, name: SessionFileName, content: string): Promise<string> {
    const path = this.files.write(sessionId, name, content);
    this.sessions.add(sessionId);
    return path;
  }

  removeSessionFile(sessionId: SessionId, name: SessionFileName): Promise<void> {
    this.files.removeFile(sessionId, name);
    return Promise.resolve();
  }

  /**
   * `http` when the target's routing asks for it (the session service decides from the profile's hook settings and
   * the Bash sandbox, 0043 section 4.1), else `inbox-dir`. The hook directory stays in use under `http` for the
   * `SessionStart` and `SessionEnd` command hooks. The URL uses the host the environment dials for the app.
   */
  hookDelivery(sessionId: SessionId, target: HookTarget): HookDelivery {
    this.inboxes.set(sessionId, target.inboxHostDir);
    const routing = routingOf(target);
    if (routing.transport !== 'http') return { kind: 'inbox-dir', dir: target.inboxHostDir };
    const url = `http://${this.appHost()}:${this.spec.appEndpoint.port}${target.httpPath}`;
    return { kind: 'http', url, token: target.token, dir: target.inboxHostDir, loopbackInSandbox: routing.loopbackInSandbox };
  }

  mcpEndpoint(sessionId: SessionId): McpEndpoint {
    const host = `${this.appHost()}:${this.spec.appEndpoint.port}`;
    return { url: `http://${host}/mcp/${encodeURIComponent(sessionId)}`, hostHeader: host };
  }

  attach(sessionId: SessionId, pid: number): void {
    this.sessions.add(sessionId);
    this.pids.set(sessionId, pid);
  }

  /** Rejects when the system refuses the signal and never throws: the caller of a timer catches the promise only. */
  async terminate(sessionId: SessionId, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    const pid = this.pids.get(sessionId);
    if (pid !== undefined) signalProcess(pid, signal);
  }

  async readFile(envPath: string): Promise<Uint8Array> {
    return readFile(envPath);
  }

  async releaseSession(sessionId: SessionId): Promise<void> {
    this.files.remove(sessionId);
    this.pids.delete(sessionId);
    this.inboxes.delete(sessionId);
    this.sessions.delete(sessionId);
  }

  dispose(): Promise<void> {
    return this.releaseAll();
  }

  private async releaseAll(): Promise<void> {
    const failures: unknown[] = [];
    for (const sessionId of [...this.sessions]) {
      try { await this.releaseSession(sessionId); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Could not release session files');
  }
}

/** Session bookkeeping shared by the launches of an environment key. */
export class HostEnvironmentState {
  readonly pids = new Map<SessionId, number>();
  readonly sessions = new Set<SessionId>();
  readonly inboxes = new Map<SessionId, string>();
}

export function immutableSpec(spec: EnvironmentSpec): EnvironmentSpec {
  const copy = structuredClone(spec);
  const freeze = (value: object): void => {
    for (const child of Object.values(value)) if (child !== null && typeof child === 'object') freeze(child);
    Object.freeze(value);
  };
  freeze(copy);
  return copy;
}

const cleanedSessionDirectories = new Set<string>();

/** Removes leftovers before the first launch that uses this directory in the app process. */
export function cleanSessionDirectory(root: string): void {
  if (cleanedSessionDirectories.has(root)) return;
  new SessionFiles(root).removeAll();
  cleanedSessionDirectories.add(root);
}
