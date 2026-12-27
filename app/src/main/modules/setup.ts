import { mkdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { z } from 'zod';
import { CommandError, type CommandErrorCode } from '../../core/commands/index';
import type { InboxService } from '../../core/inbox/index';
import type { Timers } from '../../core/inbox/ViewTracker';
import { refusedSessionDirectory } from '../../core/isolation/appState';
import { hostTools } from '../../core/isolation/hostTools';
import { profileEnv, profilePaths, ProfileError, type ProfileService } from '../../core/profile/index';
import { defaultSessionCwd, resolveClaudeBinary, type SessionService } from '../../core/session/index';
import {
  COPY_ITEM_IDS, COPY_MAX_FILES,
  CHECKED_STEPS,
  CopyEngine,
  CopyError,
  FileSetupStateStore,
  GITHUB_LOGIN_TIMEOUT_MS,
  hostRunners,
  MemorySetupStateStore,
  nodeCopyFs,
  SetupError,
  SetupService,
  STEP_IDS,
  type GithubLoginSpawn,
  type SetupErrorCode,
  type SetupRunners,
} from '../../core/setup/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';

/** What a test passes in place of the real tools and clock. The app leaves it out. */
export interface SetupModuleOptions {
  readonly runners?: SetupRunners;
  /** Replaces the spawner that starts the real `gh`. */
  readonly githubSpawn?: GithubLoginSpawn;
  /** The time after which the `gh` child of the sign-in is ended. Default 15 minutes. */
  readonly githubTimeoutMs?: number;
  readonly timers?: Timers;
  readonly pollMs?: number;
  readonly home?: string;
  /** The home folder of the account. Default: the one the system reports. */
  readonly accountHome?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function accountHomeFolder(): string | undefined {
  try {
    return userInfo().homedir;
  } catch {
    return undefined;
  }
}

const realTimers: Timers = {
  setTimeout: (work, ms) => {
    const handle = setTimeout(work, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** `gh auth login` writes a few lines; more than this ends the child. */
const GITHUB_OUTPUT_MAX_BYTES = 64 * 1024;

/**
 * Starts `gh` through the host tool module (the trusted PATH, a working directory that holds nothing) with the environment
 * the service gives it and no standard input. The child's own handle ends it: `kill` signals that pid only.
 */
function hostGithubSpawn(timeoutMs: number): GithubLoginSpawn {
  return (args, env) => {
    const outputs: ((text: string) => void)[] = [];
    const exits: ((exitCode: number | null) => void)[] = [];
    const child = hostTools().execFile('gh', args, { env, timeout: timeoutMs, maxBuffer: GITHUB_OUTPUT_MAX_BYTES }, (error) => {
      const code = (error as { code?: unknown } | null)?.code;
      const exitCode = error === null ? 0 : typeof code === 'number' ? code : null;
      for (const listener of exits) listener(exitCode);
    });
    if (child === undefined) throw new Error('gh is not installed or not on the PATH of this app');
    child.stdin?.on('error', () => undefined);
    child.stdin?.end();
    const forward = (chunk: unknown): void => {
      const text = String(chunk);
      for (const listener of outputs) listener(text);
    };
    child.stderr?.on('data', forward);
    child.stdout?.on('data', forward);
    return {
      onOutput: (listener) => void outputs.push(listener),
      onExit: (listener) => void exits.push(listener),
      kill: () => void child.kill(),
    };
  };
}

const exempt = 'Agents do not set up profiles: 0017 allows no action across profiles and the steps hold the login and the credentials of the user.';

const COPY_ERROR_CODES: Record<string, CommandErrorCode> = {
  invalid: 'invalid_input',
  not_found: 'not_found',
  limit: 'limit_reached',
  session_running: 'refused',
  unreadable_target: 'failed',
};

const SETUP_ERROR_CODES: Record<SetupErrorCode, CommandErrorCode> = {
  invalid: 'invalid_input',
  failed: 'failed',
  not_applicable: 'refused',
};

function failed(error: unknown): never {
  if (error instanceof SetupError) throw new CommandError(SETUP_ERROR_CODES[error.code], error.message);
  if (error instanceof CopyError) throw new CommandError(COPY_ERROR_CODES[error.code] ?? 'failed', error.message, error.code === 'session_running' ? { reason: 'session_running' } : undefined);
  if (error instanceof ProfileError) throw new CommandError(error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
  throw error;
}

const guarded = <T>(work: () => T): T => {
  try {
    return work();
  } catch (error) {
    return failed(error);
  }
};

/**
 * Setup module (0052). The folder of step leaves, their reminders, the checks of `claude` and `gh`, the login terminal, the
 * GitHub sign-in, the ssh step and the copy from a Claude folder. It comes last in the module order, after `files`: it needs
 * the profile, the tree, the inbox, the sessions and the command registry. None of its commands is an MCP tool.
 */
export function init(ctx: ModuleContext, deps: { tree: TreeService; inbox: InboxService; sessions: SessionService; profile: ProfileService }, options: SetupModuleOptions = {}): ModuleHandle<SetupService> {
  const { tree, inbox, sessions, profile } = deps;
  const root = ctx.profile?.root;
  const id = profile.id;
  const paths = root === undefined ? undefined : profilePaths(root, id);
  const env = options.env ?? process.env;
  const settings = (): ReturnType<ProfileService['settings']> => profile.settings();

  const home = options.home ?? env['HOME'] ?? homedir();
  const accountHome = options.accountHome ?? accountHomeFolder();
  const copy = new CopyEngine({
    fs: nodeCopyFs,
    home,
    sensitiveHomes: [...new Set([home, ...(accountHome === undefined ? [] : [accountHome])])],
    ...(root === undefined ? {} : { appRoot: root }),
    env,
    now: () => new Date(),
    target: () => {
      const location = settings().claudeConfig;
      return location.mode === 'directory' ? location.path : undefined;
    },
    others: () =>
      root === undefined
        ? []
        : profile.store
            .list()
            .filter((definition) => definition.id !== id)
            .map((definition) => ({ name: definition.name, claudeDir: profilePaths(root, definition.id).claude })),
    hasRunningSession: () => sessions.list().some((session) => session.status !== 'exited'),
  });

  const service = new SetupService({
    profileName: () => profile.definition().name,
    settings,
    state: paths === undefined ? new MemorySetupStateStore() : new FileSetupStateStore(paths.setup),
    updateSettings: (change) => profile.store.updateSettings(id, change),
    tree,
    inbox,
    sessions,
    invoke: (command, input) => ctx.commands.invoke(command, input, { kind: 'ui' }),
    emit: (event) => ctx.events.emit(event),
    runners: options.runners ?? hostRunners(() => resolveClaudeBinary()),
    toolEnv: () => (paths === undefined ? undefined : profileEnv(process.env, settings(), paths)),
    githubConfigDir: () => paths?.tools.gh,
    // No session runs inside the app data, so no directory is made there: `session_create` then refuses it with the reason. The provider does not matter, because a directory that holds the app data exists already.
    loginCwd: () => {
      const directory = defaultSessionCwd(`login-${id}`);
      if (refusedSessionDirectory(directory, root ?? ctx.dataDir, () => false) === undefined) mkdirSync(directory, { recursive: true, mode: 0o700 });
      return directory;
    },
    copy,
    fs: nodeCopyFs,
    timers: options.timers ?? realTimers,
    githubSpawn: options.githubSpawn ?? hostGithubSpawn(options.githubTimeoutMs ?? GITHUB_LOGIN_TIMEOUT_MS),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    onError: (error) => console.error('profile setup:', error),
  });

  const none = z.strictObject({});
  const unregister = [
    ctx.commands.register({
      id: 'setup_status',
      title: 'Profile setup status',
      description: 'The steps of this profile\'s setup with their state, leaf and reminder.',
      input: none,
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: () => service.status(),
    }),
    ctx.commands.register({
      id: 'setup_open',
      title: 'Profile setup',
      description: 'Recreates the setup folder, the missing leaves and the reminders of every step that is not done, and shows the first of them. With a step it recreates and shows only that step.',
      input: z.strictObject({ step: z.enum(STEP_IDS).optional() }),
      ui: { menu: 'app' },
      mcp: false,
      mcpExempt: exempt,
      run: (input) => service.open(input.step),
    }),
    ctx.commands.register({
      id: 'setup_check',
      title: 'Check the setup again',
      description: 'Runs the sign-in checks of Claude and GitHub for this profile and answers the new status.',
      input: z.strictObject({ steps: z.array(z.enum(CHECKED_STEPS)).min(1).optional() }),
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: (input) => service.check(input.steps),
    }),
    ctx.commands.register({
      id: 'setup_login_start',
      title: 'Open the login terminal',
      description: 'Starts the Claude login terminal of this profile in the setup folder, or shows the one that runs, beside the login step.',
      input: none,
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: () => service.loginStart().catch(failed),
    }),
    ctx.commands.register({
      id: 'setup_github_info',
      title: 'GitHub sign-in command',
      description: 'The command that signs in to GitHub for this profile in the user\'s own Terminal.',
      input: none,
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: () => guarded(() => service.githubInfo()),
    }),
    ctx.commands.register({
      id: 'setup_github_login_start',
      title: 'Sign in to GitHub in the app',
      description: 'Starts gh in the browser flow for this profile. The one-time code and the address arrive in the event setup.github_login.',
      input: none,
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: () => guarded(() => service.githubLoginStart()),
    }),
    ctx.commands.register({
      id: 'setup_github_login_cancel',
      title: 'Cancel the GitHub sign-in',
      description: 'Ends the running GitHub sign-in of this profile.',
      input: none,
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: () => service.githubLoginCancel(),
    }),
    ctx.commands.register({
      id: 'setup_set_ssh',
      title: 'Choose an ssh key',
      description: 'Records the ssh agent socket and the public key file of this profile and regenerates its ssh configuration file.',
      input: z.strictObject({ agentSocket: z.string().min(1).max(4096), publicKeyFile: z.string().min(1).max(4096) }),
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: (input) =>
        guarded(() => {
          service.setSsh(input);
          return { saved: true };
        }),
    }),
    ctx.commands.register({
      id: 'setup_copy_sources',
      title: 'Claude folders to copy from',
      description: 'The Claude folders that can be the source of a copy into this profile.',
      input: none,
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: () => guarded(() => service.copySources()),
    }),
    ctx.commands.register({
      id: 'setup_copy_preview',
      title: 'Preview the copy',
      description: 'Names what a Claude folder offers for copying: items, environment variable names, servers, marketplaces and plugins. No value is returned.',
      input: z.strictObject({ source: z.string().min(1).max(4096), outsideLinks: z.array(z.string().min(1).max(4200)).max(COPY_MAX_FILES).default([]) }),
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: (input) => guarded(() => service.copyPreview(input.source, input.outsideLinks)),
    }),
    ctx.commands.register({
      id: 'setup_copy_apply',
      title: 'Copy from a Claude folder',
      description: 'Copies the ticked items, servers and links out of the source from a Claude folder into the folder of this profile, once.',
      input: z.strictObject({
        source: z.string().min(1).max(4096),
        items: z.array(z.enum(COPY_ITEM_IDS)).max(COPY_ITEM_IDS.length),
        mcpServers: z.array(z.string().min(1).max(200)).max(200),
        outsideLinks: z.array(z.string().min(1).max(4200)).max(COPY_MAX_FILES).default([]),
        replace: z.boolean().default(false),
      }),
      ui: false,
      mcp: false,
      mcpExempt: exempt,
      run: (input) => guarded(() => service.copyApply(input)),
    }),
  ];

  return {
    service,
    dispose: () => {
      for (const off of unregister) off();
      service.dispose();
    },
  };
}
