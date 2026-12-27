import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { resolveAgentSettings } from '../../core/agents/index';
import type { BrowserService } from '../../core/browser/index';
import { CommandError } from '../../core/commands/index';
import type { InboxService } from '../../core/inbox/index';
import type { PermissionService } from '../../core/permissions/index';
import { profilePaths, type ProfileService } from '../../core/profile/index';
import { profileLaunchSpec, type LaunchContributors, type SessionEvent, type SessionService } from '../../core/session/index';
import {
  claudeJsonPath,
  GhPullRequestReader,
  GitWorkingDirectoryManager,
  isFolderTrusted,
  parseTaskSource,
  taskBaseDir,
  TaskStartError,
  TaskStartService,
  TaskStartStore,
  taskStartInputSchema,
  TrustAutomation,
  type TaskStartDeps,
  type TasksService,
  type TrustState,
} from '../../core/tasks/index';
import { previewTaskStart } from '../../core/tasks/preview';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import type { AgentsRuntime } from './agents';

const TRUST_ITEM_MESSAGE = 'Claude asks whether to trust this folder; answer in the terminal';

/** What the swarm module needs beyond `TasksService`: both share one cap (0037 section 3.2). */
export interface TasksModuleService extends TasksService {
  /** The calls of `task_start` that hold a slot and have no task row yet. */
  reservedStarts(): number;
  /** Replaces the count of the app-started processes that `task_start` did not start. */
  setOtherLive(count: () => number): void;
  /** Whether the folder belongs to a task start that has not answered. */
  isStartingFolder(folderId: string): boolean;
}

/**
 * Task start module (0028 Part 2). Owner: w-tasks.
 * The `task_starts` table, `task_start` and the commands the new-task dialog uses, the working directory
 * manager, the pull request reader over `gh`, the source directory as a launch contribution (`--add-dir`), the
 * folder-trust handling on session output, and the 0021 task link.
 */
