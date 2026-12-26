import { mkdirSync } from 'node:fs';
import { resolveClaudeBinary } from '../session/env';
import type { SessionId } from '../session/types';
import { AgentWritableRegistry, directoryOf, MOVED, PATTERN_ENTRY, patternEntry, sessionDirectories } from './agentWritable';
import { appStateRefusal, LEADS_TO_APP_STATE, type AppStatePaths } from './appState';
import { cleanSessionDirectory, HostEnvironment, HostEnvironmentState } from './HostEnvironment';
import { signalProcess, signalProcessGroup } from './safeSignal';
import { findExecutable, insideRoute, splitHostVariables } from './hostLaunch';
import { HOST_PROGRAMS, HostTools, hostDirectory, hostTools, INCOMPLETE_CAUSE, RECORDED_CAUSE } from './hostTools';
import { checkDirectories, followPath, formsOf, GUARDED, UNFOLLOWED, UNFOLLOWED_FIX } from './launchDirectories';
import { launchEnv } from './launchEnv';
import { SessionFiles } from './SessionFiles';
import { insideArgv, launcherArgv } from './statusLauncher';
import { buildSrtSettings, buildToolSrtSettings } from './srtSettings';
import {
  IsolationError,
  type AgentEnvironment,
  type ClaudeLaunch,
  type EnvironmentSpec,
  type IsolationProvider,
  type ProviderCapabilities,
  type ProcessLaunch,
  type ProviderCheck,
  type PtyCommand,
  type ToolLaunch,
} from './types';

export interface SrtProviderOptions {
  /** Host directory for 0600 session files, normally `<profile data>/sessions`. */
  readonly sessionFilesDir: string;
  /** The `srt` executable of `@anthropic-ai/sandbox-runtime`: a path, or a name looked up on PATH. */
  readonly srtBinary: string;
  /** The PATH the sandbox runtime and its helpers are looked up on, outside the sandbox: the app's own, never the profile's. Defaults to `process.env.PATH`. Ignored when `hostTools` is given. */
  readonly appPath?: string;
  /** Finds `srt` and `node` and gives the host-side PATH. It must read `writable`. Defaults to one over `appPath` that excludes the directories of `writable`. */
  readonly hostTools?: HostTools;
  /** The directories the agents of the profile may write; this provider adds the workspace, the working directory and the inbox of every launch that goes ahead. Defaults to a registry of its own. */
  readonly writable?: AgentWritableRegistry;
  /** Defaults to `resolveClaudeBinary(process.env)`. */
  readonly claudeBinary?: string;
  /** Directory of the generated srt settings file per session (0700, file 0600). */
  readonly settingsDir: string;
  /** Where the state of the app lies: a launch that would make it writable is refused. */
  readonly appState: AppStatePaths;
  /** Write allowances beyond the workspace, the hook inbox, the Claude configuration and the CLI temp directory. */
  readonly extraWritePaths?: readonly string[];
  /** Paths the agent may not read, for example the directories of other credentials. */
  readonly extraDenyRead?: readonly string[];
  /** The entries of the stored options that are not valid (`parseIsolationOptions`): the provider starts nothing while there is one. */
  readonly invalidOptions?: readonly string[];
  /** The profile database (`<data>/app.db`): a session may not read it or its journal files. */
  readonly profileDatabase?: string;
  /** The `profiles` directory of the app root: a session may not read the database of any profile below it either. */
  readonly profilesDirectory?: string;
  /** The directory of the own profile below `profilesDirectory`: with it, a session reads the directory of no other profile. */
  readonly profileDirectory?: string;
  /** The lock directory of the machine (`<app root>/coord/`): a session may not read it. */
  readonly machineLockDirectory?: string;
  /** Programs the profile configures for the host beyond this provider's own, such as the docker client. */
  readonly hostPrograms?: () => readonly string[];
  /** The home directory, the user id and the platform that the default Claude configuration and the temporary directory of the CLI follow from. Default: those of the app. */
  readonly home?: string;
  readonly uid?: number;
  readonly platform?: NodeJS.Platform;
}

