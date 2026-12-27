import { gitConfigProblem } from '../profile/toolFiles';
import type { TitleSource } from '../tree/types';
import type { CommandResult } from '../commands/types';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import type { ProfileSettings } from '../profile/types';
import { defaultSettings } from '../profile/schemas';
import { FakeSessionService } from '../session/FakeSessionService';
import { SURFACE_CLAUDE_SESSION } from '../surfaces/types';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { CopyEngine } from './copy/CopyEngine';
import { nodeCopyFs } from './copy/fsPort';
import type { SetupEvent } from './events';
import type { GithubLoginProcess } from './githubLogin';
import { SetupService, type SetupDeps } from './SetupService';
import { MemorySetupStateStore, type SetupState } from './stateStore';
import type { SetupRunners } from './runners';
import type { CheckResult } from './types';

/** Timers the test fires by hand. */
export class ManualTimers {
  private next = 1;
  readonly pending = new Map<number, { work: () => void; ms: number }>();
  setTimeout(work: () => void, ms: number): unknown {
    const id = this.next++;
    this.pending.set(id, { work, ms });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  /** Runs every timer that is pending now. */
  fire(): void {
    const due = [...this.pending.entries()];
    for (const [id, timer] of due) {
      this.pending.delete(id);
      timer.work();
    }
  }
}

export class FakeGithubProcess implements GithubLoginProcess {
  killed = 0;
  private outputs: ((text: string) => void)[] = [];
  private exits: ((code: number | null) => void)[] = [];
  onOutput(listener: (text: string) => void): void {
    this.outputs.push(listener);
  }
  onExit(listener: (code: number | null) => void): void {
    this.exits.push(listener);
  }
  kill(): void {
    this.killed += 1;
  }
  print(text: string): void {
    for (const listener of this.outputs) listener(text);
  }
  exit(code: number | null): void {
    for (const listener of this.exits) listener(code);
  }
}

export interface RigOptions {
  readonly settings?: Partial<Omit<ProfileSettings, 'schema'>>;
  readonly login?: CheckResult;
  readonly github?: CheckResult;
  readonly withSpawn?: boolean;
  /** The setup state the profile starts with. */
  readonly state?: SetupState;
}

/** One profile's setup over in-memory services, fake tools and timers the test fires. */
export class SetupRig {
  readonly tree = new InMemoryTreeService();
  private clock = Date.parse('2026-12-07T10:00:00.000Z');
  readonly inbox = new InMemoryInboxService(this.tree, { now: () => new Date((this.clock += 1000)) });
  readonly sessions = new FakeSessionService();
  readonly timers = new ManualTimers();
  readonly events: SetupEvent[] = [];
  readonly invoked: { id: string; input: unknown }[] = [];
  readonly errors: unknown[] = [];
  readonly checksRun: string[] = [];
  readonly state: MemorySetupStateStore;
  readonly processes: FakeGithubProcess[] = [];
  readonly spawned: { args: readonly string[]; env: Record<string, string> }[] = [];
  login: CheckResult;
  github: CheckResult;
  settings: ProfileSettings;
  name = 'Work';
  running = false;

  constructor(private readonly options: RigOptions = {}) {
    this.settings = { ...defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/p/claude' }), ...options.settings };
    this.state = new MemorySetupStateStore(options.state);
    this.login = options.login ?? { ok: false };
    this.github = options.github ?? { ok: false };
  }

  readonly runners: SetupRunners = {
    claude: async () => {
      this.checksRun.push('login');
      return this.login;
    },
    gh: async () => {
      this.checksRun.push('github');
      return this.github;
    },
  };

  private readonly invoke: SetupDeps['invoke'] = async (id, input): Promise<CommandResult> => {
    this.invoked.push({ id, input });
    if (id === 'session_create') {
      const { folderId, cwd, title, titleSource } = input as { folderId: string; cwd: string; title: string; titleSource: TitleSource };
      const session = await this.sessions.create({ folderId, cwd, title });
      const leaf = this.tree.createLeaf({ title, titleSource, parentId: folderId, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id });
      return { ok: true, value: { sessionId: session.id, leafId: leaf.id } };
    }
    return { ok: true, value: {} };
  };

  deps(overrides: Partial<SetupDeps> = {}): SetupDeps {
    return {
      profileName: () => this.name,
      settings: () => this.settings,
      state: this.state,
      updateSettings: (change) => {
        this.settings = { ...this.settings, ...change };
        return this.settings;
      },
      tree: this.tree,
      inbox: this.inbox,
      sessions: this.sessions,
      invoke: this.invoke,
      emit: (event) => this.events.push(event),
      runners: this.runners,
      gitProblem: (path, expected) => path === '/p/tools/gitconfig' ? undefined : gitConfigProblem(path, expected),
      toolEnv: () => ({ PATH: '/bin', GH_CONFIG_DIR: '/p/tools/gh', GIT_CONFIG_GLOBAL: '/p/tools/gitconfig' }),
      githubConfigDir: () => '/p/tools/gh',
      loginCwd: () => '/cwd',
      copy: new CopyEngine({ fs: nodeCopyFs, home: '/nowhere', env: {}, now: () => new Date(this.clock), target: () => '/p/claude', others: () => [], hasRunningSession: () => this.running }),
      fs: { ...nodeCopyFs, stat: (path) => path === '/p/tools/gitconfig' ? { kind: 'file', size: 0, mode: 0o600 } : nodeCopyFs.stat(path) },
      timers: this.timers,
      now: () => new Date(this.clock),
      onError: (error) => this.errors.push(error),
      ...(this.options.withSpawn === true
        ? {
            githubSpawn: (args: readonly string[], env: Record<string, string>) => {
              const started = new FakeGithubProcess();
              this.processes.push(started);
              this.spawned.push({ args, env });
              return started;
            },
          }
        : {}),
      ...overrides,
    };
  }

  /** A service as the module makes it at start; waits for the start to finish. */
  async start(overrides: Partial<SetupDeps> = {}): Promise<SetupService> {
    const service = new SetupService(this.deps(overrides));
    await service.started;
    return service;
  }

  /** The open and done setup items of the inbox. */
  items() {
    return this.inbox.list({ kinds: ['reminder'], states: ['new', 'seen', 'snoozed', 'done'] }).filter((item) => item.origin === 'setup');
  }

  openMessages(): string[] {
    return this.items().filter((item) => item.state !== 'done').map((item) => item.message).sort();
  }

  folderTitles(): string[] {
    return this.tree.children(null).map((node) => node.title);
  }

  focused(): string[] {
    return this.invoked.filter((call) => call.id === 'ui_focus_node').map((call) => (call.input as { nodeId: string }).nodeId);
  }
}

/** Lets promise callbacks that were queued by the test run. */
export const flush = async (): Promise<void> => {
  for (let index = 0; index < 5; index++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};
