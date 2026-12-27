import type { TitleSource } from '../../core/tree/types';
import { checkPlacement } from '../../core/tree/limits';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { refuseAssistantSession, type AssistantRegistry } from '../../core/assistant/index';
import { CommandError, requireInScope, type Caller } from '../../core/commands/index';
import { folderOf as sessionFolderOf, presentCaller, trackSessionLeaves } from '../../core/commands/presentCaller';
import { machineLockDirectory } from '../../core/coord/lockdir/createMachineLocks';
import { resolveCoordSettings } from '../../core/coord/settings';
import { withCloseSignals } from '../../core/hooks/approvals/closeSignal';
import { withLaunchWaits } from '../../core/hooks/approvals/launchWait';
import type { HeldApprovalBroker } from '../../core/hooks/approvals/HeldApprovalBroker';
import { createHookCommandHandlers } from '../../core/hooks/approvals/hookCommandHandlers';
import { readUserSandbox } from '../../core/hooks/httpHookSettings';
import { registerHookCommands, resolveHookSettings, type HookEndpoint } from '../../core/hooks/index';
import { SessionModeSource } from '../../core/hooks/mode/SessionModeSource';
import { AgentWritableStore, createIsolationProviders, createProfileHostTools, registerIsolationCommands, setHostTools, type McpEndpoint, type ProviderCapabilities } from '../../core/isolation/index';
import { readIsolationOptions } from '../../core/isolation/providerOptions';
import type { AppMcpServer } from '../../core/mcp/index';
import { PermissionError, type PermissionService } from '../../core/permissions/index';
import { isBashSandboxed } from '../../core/permissions/policyBuilder';
import { claudeConfigDirOf, profilePaths, type ProfileService } from '../../core/profile/index';
import { databaseFile } from '../../core/store/index';
import { taskBaseDir } from '../../core/tasks/index';
import {
  AGENT_TEXT_MAX,
  AGENT_TEXT_PREFIX,
  agentLine,
  agentTargetRefusal,
  agentTextRefusal,
  claudeArgsFromEnv,
  defaultSessionCwd,
  profileLaunchSpec,
  projectFolderOf,
  PtySessionService,
  SessionError,
  SqliteSessionStore,
  type AgentTargetState,
  type LaunchContributors,
  type PermissionMode,
  typingRefusal as refusalOfTarget,
  type StreamSpawner,
  type SessionAdoptInput,
  type SessionCreateInput,
  type SessionService,
} from '../../core/session/index';
import { publicSession } from '../../core/session/adoption';
import { SessionDirectoryError, sessionDirectoryRefusal } from '../../core/session/sessionDirectoryRule';
import type { SessionId, SessionInfo, SessionStatus } from '../../core/session/index';
import { sealedFolderOf, TreeSealedError, type NodeId, type TreeNode, type TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import { gateRecorderOf, provideHookLaunchFacts } from './hooks';

export type SessionWithLeafInput =
  | ({ kind: 'create'; cwd?: string; titleSource: TitleSource } & Omit<SessionCreateInput, 'cwd'>)
  | ({ kind: 'adopt'; titleSource: TitleSource } & SessionAdoptInput);

/** Starts the assistant fresh in place of a resume of one of its sessions and answers the new session; throws `refused` while it is off. */
export type AssistantResume = (sessionId: SessionId) => Promise<{ sessionId: SessionId; leafId: NodeId; status: SessionStatus }>;

export interface SessionModuleHandle extends ModuleHandle<SessionService> {
  readonly writable: Pick<ReturnType<typeof createProfileHostTools>['writable'], 'directories' | 'complete'>;
  writableByOthers(path: string): import('../../core/isolation/index').WritableByOthers;
  insideAppData(path: string): boolean;
  /** Why no text but the user's own may be typed into the session now, or `undefined` when it may (`typingRefusal` of `core/session/agentText.ts`). */
  typingRefusal(sessionId: string): string | undefined;
  /** Whether the prompt of the session can hold input that the user has not submitted (`PtySessionService.inputSincePrompt`). */
  inputSincePrompt(sessionId: string): boolean;
  /** The folder whose agents reach the session: the folder of its leaf, and none while the leaf lies at the top level or is missing (0054 section 1). */
  folderOf(sessionId: string): NodeId | undefined;
  createSessionWithLeaf(input: SessionWithLeafInput): Promise<{ sessionId: string; leafId: NodeId; status: SessionInfo['status'] }>;
  /** What `session_resume` calls for every session of the assistant. Without it such a resume is refused. */
  setAssistantResume(resume: AssistantResume): void;
}

const SURFACE_TYPE = 'claude-session';

const sessionRef = z.object({ sessionId: z.string().min(1) });
const permissionMode = z.enum(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);

/**
 * Claude session module. Owner: session builder.
 * Runs the interactive CLI in a PTY per `claude-session` leaf (0004), registers the `session_*` commands and keeps
 * leaves, sessions and MCP grants in step.
 */
export async function init(
  ctx: ModuleContext,
  deps: {
    tree: TreeService;
    mcp: AppMcpServer;
    hooks: HookEndpoint;
    approvals: HeldApprovalBroker;
    profile: ProfileService;
    permissions: PermissionService;
    launch: LaunchContributors;
    streams?: StreamSpawner;
    currentUid?: () => number;
    /** Tells the sessions of the assistant apart. */
    registry: AssistantRegistry;
  },
): Promise<SessionModuleHandle> {
  const { tree, mcp, permissions } = deps;
  const launchArgs = claudeArgsFromEnv();
  const { port } = await mcp.start();
  const appRoot = ctx.profile?.root ?? ctx.dataDir;
  const paths = profilePaths(appRoot, deps.profile.id);
  // Every host-side program of this process (git, docker, srt, node, the system tools) is found through these tools, outside the directories the profile's agents may write: those of `writable`, which the providers extend with every launch that goes ahead. The registry keeps every directory it learns in the profile database, so a closed session, a removed option, a moved task base and a restart forget none.
  const memory = new AgentWritableStore(ctx.db);
  const host = createProfileHostTools({
    options: () => readIsolationOptions(deps.profile.settings().isolation.options),
    claudeConfigDir: () => profileLaunchSpec(deps.profile.settings(), paths, process.env).claudeConfigDir,
    agentRoots: [taskBaseDir()],
    memory,
    isAssistantSession: (id) => deps.registry.isAssistantSession(id),
  });
  const { writable } = host;
  const restoreTools = setHostTools(host.tools);
  const eventsDir = join(ctx.dataDir, 'session-events');
  const database = databaseFile(ctx.db);
  const providerSetup = {
    sessionFilesDir: join(ctx.dataDir, 'sessions'),
    dataDir: ctx.dataDir,
    options: () => deps.profile.settings().isolation.options,
    appState: { root: appRoot, claudeDirectory: paths.claude },
    ...(database === undefined ? {} : { profileDatabase: database }),
    profilesDirectory: join(appRoot, 'profiles'),
    profileDirectory: paths.dir,
    machineLockDirectory: machineLockDirectory(appRoot),
    bashSandbox: () => permissions.settings().network.bashSandbox,
    host,
  };
  const providers = createIsolationProviders(providerSetup);
  const providerOf = () => providers.get(deps.profile.settings().isolation.provider);
  const gates = gateRecorderOf(deps.hooks);
  const sessions: PtySessionService = new PtySessionService({
    eventsDir,
    provider: providers.get('local'),
    store: new SqliteSessionStore(ctx.db),
    transcriptLookup: ({ cwd }, config) => {
      // OpenShell and SSH profiles cannot receive an import in the first version.
      if (config === undefined) return undefined;
      const projects = join(config, 'projects');
      let project: string;
      try {
        project = join(projects, projectFolderOf(fs.realpathSync(cwd)));
      } catch {
        return undefined;
      }
      return (id, onError) => {
        try {
          if (!fs.lstatSync(projects).isDirectory() || !fs.lstatSync(project).isDirectory()) return false;
          const file = fs.lstatSync(join(project, id + '.jsonl'));
          return file.isFile() && file.uid === (deps.currentUid ?? process.getuid)?.();
        } catch (error) {
          if (onError === 'throw' && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return false;
        }
      };
    },
    profileId: deps.profile.id,
    profileLaunch: () => {
      const settings = deps.profile.settings();
      const { claudeConfig, isolation } = settings;
      const location = { ok: true as const, claudeConfig, provider: isolation.provider };
      return {
        ...profileLaunchSpec(settings, paths, process.env),
        provider: providers.get(isolation.provider),
        // The home folder that the CLI gets from its environment.
        transcriptConfigDir: claudeConfigDirOf(location, { home: process.env['HOME'] || homedir(), profileData: providerSetup.dataDir }),
        hookSettings: resolveHookSettings(settings.hooks),
        cliCrossSession: resolveCoordSettings(settings.coord).cliCrossSession,
      };
    },
    appPort: () => port,
    denyPaths: [appRoot],
    appRoot,
    onLaunchFailed: (session) => mcp.revoke(session.id),
    checkMode: (mode, capabilities) => checkLaunchMode(permissions, mode, capabilities),
    networkPolicy: (session) => permissions.networkPolicy(session.id),
    contributors: () => deps.launch.list(),
    ...(deps.streams === undefined ? {} : { streamSpawner: deps.streams }),
    extraArgs: () => launchArgs,
    mcpConfig: (session, endpoint) => mcpConfig(mcp, session, leafOf(session.id), endpoint),
    // Hooks post to the app's endpoint under the profile's transport (0043 section 4.1); the Bash sandbox of the profile
    // or of the user's own settings decides the loopback entry, and the gate of each launch feeds the `GateRecorder`.
    // The broker's close signal of a held request reaches the status machine and the mapper with the hooks, and the
    // broker holds each session's requests for the wait its launch wrote into the entry timeout (section 4.2).
    hookEndpoint: withLaunchWaits(withCloseSignals(deps.hooks, deps.approvals), deps.approvals),
    bashSandbox: (_session, capabilities) => isBashSandboxed(permissions.settings(), capabilities),
    userSandbox: (profile) => readUserSandbox(profile.claudeConfigDir),
    ...(gates === undefined ? {} : { gates }),
  });
  // The same facts the next launch decides on, for the loopback row of the settings screen.
  provideHookLaunchFacts(deps.hooks, () => ({
    userSandbox: readUserSandbox(profileLaunchSpec(deps.profile.settings(), paths, process.env).claudeConfigDir) !== undefined,
    providerNetwork: providerOf().capabilities.network,
  }));

  // The hook inbox of every session lies in this directory: one row for all of them.
  writable.add([eventsDir]);
  // Every launch that a provider records writes its row when it goes ahead. The sessions stored by a build without the table, or by a build whose table had no such add, were never recorded: their directories are added once, at the start that applies the second version of the table, when the profile then records its launches: with `srt` or `container`, and with `local` while the Bash sandbox is on. A write that fails leaves the add due for the next start; once it is done a later start adds none, so a row that the user forgets stays forgotten.
  if (memory.storedAddDue) {
    const recordsLaunches = deps.profile.settings().isolation.provider !== 'local' || permissions.settings().network.bashSandbox;
    writable.addStored(recordsLaunches ? sessions.list().map((session) => ({ path: session.cwd, adder: session.id })) : []);
    if (writable.written()) {
      try {
        memory.finishStoredAdd();
      } catch (error) {
        console.warn(`The add of the stored sessions to the directories that agents may write is tried again at the next start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // The leaf each session owns. Only that leaf drives the session: any other leaf with the same surface id is
  // ignored, so a copied or forged leaf cannot move, rescope or close a session.
  const leafIds = new Map<string, NodeId>();
  const leafOf = (sessionId: string): TreeNode | undefined => {
    const leafId = leafIds.get(sessionId);
    return leafId === undefined ? undefined : tree.get(leafId);
  };
  trackSessionLeaves(tree, leafOf);
  /** The folder whose agents reach the session: the folder of its leaf, and none while the leaf lies at the top level or is missing. The stored folder never decides. */
  const folderOf = (sessionId: string): NodeId | undefined => sessionFolderOf(tree, sessionId, leafOf(sessionId));
  const inReach = (caller: Caller, sessionId: string): boolean => {
    if (caller.kind === 'ui') return true;
    const folder = folderOf(sessionId);
    return folder !== undefined && tree.isWithin(folder, caller.folderId);
  };
  const isSessionLeaf = (node: TreeNode): node is TreeNode & { kind: 'leaf' } =>
    node.kind === 'leaf' && node.surfaceType === SURFACE_TYPE && leafIds.get(node.surfaceId) === node.id;

  // After a restart the first leaf of a session in tree order is its leaf.
  for (const node of tree.list()) {
    if (node.kind === 'leaf' && node.surfaceType === SURFACE_TYPE && sessions.get(node.surfaceId) && !leafIds.has(node.surfaceId)) {
      leafIds.set(node.surfaceId, node.id);
    }
  }

  const closeQuietly = async (sessionId: string): Promise<void> => {
    try {
      await sessions.close(sessionId);
    } catch (error) {
      if (!(error instanceof SessionError && error.code === 'not_found')) throw error;
    }
  };

  const unsubscribers = [
    sessions.subscribe((event) => {
      ctx.events.emit(event);
      if (event.type === 'session.closed') {
        mcp.revoke(event.sessionId);
        leafIds.delete(event.sessionId);
      } else if (event.type === 'session.exited') {
        mcp.revoke(event.session.id);
      }
    }),
    tree.subscribe((event) => {
      if (event.type === 'tree.node_created') {
        // A leaf that another module creates in the session's folder for a session without a leaf becomes its
        // leaf: swarm agents are created through the session service, then get their leaf (0038).
        const node = event.node;
        if (node.kind === 'leaf' && node.surfaceType === SURFACE_TYPE && !leafIds.has(node.surfaceId) && sessions.get(node.surfaceId)?.folderId === node.parentId) {
          leafIds.set(node.surfaceId, node.id);
        }
      } else if (event.type === 'tree.subtree_removed') {
        for (const node of event.removed) {
          if (isSessionLeaf(node)) void closeQuietly(node.surfaceId).catch(logError);
        }
      } else if (event.type === 'tree.node_moved') {
        const node = event.node;
        if (!isSessionLeaf(node) || !sessions.get(node.surfaceId)) return;
        if (node.parentId === null) {
          // A session is scoped to a folder; a leaf at the top level has none. Back in a folder it gets a grant at its next start.
          mcp.revoke(node.surfaceId);
        } else {
          try {
            sessions.setFolder(node.surfaceId, node.parentId);
            mcp.rescope(node.surfaceId, node.parentId);
          } catch (error) {
            // A session never keeps the grant of a folder that its leaf left.
            mcp.revoke(node.surfaceId);
            logError(error);
          }
        }
      }
    }),
  ];

  // A session whose leaf is gone cannot be opened again. One that cannot be closed stays for the next start.
  for (const session of sessions.list()) if (!leafOf(session.id)) await closeQuietly(session.id).catch(logError);

  const toCommandError = (error: unknown): never => {
    if (error instanceof SessionError) throw new CommandError(error.code === 'not_found' ? 'not_found' : 'failed', error.message);
    if (error instanceof TreeSealedError) throw new CommandError('refused', error.message);
    throw error;
  };
  const scoped = (caller: Caller, sessionId: string): SessionInfo => {
    const session = sessions.get(sessionId);
    if (!session) throw new CommandError('not_found', `no session ${sessionId}`);
    requireInScope(tree, caller, folderOf(sessionId) ?? null, `session ${sessionId}`);
    refuseAssistantSession(deps.registry, caller, sessionId);
    return session;
  };
  /** The rule for typed text on the state of the session at this moment. */
  const refusalNow = (sessionId: string, rule: (target: SessionInfo, state: AgentTargetState) => string | undefined): string | undefined => {
    const target = sessions.get(sessionId);
    if (target === undefined) return 'the session is gone';
    // A subagent counts for a terminal session only: the dialogs of a stream-json session go through the app, where no Enter reaches them.
    return rule(target, { dialogOpen: deps.approvals.holdsDialog(sessionId), subagentRunning: target.launchPath === 'pty' && sessions.subagentRunning(sessionId) });
  };
  const typingRefusal = (sessionId: string): string | undefined => refusalNow(sessionId, refusalOfTarget);
  const guarded = async <T>(work: () => Promise<T> | T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      return toCommandError(error);
    }
  };

  // The reported mode of each session (0043 section 4.3) from its authenticated hook requests; it goes on the bus for
  // the mode chip and the bypass alert, and `session_get` carries the latest one for a window that did not see it.
  const modes = new SessionModeSource({ endpoint: deps.hooks, sessions, emit: (event) => ctx.events.emit(event) });

  async function createSessionWithLeaf(input: SessionWithLeafInput) {
    if (sealedFolderOf(tree, input.folderId) !== undefined) throw new TreeSealedError();
    checkPlacement(id => tree.get(id), input.folderId);
    const cwd = input.cwd ?? defaultSessionCwd(input.folderId);
    // Every launch passes this rule again in the session service; here it comes before the default directory is made and before a row is adopted, which launches nothing.
    const refusal = sessionDirectoryRefusal(cwd, appRoot, () => providerOf().capabilities);
    if (refusal !== undefined) throw new SessionDirectoryError(refusal);
    if (input.kind === 'create' && input.cwd === undefined) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const session = input.kind === 'adopt' ? sessions.adopt({ ...input, cwd }) : await sessions.create({ ...input, cwd });
    try {
      const leaf = tree.createLeaf({ title: session.title, titleSource: input.titleSource, parentId: session.folderId, surfaceType: SURFACE_TYPE, surfaceId: session.id });
      leafIds.set(session.id, leaf.id);
      return { sessionId: session.id, leafId: leaf.id, status: session.status };
    } catch (error) {
      await closeQuietly(session.id);
      throw error;
    }
  }

  let assistantResume: AssistantResume | undefined;

  const unregister = [
    ctx.commands.register({
      id: 'session_create',
      title: 'New Claude session',
      description:
        'Starts a Claude session in a folder of the task tree and adds its leaf. Without cwd the session runs in the default directory. Returns the session and leaf ids.',
      input: z.object({
        folderId: z.string().min(1),
        cwd: z.string().min(1).optional(),
        title: z.string().trim().min(1).optional(),
        titleSource: z.enum(['user', 'app', 'assistant', 'agent', 'external', 'unknown']).optional().describe("Who wrote the title; without a title it counts for nothing"),
        prompt: z.string().min(1).optional(),
        permissionMode: permissionMode.optional(),
        confirmBypassPermissions: z.boolean().optional(),
      }),
      ui: { menu: 'tree-node' },
      mcp: false,
      mcpExempt: 'Agents do not start Claude sessions; the user does.',
      run: (input, { caller }) =>
        guarded(async () => {
          const folder = tree.get(input.folderId);
          if (folder?.kind !== 'folder') throw new CommandError('invalid_input', `${input.folderId} is not a folder`);
          requireInScope(tree, caller, folder.id);
          const permissionMode = resolveMode(permissions, {
            ...(input.permissionMode === undefined ? {} : { requested: input.permissionMode }),
            ...(input.confirmBypassPermissions === undefined ? {} : { confirmBypassPermissions: input.confirmBypassPermissions }),
            capabilities: providerOf().capabilities,
          });
          return createSessionWithLeaf({
            kind: 'create',
            titleSource: input.title === undefined ? 'app' : (input.titleSource ?? 'user'),
            folderId: folder.id,
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            permissionMode,
          });
        }),
    }),
    ctx.commands.register({
      id: 'session_resume',
      title: 'Resume Claude session',
      description:
        'Starts a new process with --resume for a session whose process has exited. For a session of the personal assistant the assistant starts fresh, and the answer names the new session and its leaf.',
      input: sessionRef,
      ui: false,
      mcp: false,
      run: ({ sessionId }) =>
        guarded(async () => {
          if (deps.registry.isAssistantSession(sessionId)) {
            if (assistantResume === undefined) throw new CommandError('refused', 'This is a former assistant session; turn the assistant on to start it fresh');
            const fresh = await assistantResume(sessionId);
            return { status: fresh.status, sessionId: fresh.sessionId, leafId: fresh.leafId };
          }
          try {
            return { status: (await sessions.resume(sessionId)).status };
          } catch (error) {
            if (error instanceof SessionError && error.message.includes('Use a provider that qualifies')) throw new SessionError(error.code, `${error.message} Choose “Use profile default and resume” in the terminal pane.`);
            throw error;
          }
        }),
    }),
    ctx.commands.register({
      id: 'session_close',
      title: 'Close Claude session',
      description: 'Ends the session process and removes its leaf from the tree.',
      input: sessionRef,
      ui: false,
      mcp: false,
      run: ({ sessionId }) =>
        guarded(async () => {
          const leaf = leafOf(sessionId);
          if (!sessions.get(sessionId) && !leaf) throw new SessionError('not_found', `no session ${sessionId}`);
          if (leaf) tree.remove(leaf.id);
          await closeQuietly(sessionId);
          return { closed: true };
        }),
    }),
    ctx.commands.register({
      id: 'session_send_text',
      title: 'Send text to Claude session',
      description:
        `Types the text as a prompt into another running Claude session in the caller's folder and submits it. The text holds at most ${AGENT_TEXT_MAX} UTF-16 code units. For an agent the app types the line behind the prefix "${AGENT_TEXT_PREFIX.trim()}", so a slash command or a ! or # prefix is plain prompt text. The text holds no control, format or separator character other than the zero width joiner and non-joiner, and no lone surrogate (such as an escape, a tab, a newline, a bidirectional mark, a tag character or the line or paragraph separator); a stream-json session takes a newline. The target is another session that is idle, has no permission request open, has no subagent that runs (terminal sessions) and is not still taking an earlier text (terminal sessions). The reply says why a text was not sent.`,
      input: z.object({ sessionId: z.string().min(1), text: z.string().min(1).max(AGENT_TEXT_MAX, `the text holds at most ${AGENT_TEXT_MAX} UTF-16 code units`) }),
      ui: false,
      mcp: true,
      run: ({ sessionId, text }, { caller }) =>
        guarded(async () => {
          const session = scoped(caller, sessionId);
          if (caller.kind !== 'mcp') {
            void sessions.sendText(sessionId, text);
            return { sent: true };
          }
          // No agent answers a permission request or presses a key in a terminal (0043 sections 7 and 16); the user types freely.
          const targetRefusal = (): string | undefined => {
            if (!sessions.get(sessionId)) return 'the session is gone';
            let present: Caller;
            try { present = presentCaller(tree, caller); } catch { return 'the calling session is outside a folder'; }
            if (!inReach(present, sessionId)) return 'the session is not in your folder';
            return refusalNow(sessionId, (target, state) => agentTargetRefusal(caller.sessionId, target, state));
          };
          const refusal = agentTextRefusal(text, session.launchPath) ?? targetRefusal();
          if (refusal !== undefined) throw new CommandError('refused', refusal);
          const delivery = await sessions.sendText(sessionId, agentLine(text), targetRefusal);
          if (!delivery.sent) throw new CommandError('refused', `${delivery.typed ? 'the text was typed but not submitted' : 'the text was not sent'}: ${delivery.reason}`);
          return { sent: true };
        }),
    }),
    ctx.commands.register({
      id: 'session_write',
      title: 'Write terminal input',
      description: 'Passes raw terminal input to a running session.',
      input: z.object({ sessionId: z.string().min(1), data: z.string() }),
      ui: false,
      mcp: false,
      run: ({ sessionId, data }) =>
        guarded(() => {
          sessions.write(sessionId, data);
          return { written: true };
        }),
    }),
    ctx.commands.register({
      id: 'session_resize',
      title: 'Resize terminal',
      description: 'Sets the terminal size of a running session.',
      input: z.object({ sessionId: z.string().min(1), cols: z.number().int().min(1), rows: z.number().int().min(1) }),
      ui: false,
      mcp: false,
      run: ({ sessionId, cols, rows }) =>
        guarded(() => {
          sessions.resize(sessionId, cols, rows);
          return { resized: true };
        }),
    }),
    ctx.commands.register({
      id: 'session_read_output',
      title: 'Read terminal output',
      description: 'Returns the recent raw terminal output of a session, to redraw its terminal.',
      input: sessionRef,
      ui: false,
      mcp: false,
      run: ({ sessionId }, { caller }) => guarded(() => ({ session: publicSession(scoped(caller, sessionId)), data: sessions.readOutput(sessionId) })),
    }),
    ctx.commands.register({
      id: 'session_get',
      title: 'Get Claude session',
      description: 'Returns one Claude session: folder, title, working directory, status, and the permission mode it reported last.',
      input: sessionRef,
      ui: false,
      mcp: true,
      run: ({ sessionId }, { caller }) => guarded(() => publicSession(modes.withReport(scoped(caller, sessionId)))),
    }),
    ctx.commands.register({
      id: 'session_list',
      title: 'List Claude sessions',
      description: 'Lists the Claude sessions the caller can see (all for the user, those in its folder for an agent).',
      input: z.object({}),
      ui: false,
      mcp: true,
      run: (_input, { caller }) =>
        sessions
          .list()
          .filter((session) => inReach(caller, session.id))
          .map(publicSession),
    }),
  ];

  unregister.push(...registerIsolationCommands(ctx.commands, { providers, profile: deps.profile }));
  unregister.push(
    () => modes.dispose(),
    registerHookCommands(
      ctx.commands,
      createHookCommandHandlers({
        approvals: deps.approvals,
        sessions,
        resolveMode: (request) => resolveMode(permissions, { ...request, capabilities: providerOf().capabilities }),
        isAssistantSession: (id) => deps.registry.isAssistantSession(id),
      }),
    ),
  );

  return {
    service: sessions,
    writable,
    writableByOthers: (path) => writable.writableByOthers(path, (id) => deps.registry.isAssistantSession(id)),
    insideAppData: (path) => sessionDirectoryRefusal(path, appRoot, () => providerOf().capabilities) !== undefined,
    createSessionWithLeaf,
    folderOf,
    setAssistantResume: (resume) => {
      assistantResume = resume;
    },
    typingRefusal,
    inputSincePrompt: (sessionId) => sessions.inputSincePrompt(sessionId),
    dispose: async () => {
      for (const off of [...unregister, ...unsubscribers]) off();
      try { await sessions.shutdown(); }
      finally { restoreTools(); }
    },
  };
}

/** The mode of a new session from the permissions module; its refusals become invalid input. */
function resolveMode(permissions: PermissionService, request: Parameters<PermissionService['resolveMode']>[0]) {
  try {
    return permissions.resolveMode(request);
  } catch (error) {
    if (error instanceof PermissionError) throw new CommandError('invalid_input', error.message);
    throw error;
  }
}

/**
 * The rule of `session_create` for the mode of every launch, with the provider and the inspector of that launch. The mode was
 * confirmed when it was chosen, so only the provider and the inspector can refuse it.
 */
function checkLaunchMode(permissions: PermissionService, mode: PermissionMode, capabilities: ProviderCapabilities): void {
  try {
    permissions.resolveMode({ requested: mode, confirmBypassPermissions: true, capabilities });
  } catch (error) {
    if (!(error instanceof PermissionError)) throw error;
    throw new SessionError('launch_failed', `the session is set to the mode ${mode} and does not start: ${error.message}. Use a provider that qualifies for this mode.`);
  }
}

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost):[0-9]+$/;

/**
 * Grants the session access to the app MCP server and returns the config the CLI reads from a file. A session
 * whose leaf left its folder gets no grant, because its scope would name a folder it is no longer in. An
 * environment that reaches the host under another name (a container) gets that `Host` allowed for its grant.
 */
function mcpConfig(mcp: AppMcpServer, session: SessionInfo, leaf: TreeNode | undefined, endpoint: McpEndpoint): object | undefined {
  if (leaf && leaf.parentId !== session.folderId) return undefined;
  try {
    mcp.grant(session.id, session.folderId, LOOPBACK_HOST.test(endpoint.hostHeader) ? {} : { hostHeaders: [endpoint.hostHeader] });
    const { app } = mcp.configFor(session.id).mcpServers;
    return { mcpServers: { app: { ...app, url: endpoint.url } } };
  } catch (error) {
    console.warn(`session ${session.id} starts without the app MCP server:`, error);
    return undefined;
  }
}

function logError(error: unknown): void {
  console.error(error);
}