export const SRT_INSTALL_FIX = 'Install it with `pnpm add -g @anthropic-ai/sandbox-runtime` and enter its path in the field of this provider.';
export const NODE_INSTALL_FIX = 'Install Node.js in a directory that no agent may write, for example with Homebrew.';

/** Where a user finds `extraWritePaths`, which no screen of the app shows. */
const EXTRA_WRITE_SETTING = '`isolation.options.extraWritePaths` in the `settings.json` of the profile';

/** The reason of a session and of a check while an entry of the options is not valid. */
export const INVALID_OPTIONS = 'the isolation options of the profile hold an entry that is not valid, so a denial could be missing';

const invalidOptionsFix = (entry: string): string => `Correct ${entry} in \`isolation.options\` in the \`settings.json\` of the profile.`;

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const SETTINGS_FILE = 'srt.json';

export { findExecutable };

const cleanedSettings = new Set<string>();

/**
 * Anthropic's sandbox runtime around the whole `claude` process (0022 section 6 row 2, probe I1):
 * `srt -s <settings> -- claude <args>`. The settings carry the filesystem and network policy and the keys the TUI
 * and the app MCP server need (`allowPty`, `allowLocalBinding`).
 */
export class SrtProvider implements IsolationProvider {
  readonly id = 'srt';
  readonly capabilities: ProviderCapabilities = {
    filesystem: 'enforced',
    /** The proxy allowlist holds for the whole process; loopback is open because of `allowLocalBinding`. */
    network: 'allowlist',
    /** I1: the Keychain stays readable inside srt, so the agent can read its own login. */
    login: 'host-keychain',
    hookTransports: ['inbox-dir', 'http'],
    transcripts: 'host-files',
  };
  private readonly environments = new Map<string, HostEnvironmentState>();
  /** Looked up for each provider check and environment preparation. A prepared environment keeps its CLI. */
  private get claudeBinary(): string { return this.options.claudeBinary ?? resolveClaudeBinary(process.env); }
  private readonly writable: AgentWritableRegistry;
  private readonly tools: HostTools;

  constructor(readonly options: SrtProviderOptions) {
    this.writable = options.writable ?? new AgentWritableRegistry(() => ({ claudeConfigDir: undefined, extraWritePaths: options.extraWritePaths }));
    // The provider keeps the entries it was built with for every session it starts, also after the profile no longer names them.
    this.writable.add((options.extraWritePaths ?? []).map(directoryOf));
    this.tools = options.hostTools ?? new HostTools({ ...(options.appPath === undefined ? {} : { appPath: options.appPath }), excluded: () => this.writable.directories(), recorded: (paths) => this.writable.recordedHolding(paths), complete: () => this.writable.complete(), reset: () => this.writable.resetCommand() });
  }

  check(): Promise<ProviderCheck> {
    const [invalid] = this.options.invalidOptions ?? [];
    if (invalid !== undefined) return Promise.resolve({ ok: false, reason: sentence(INVALID_OPTIONS), fix: invalidOptionsFix(invalid) });
    const refused = this.refusedExtraWritePath();
    if (refused !== undefined) return Promise.resolve(refused);
    const file = this.tools.find(this.options.srtBinary);
    if (file === undefined) {
      const named = this.options.srtBinary.includes('/') ? 'The sandbox runtime (srt) is not executable at the configured path' : 'The sandbox runtime (srt) is not installed';
      const hidden = this.tools.shadowed(this.options.srtBinary);
      const recorded = hidden === undefined ? undefined : this.tools.recordedFor(hidden);
      if (recorded !== undefined) return Promise.resolve({ ok: false, reason: `The sandbox runtime (srt) ${RECORDED_CAUSE}`, fix: recorded });
      if (hidden === undefined && this.tools.incomplete()) return Promise.resolve({ ok: false, reason: `The sandbox runtime (srt) was not found: ${INCOMPLETE_CAUSE}`, fix: this.tools.incompleteFix() });
      return Promise.resolve({ ok: false, reason: hidden === undefined ? named : 'The sandbox runtime (srt), or the code it runs, lies in a directory that an agent may write', fix: SRT_INSTALL_FIX });
    }
    try {
      refuseNode(this.tools, file, []);
    } catch (error) {
      if (!(error instanceof IsolationError)) throw error;
      return Promise.resolve({ ok: false, reason: sentence(error.message), fix: error.message.includes(RECORDED_CAUSE) && error.detail !== undefined ? error.detail : NODE_INSTALL_FIX });
    }
    if (findExecutable(this.claudeBinary) === undefined) {
      return Promise.resolve({ ok: false, reason: 'The Claude CLI is not executable at the configured path', fix: 'Install Claude Code or set AGIDE_CLAUDE_BIN.' });
    }
    return Promise.resolve({ ok: true });
  }

