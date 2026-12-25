import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import type { HookRequest } from '../hooks/types';
import { FakeProvider } from '../isolation/FakeProvider';
import type { AgentEnvironment, ProviderCapabilities } from '../isolation/types';
import { PtySessionService, type PtySessionServiceOptions } from './PtySessionService';
import type { SessionStore } from './SessionStore';
import type { StreamSpawnRequest } from './streamSpawner';
import type { LaunchPath, PermissionMode, SessionEvent } from './types';

/** A terminal without a process: it records what is typed, and the test or the environment's `terminate` ends it. */
export class FakePty {
  readonly pid = 0;
  readonly writes: string[] = [];
  /** A thrown error stands for a terminal that takes no input. */
  failWith: Error | undefined;
  private onEnd: ((event: { exitCode: number }) => void) | undefined;

  write(data: string): void {
    if (this.failWith) throw this.failWith;
    this.writes.push(data);
  }
  onData(): void {}
  resize(): void {}
  onExit(listener: (event: { exitCode: number }) => void): void {
    this.onEnd = listener;
  }
  exit(exitCode = 0): void {
    const end = this.onEnd;
    this.onEnd = undefined;
    end?.({ exitCode });
  }
}

/** A step of a launch that the test holds: `reached` resolves when the launch waits there, `open` lets it go on. */
export interface HeldStep {
  readonly reached: Promise<void>;
  readonly open: () => void;
}

export const LAUNCH_STEPS = ['check', 'prepare', 'mcpConfig', 'contribute', 'mcp.json', 'extraArgs', 'settings.json', 'ptyCommand'] as const;
export type LaunchStep = (typeof LAUNCH_STEPS)[number];

export const SESSION_ID = '11111111-1111-4111-8111-111111111111';

/**
 * A `PtySessionService` with one exited session, every step of whose launch the test can hold, and no process: `node-pty` is
 * mocked by the test file, which passes the terminals it makes, and the stream-json spawner is a fake.
 */
export function launchRig(terminals: FakePty[], options: { launchPath?: LaunchPath; permissionMode?: PermissionMode; capabilities?: Partial<ProviderCapabilities>; service?: Partial<PtySessionServiceOptions> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'launch-rig-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const held = new Map<LaunchStep | 'spawn', { reach: () => void; wait: Promise<void> }>();
  const hold = (step: LaunchStep | 'spawn'): HeldStep => {
    let reach = (): void => undefined;
    let open = (): void => undefined;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    held.set(step, { reach: () => reach(), wait: new Promise<void>((resolve) => (open = resolve)) });
    return { reached, open: () => (held.delete(step), open()) };
  };
  const at = async (step: LaunchStep | 'spawn'): Promise<void> => {
    const waiting = held.get(step);
    waiting?.reach();
    await waiting?.wait;
  };

  const provider = new FakeProvider({ sessionFilesDir: join(dir, 'files'), command: { file: process.execPath, args: [], cwd: dir, env: {} }, ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }) });
  const streams: (FakePty & { sendText(text: string): void })[] = [];
  const terminated: string[] = [];
  const check = provider.check.bind(provider);
  provider.check = async () => (await at('check'), check());
  const prepare = provider.prepare.bind(provider);
  const wrapped = new Set<AgentEnvironment>();
  provider.prepare = async (spec) => {
    await at('prepare');
    const environment = await prepare(spec);
    if (wrapped.has(environment)) return environment;
    wrapped.add(environment);
    const command = environment.ptyCommand.bind(environment);
    environment.ptyCommand = async (launch) => (await at('ptyCommand'), command(launch));
    const write = environment.writeSessionFile.bind(environment);
    environment.writeSessionFile = async (id, name, content) => {
      if (name === 'mcp.json' || name === 'settings.json') await at(name);
      return write(id, name, content);
    };
    environment.terminate = async (id) => {
      terminated.push(id);
      for (const terminal of [...terminals, ...streams]) terminal.exit(143);
    };
    return environment;
  };

  const grants = { hooks: new Set<string>(), mcp: new Set<string>(), gates: new Set<string>(), issued: 0 };
  let listener: (request: HookRequest) => void = () => undefined;
  const spawned: StreamSpawnRequest[] = [];
  const events: SessionEvent[] = [];
  const row = { id: SESSION_ID, folderId: 'f', title: 'S', cwd: dir, launchPath: options.launchPath ?? 'pty', permissionMode: options.permissionMode ?? 'default', createdAt: new Date(0).toISOString() } as const;
  const store = { load: () => [row], save: () => undefined, insert: () => true, remove: () => undefined, hasCaseAlias: () => false } satisfies SessionStore;
  const service = new PtySessionService({
    eventsDir: join(dir, 'events'),
    provider,
    baseEnv: {},
    submitDelayMs: 20,
    textSettleMs: 40,
    firstPromptDelayMs: 40,
    store,
    hookEndpoint: {
      grant: (id: string) => {
        grants.hooks.add(id);
        grants.issued += 1;
        return { sessionId: id, token: 'placeholder' };
      },
      revoke: (id: string) => void grants.hooks.delete(id),
      subscribe: (to: typeof listener) => ((listener = to), () => undefined),
      addContributor: () => () => undefined,
    } as never,
    hookSettings: () => ({ transport: 'http', approvalWaitMinutes: 10, bashSandboxLoopback: false }) as never,
    gates: { set: (id: string) => void grants.gates.add(id), forget: (id: string) => void grants.gates.delete(id), record: (_id: string, payload: unknown) => payload } as never,
    mcpConfig: async (session) => {
      grants.mcp.add(session.id);
      grants.issued += 1;
      await at('mcpConfig');
      return { mcpServers: {} };
    },
    onLaunchFailed: (session) => void grants.mcp.delete(session.id),
    contributors: () => [{ id: 'gate', contribute: async (context) => (await context.writeSessionFile('gate.json', '{}'), await at('contribute'), {}) }],
    extraArgs: async () => (await at('extraArgs'), []),
    streamSpawner: {
      spawn: async (request) => {
        spawned.push(request);
        await at('spawn');
        const stream = Object.assign(new FakePty(), { sendText: (text: string) => void stream.write(text) });
        streams.push(stream);
        return { pid: 0, sendText: stream.sendText, onExit: (end: (code: number | null, signal: string | null) => void) => stream.onExit(({ exitCode }) => end(exitCode, null)) };
      },
    },
    ...options.service,
  });
  // As the session module does.
  service.subscribe((event) => {
    events.push(event);
    if (event.type === 'session.closed') grants.mcp.delete(event.sessionId);
    if (event.type === 'session.exited') grants.mcp.delete(event.session.id);
  });
  return {
    dir,
    provider,
    service,
    hold,
    grants,
    spawned,
    streams,
    terminated,
    events,
    /** The hook endpoint of the service, for a second subscriber. */
    onHook: (to: (request: HookRequest) => void) => {
      const first = listener;
      listener = (request) => (first(request), to(request));
      return () => undefined;
    },
    /** An authenticated hook of the CLI; a `Stop` makes a starting session idle. */
    hook: (event: string, payload: object = {}, sessionId = SESSION_ID) => listener({ sessionId, event, payload: { hook_event_name: event, ...payload } } as unknown as HookRequest),
  };
}

/** Lets the queued microtasks and the timers of `ms` run. */
export const pause = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