export function init(
  ctx: ModuleContext,
  deps: {
    tree: TreeService;
    sessions: SessionService;
    folderOf: (sessionId: string) => string | undefined;
    profile: ProfileService;
    permissions: PermissionService;
    inbox: InboxService;
    browser: BrowserService;
    launch: LaunchContributors;
    agents: AgentsRuntime;
    labels?: NonNullable<TaskStartDeps['labels']>;
  },
): ModuleHandle<TasksModuleService> {
  const { tree, sessions, profile, permissions, inbox } = deps;
  const appRoot = ctx.profile?.root ?? ctx.dataDir;
  const paths = profilePaths(appRoot, profile.id);
  const launchEnv = (): NodeJS.ProcessEnv => profileLaunchSpec(profile.settings(), paths, process.env).env;
  const store = new TaskStartStore(ctx.db);
  const baseDir = taskBaseDir();
  const directories = new GitWorkingDirectoryManager({ baseDir, appRoot, env: launchEnv, knownRepositories: () => store.repositories() });
  const sourceDir = (folderId: string): string => join(baseDir, 'sources', folderId);
  let otherLive = (): number => deps.agents.controller.appStartedRunning();
  const reader = new GhPullRequestReader({ env: launchEnv });
  const starter = new TaskStartService({
    tree,
    sessions,
    folderOf: deps.folderOf,
    commands: ctx.commands,
    inbox,
    browser: deps.browser,
    ...(deps.labels && { labels: deps.labels }),
    reader,
    directories,
    store,
    sourceDir,
    emit: (event) => ctx.events.emit(event),
    // One cap for every app-started agent: swarm agents count against the sessions agents start here.
    appStarted: {
      cap: () => resolveAgentSettings(profile.settings().agents).maxConcurrentAppStarted,
      otherLive: () => otherLive(),
    },
  });

  const trustStates = new Map<string, TrustState>();
  const setTrustState = (sessionId: string, state: TrustState): void => {
    if (state === 'none') trustStates.delete(sessionId);
    else trustStates.set(sessionId, state);
    ctx.events.emit({ type: 'tasks.trust_changed', sessionId, state });
    const session = sessions.get(sessionId);
    if (state === 'user_input' || state === 'needs_user') {
      if (session !== undefined) {
        inbox.post({
          folderId: deps.folderOf(sessionId) ?? null,
          kind: 'input',
          urgency: 'high',
          source: 'app',
          origin: 'tasks:trust',
          sessionId,
          message: TRUST_ITEM_MESSAGE,
          textAuthor: 'app',
          dedupeKey: `tasks:trust:${sessionId}`,
        });
      }
    } else {
      inbox.resolveByDedupeKey(`tasks:trust:${sessionId}`, 'answered');
    }
  };
  const trust = new TrustAutomation({
    write: (sessionId, data) => sessions.write(sessionId, data),
    setTimer: (work, ms) => setTimeout(work, ms),
    clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    onState: setTrustState,
  });

  const onSessionEvent = (event: SessionEvent): void => {
    switch (event.type) {
      case 'session.created':
        if (event.session.status !== 'exited') watch(event.session.id, event.session.cwd, event.session.launchPath);
        break;
      case 'session.status_changed':
        if (event.session.status === 'starting') watch(event.session.id, event.session.cwd, event.session.launchPath);
        break;
      case 'session.output':
        trust.output(event.sessionId, event.data);
        break;
      case 'session.hook':
        if (event.hookEvent === 'SessionStart') trust.started(event.sessionId);
        break;
      case 'session.exited':
        trust.ended(event.session.id);
        break;
      case 'session.closed':
        trust.ended(event.sessionId);
        break;
    }
  };
  const watch = (sessionId: string, cwd: string, launchPath: string): void => {
    if (launchPath !== 'pty') return;
    if (isFolderTrusted(cwd, claudeJsonPath(launchEnv()))) return;
    trust.watch(sessionId, { answer: permissions.settings().trustAppCreatedFolders && directories.createdByApp(cwd) });
  };
  const unsubscribe = sessions.subscribe(onSessionEvent);

  const unregisterLaunch = deps.launch.register({
    id: 'tasks',
    contribute: ({ session, toEnv }) => {
      const dir = sourceDir(session.folderId);
      return existsSync(join(dir, 'task-source.md')) ? { args: ['--add-dir', toEnv(dir)] } : {};
    },
  });

  const fail = (error: unknown): never => {
    if (error instanceof TaskStartError) throw new CommandError(error.code === 'not_allowed' || error.code === 'at_cap' ? 'invalid_input' : 'failed', error.message, { code: error.code });
    throw error;
  };

  const unregister = [
    ctx.commands.register({
      id: 'task_start',
      title: 'Start a task',
      description:
        'Starts a Claude session for a task in a new folder. The source is a prompt, a GitHub pull request (a github.com URL or owner/repo#n) or a Jira key or URL. With repoPath the session runs in a new git worktree of that repository, which must be one the user already used in a task start. An agent starts the session in a mode no looser than its own; the user approves the call. Returns the folder, session and leaf ids, and the worktree path and branch when there is one.',
      input: taskStartInputSchema,
      ui: { menu: 'tree-node', accelerator: 'CmdOrCtrl+Shift+N' },
      mcp: true,
      run: async (input, { caller, signal }) => {
        try {
          return await starter.start(input, caller, signal);
        } catch (error) {
          return fail(error);
        }
      },
    }),
    ctx.commands.register({
      id: 'task_repositories',
      title: 'Repositories of earlier task starts',
      description: 'Lists the repositories earlier task starts used, newest first.',
      input: z.object({}).strict(),
      ui: false,
      mcp: false,
      run: () => ({ repositories: store.repositories() }),
    }),
    ctx.commands.register({
      id: 'task_preview',
      title: 'Preview a task start',
      description: 'Reads pull request metadata and shows the commands and first prompt of a task start.',
      input: z.object({ source: z.string().trim().min(1).max(20_000), instruction: z.string().max(4_000).optional(), repoPath: z.string().min(1).optional(), base: z.string().min(1).max(200).optional() }).strict(),
      ui: false,
      mcp: false,
      run: async (input) => {
        try {
          const source = parseTaskSource(input.source);
          let repoPath = input.repoPath;
          let remote: string | undefined;
          if (repoPath === undefined && source.kind === 'pull-request') {
            const found = await directories.findRepository(source.owner, source.repo);
            repoPath = found?.repoPath;
            remote = found?.remote;
          }
          const pullRequest = source.kind === 'pull-request' ? await reader.read(source) : undefined;
          const previewInput = {
            ...(pullRequest === undefined ? {} : { pullRequest, isCrossRepository: pullRequest.isCrossRepository, baseRefName: pullRequest.baseRefName }),
            source: input.source,
            ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
            ...(repoPath === undefined ? {} : { repoPath }),
            ...(input.base === undefined ? {} : { base: input.base }),
            ...(remote === undefined ? {} : { remote }),
            worktreeDir: join(baseDir, 'worktrees', '<repository>-<folder id>'),
          };
          const { pullRequest: _pullRequest, ...localInput } = previewInput;
          return { ...previewTaskStart(previewInput), previewInput: localInput };
        } catch (error) { return fail(error); }
      },
    }),
    ctx.commands.register({
      id: 'task_trust_state',
      title: 'Folder-trust state of sessions',
      description: 'Lists the sessions that wait for the folder-trust question to be answered.',
      input: z.object({}).strict(),
      ui: false,
      mcp: false,
      run: () => ({ states: Object.fromEntries(trustStates) }),
    }),
  ];

  return {
    service: {
      starter,
      isStartingFolder: id => starter.isStartingFolder(id),
      directories,
      setSpawnContext: (context) => starter.setSpawnContext(context),
      reservedStarts: () => starter.reservedStarts(),
      setOtherLive: (count) => {
        otherLive = count;
      },
      startedBy: (sessionId) => store.startedBy(sessionId),
      startOf: (folderId) => store.startOf(folderId),
      userReferences: () => store.userReferences(),
    },
    dispose: () => {
      for (const off of [...unregister, unsubscribe, unregisterLaunch]) off();
      trust.dispose();
    },
  };
}