  /** What the status says about an entry of `extraWritePaths` for which every launch is refused; undefined when there is none. */
  private refusedExtraWritePath(): ProviderCheck | undefined {
    const { extraWritePaths = [], appState } = this.options;
    const pattern = patternEntry(extraWritePaths);
    if (pattern !== undefined) return { ok: false, reason: sentence(PATTERN_ENTRY), fix: `Name the directory itself instead of ${pattern} in ${EXTRA_WRITE_SETTING}.` };
    const own = appState.claudeDirectory === undefined ? [] : [appState.claudeDirectory];
    for (const path of extraWritePaths.map(directoryOf)) {
      const resolved = followPath(path);
      if (resolved === undefined) return { ok: false, reason: sentence(`${GUARDED.extra} ${UNFOLLOWED}`), fix: `${sentence(UNFOLLOWED_FIX)}. The entry is ${path} in ${EXTRA_WRITE_SETTING}.` };
      const directory = { ...resolved, what: GUARDED.extra };
      const leading = appStateRefusal({ appRoot: appState.root, directories: [directory], own, suspectLink: (entry) => this.writable.suspectLink(entry) });
      if (leading !== undefined) return { ok: false, reason: sentence(`${GUARDED.extra} ${leading.cause}`), fix: leading.cause === LEADS_TO_APP_STATE ? `Remove ${path} from ${EXTRA_WRITE_SETTING}.` : `In ${EXTRA_WRITE_SETTING}, ${leading.detail}: ${leading.wayOut}` };
      const moved = this.writable.moved(directory);
      if (moved !== undefined) return { ok: false, reason: sentence(`${GUARDED.extra} ${MOVED}`), fix: `In ${EXTRA_WRITE_SETTING}, ${moved.detail}: ${moved.wayOut}` };
    }
    return undefined;
  }

  prepare(spec: EnvironmentSpec): Promise<AgentEnvironment> {
    if (!cleanedSettings.has(this.options.settingsDir)) {
      new SessionFiles(this.options.settingsDir).removeAll();
      cleanedSettings.add(this.options.settingsDir);
    }
    cleanSessionDirectory(this.options.sessionFilesDir);
    const id = ['srt', spec.key.profileId, spec.key.sessionId].filter(Boolean).join(':');
    // The Claude directory of the profile is writable for every session; the directories of a launch are recorded when it goes ahead (`processCommand`).
    this.writable.add([spec.profile.claudeConfigDir]);
    let state = this.environments.get(id);
    if (state === undefined) {
      state = new HostEnvironmentState();
      this.environments.set(id, state);
    }
    return Promise.resolve(new SrtEnvironment(id, spec, new SessionFiles(this.options.sessionFilesDir), this.options, this.claudeBinary, this.tools, this.writable, state));
  }
}

/**
 * Throws when the `node` that the shim `file` of `srt` would start runs code where an agent may write: the first `node`
 * of the host-side PATH, and a `node` beside the shim in the directory of `file` as it is spelled or in its real
 * directory (`HostTools.refuseBeside`).
 */
function refuseNode(tools: HostTools, file: string, directories: readonly string[]): void {
  tools.refuseHidden('node', directories, 'the program that runs the sandbox runtime');
  tools.refuseBeside(file, 'node', directories, 'the program that runs the sandbox runtime');
}

/**
 * The host-side start of `srt`: the absolute file that `tools` found outside every directory an agent may write, the
 * trusted PATH, and an environment that holds the allowed variables (`splitHostVariables`) and the carriers of every
 * other variable of the profile, its PATH included (`insideRoute`). No value of the profile is an argument: the launcher
 * inside the sandbox gets the names only.
 */
function hostStart(tools: HostTools, srtBinary: string, directories: readonly string[], env: Readonly<Record<string, string>>): { readonly file: string; readonly env: Record<string, string>; readonly names: readonly string[]; readonly dropped: readonly string[] } {
  const { file, path } = tools.launch(srtBinary, directories, 'the sandbox runtime');
  refuseNode(tools, file, directories);
  const { host, inside } = splitHostVariables(env);
  const route = insideRoute(inside);
  return { file, env: { ...host, ...route.carriers, PATH: path }, names: route.names, dropped: route.dropped };
}

/**
 * `srt -s <settings> -- <argv>` for a program that is not the CLI, with writes limited to its directory and `writeDirs`.
 * The runtime and its helpers run outside the sandbox: they are an absolute file, they get the trusted PATH of the app
 * and they start in a directory that no checkout holds (`hostDirectory` in `hostTools.ts`). The launcher inside the sandbox changes into
 * the checkout and the program there finds its own programs on the PATH of the profile. `writable` records the directories
 * of the launch once nothing else can refuse it, before its settings file is written.
 */
function srtToolCommand(options: Pick<SrtProviderOptions, 'srtBinary' | 'extraDenyRead' | 'appState'>, tools: HostTools, settings: SessionFiles, launch: ToolLaunch, writable?: AgentWritableRegistry): PtyCommand {
  if (launch.argv.length === 0) throw new IsolationError('invalid', 'a tool launch needs a command');
  const directories = checkDirectories([launch.cwd, ...launch.writeDirs]);
  const content = buildToolSrtSettings({ appState: options.appState, directories, suspectLink: (directory) => writable?.suspectLink(directory), network: launch.network, loopback: launch.loopback === true, ...(options.extraDenyRead === undefined ? {} : { extraDenyRead: options.extraDenyRead }) });
  const host = hostStart(tools, options.srtBinary, directories.flatMap(formsOf), launch.env);
  writable?.addForLaunch(directories);
  const settingsPath = settings.writePrivate(launch.key, SETTINGS_FILE, JSON.stringify(content));
  const inside = launcherArgv(launch.argv, { directory: launch.cwd, inside: host.names });
  return { file: host.file, args: ['-s', settingsPath, '--', ...inside], cwd: hostDirectory(), env: host.env, dropped: host.dropped };
}

/**
 * Runs programs under srt without a provider or a session, for the project check of a review. The settings files go
 * to `settingsDir`, which only this caller writes; `release` removes the files of one key. `hostTools` excludes the
 * directories the profile's agents may write; without it the shared instance of the app is used.
 */
export function srtToolEnvironment(options: Pick<SrtProviderOptions, 'srtBinary' | 'extraDenyRead' | 'settingsDir' | 'hostTools' | 'appState'>): Pick<AgentEnvironment, 'toolCommand'> & { release(key: string): void } {
  const settings = new SessionFiles(options.settingsDir);
  const tools = options.hostTools ?? hostTools();
  return { toolCommand: async (launch) => srtToolCommand(options, tools, settings, launch), release: (key) => settings.remove(key) };
}

class SrtEnvironment extends HostEnvironment {
  readonly provider = 'srt';
  private readonly settings: SessionFiles;

  constructor(
    id: string,
    spec: EnvironmentSpec,
    files: SessionFiles,
    private readonly options: SrtProviderOptions,
    private readonly claudeBinary: string,
    private readonly tools: HostTools,
    private readonly writable: AgentWritableRegistry,
    state: HostEnvironmentState,
  ) {
    super(id, spec, files, state);
    this.settings = new SessionFiles(options.settingsDir);
  }

  ptyCommand(launch: ClaudeLaunch): Promise<PtyCommand> {
    return this.processCommand(launch);
  }

  private refuseInvalidOptions(): void {
    const invalid = this.options.invalidOptions?.[0];
    if (invalid !== undefined) throw new IsolationError('failed', `${sentence(INVALID_OPTIONS)}. ${invalidOptionsFix(invalid)}`, invalid);
  }

  async processCommand(launch: ProcessLaunch): Promise<PtyCommand> {
    const { workspace, profile } = this.spec;
    if (workspace.mode !== 'bind') throw new IsolationError('unsupported', 'srt runs in a host directory only');
    this.refuseInvalidOptions();
    const { home, uid, platform, extraWritePaths } = this.options;
    const directories = sessionDirectories({ writeDirs: [workspace.hostPath, launch.cwd], inbox: this.inboxes.get(launch.sessionId), claudeConfigDir: profile.claudeConfigDir, extraWritePaths, home, uid, platform });
    // Built first, so a launch that could write the state of the app is refused for that before anything else.
    const settings = buildSrtSettings({
      appState: this.options.appState,
      directories,
      cwd: launch.cwd,
      suspectLink: (directory) => this.writable.suspectLink(directory),
      claudeConfigDir: profile.claudeConfigDir,
      network: this.spec.network,
      sessionDirectory: this.files.dirOf(launch.sessionId),
      ...(home === undefined ? {} : { home }),
      ...(this.options.extraDenyRead === undefined ? {} : { extraDenyRead: this.options.extraDenyRead }),
      ...(this.options.profileDatabase === undefined ? {} : { profileDatabase: this.options.profileDatabase }),
      ...(this.options.profilesDirectory === undefined ? {} : { profilesDirectory: this.options.profilesDirectory }),
      ...(this.options.profileDirectory === undefined ? {} : { profileDirectory: this.options.profileDirectory }),
      ...(this.options.machineLockDirectory === undefined ? {} : { machineLockDirectory: this.options.machineLockDirectory }),
    });
    const writeDirs = directories.flatMap(formsOf);
    // The programs are looked up as if the launch were recorded, and the launch is recorded only when it goes ahead: a session in a directory that holds srt, node or the CLI is refused and leaves no row, and so is a launch whose row cannot be written.
    this.tools.refuseHolding(writeDirs, [this.options.srtBinary, this.claudeBinary, ...HOST_PROGRAMS, ...(this.options.hostPrograms?.() ?? [])]);
    const env = launchEnv(profile, this.paths.toEnv, launch.env);
    const host = hostStart(this.tools, this.options.srtBinary, writeDirs, env);
    this.writable.addForLaunch(directories, launch.sessionId);
    const settingsPath = this.settings.writePrivate(launch.sessionId, SETTINGS_FILE, JSON.stringify(settings));
    // Linux read-deny patterns need the shared parent to exist when the runtime expands them.
    mkdirSync(this.files.dirOf(launch.sessionId), { recursive: true, mode: 0o700 });
    this.sessions.add(launch.sessionId);
    return {
      file: host.file,
      args: ['-s', settingsPath, '--', ...insideArgv(host.names, [this.claudeBinary, ...launch.args])],
      cwd: launch.cwd,
      env: host.env,
      dropped: host.dropped,
    };
  }

  override async toolCommand(launch: ToolLaunch): Promise<PtyCommand> {
    this.refuseInvalidOptions();
    const command = srtToolCommand(this.options, this.tools, this.settings, launch, this.writable);
    this.sessions.add(launch.key);
    return command;
  }

  /**
   * SIGTERM to srt reaches `claude` (probed). SIGKILL of srt alone leaves `claude` running, so it goes to the
   * process group the PTY child leads, then to the process itself, also when the system refuses the group.
   */
  override async terminate(sessionId: SessionId, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    const pid = this.pids.get(sessionId);
    if (pid === undefined) return;
    try {
      if (signal === 'SIGKILL') signalProcessGroup(pid, signal);
    } finally {
      signalProcess(pid, signal);
    }
  }

  override async releaseSession(sessionId: SessionId): Promise<void> {
    try {
      this.settings.remove(sessionId);
    } catch (error) {
      // The session files hold the tokens of the session, so they go all the same. The session stays known, so `dispose` tries the settings again.
      await super.releaseSession(sessionId);
      this.sessions.add(sessionId);
      throw error;
    }
    await super.releaseSession(sessionId);
  }
}
