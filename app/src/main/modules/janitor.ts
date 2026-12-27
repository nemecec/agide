import type { ModuleContext, ModuleHandle } from '../context';
import type { TreeService } from '../../core/tree/types';
import type { AssistantRegistry, AssistantHandle } from '../../core/assistant';
import type { InboxService } from '../../core/inbox/types';
import type { SessionService } from '../../core/session/types';
import type { ProfileService } from '../../core/profile/types';
import type { BrowserService } from '../../core/browser/types';
import type { ProposalService } from '../../core/proposals';
import type { LaunchContributors } from '../../core/session/index';
import type { SetupService } from '../../core/setup/SetupService';
import { profileLaunchSpec } from '../../core/session';
import { profilePaths } from '../../core/profile';
import { migrate } from '../../core/store';
import { TaskStartStore } from '../../core/tasks/TaskStartStore';
import { GhPullRequestReader } from '../../core/tasks/GhPullRequestReader';
import { SqliteTabStore } from '../../core/browser/SqliteBrowserStore';
import { SwarmStore } from '../../core/swarm/manager/SwarmStore';
import { JANITOR_MODULE, janitorMigrations } from '../../core/janitor/janitorMigrations';
import { JanitorStore } from '../../core/janitor/JanitorStore';
import { Worktrees } from '../../core/janitor/checks';
import { PullRequests } from '../../core/janitor/pullRequests';
import { Matches } from '../../core/janitor/matches';
import { Janitor } from '../../core/janitor/Janitor';
import { AutomaticRuns } from '../../core/janitor/AutomaticRuns';
import { Sweeper } from '../../core/janitor/Sweeper';
import { cleanupPreview, rulePreview } from '../../core/janitor/preview';
import { checkFolder, createJanitorHandlers, registerJanitorCommands } from '../../core/janitor/commands';
import type { JanitorRule } from '../../core/janitor/types';
export interface JanitorModuleDeps {
  readonly tree: TreeService;
  readonly registry: AssistantRegistry;
  readonly assistant: AssistantHandle;
  readonly inbox: InboxService;
  readonly sessions: SessionService;
  readonly profile: ProfileService;
  readonly browser: BrowserService;
  readonly proposals: ProposalService;
  readonly launch: LaunchContributors;
  readonly setup: Pick<SetupService, 'folder'>;
}
export interface JanitorModuleService {
  enabledRules(): readonly JanitorRule[];
}
export function init(ctx: ModuleContext, deps: JanitorModuleDeps): ModuleHandle<JanitorModuleService> {
  const {
    tree,
    sessions,
    registry,
    setup,
    profile,
    proposals,
    launch
  } = deps;
  migrate(ctx.db, JANITOR_MODULE, janitorMigrations);
  const now = (): Date => new Date();
  const log = (message: string, error: unknown): void => console.error(message, error);
  const timers = {
    setTimeout: (work: () => void, ms: number) => {
      const timer = setTimeout(work, ms);
      timer.unref();
      return timer;
    },
    clearTimeout: (timer: unknown) => clearTimeout(timer as NodeJS.Timeout)
  };
  let open = true;
  const isOpen = (): boolean => open;
  const tasks = new TaskStartStore(ctx.db);
  const tabs = new SqliteTabStore(ctx.db);
  const swarms = new SwarmStore(ctx.db);
  const paths = profilePaths(ctx.profile?.root ?? ctx.dataDir, profile.id);
  const env = (): NodeJS.ProcessEnv => profileLaunchSpec(profile.settings(), paths, process.env).env;
  const store = new JanitorStore({
    db: ctx.db,
    tree,
    sessions,
    tabs,
    now
  });
  const worktrees = new Worktrees({
    now
  });
  const pullRequests = new PullRequests({
    reader: new GhPullRequestReader({
      env
    }),
    now
  });
  const matches = new Matches({
    hasView: leafId => deps.browser.hasView(leafId),
    db: ctx.db,
    tree,
    sessions,
    inbox: deps.inbox,
    facts: store,
    tasks,
    tabs,
    swarms,
    worktrees,
    assistantFolder: () => registry.folderId,
    setupFolder: () => setup.folder(),
    now,
    env: env()
  });
  const janitor = new Janitor({
    matches,
    tree,
    tasks,
    worktrees,
    store,
    pullRequests,
    timers,
    now,
    log
  });
  janitor.restore();
  const runs = new AutomaticRuns({ db: ctx.db, inbox: deps.inbox, proposals, now, timers, isOpen, log });
  const sweeper = new Sweeper({
    hasRejectedCleanup: nodeIds => proposals.hasRejectedCleanup(nodeIds),
    janitor, runs, needsCard: match => matches.needsCard(match), liveViewNodeIds: match => matches.liveViewNodeIds(match), preview: payload => cleanupPreview(payload, tree),
    store,
    matches,
    pullRequests,
    proposals,
    tree,
    timers,
    now,
    isOpen,
    log
  });
  proposals.register('cleanup', {
    preview: async payload => open ? cleanupPreview(payload, tree) : 'assistant_off',
    perform: (payload, soFar, save) => janitor.perform(payload, soFar, save),
    keep: (payload, ids) => janitor.keep(payload, ids),
    always: payload => { if (!open) return false; try { checkFolder(payload.folderId, tree, registry, setup); } catch { return false; } return store.always(payload); }
  });
  proposals.register('rule', {
    preview: async payload => open ? rulePreview(payload, tree) : 'assistant_off',
    perform: async (payload, _soFar, save) => {
      if (!open) await new Promise<never>(() => undefined);
      checkFolder(payload.folderId, tree, registry, setup);
      const rule = store.add(payload, 'assistant_proposal', 'ask');
      save({
        outcomes: [{
          outcome: 'done',
          ruleId: rule.id
        }]
      });
      sweeper.rulesChanged();
    }
  });
  const offLaunch = launch.register(janitor.contributor());
  const offCommands = registerJanitorCommands(ctx.commands, createJanitorHandlers({
    store,
    sweeper,
    tree,
    registry,
    setup,
    proposals
  }));
  const offTree = tree.subscribe(event => {
    if (!open) return;
    try {
      store.onTree(event);
      if (event.type === 'tree.subtree_removed') sweeper.rulesChanged();
    } catch (error) {
      if (open) log('The janitor could not refresh times', error);
    }
  });
  const offSessions = sessions.subscribe(event => {
    if (!open) return;
    try {
      store.onSession(event);
    } catch (error) {
      if (open) log('The janitor could not refresh times', error);
    }
  });
  store.refresh();
  runs.recover();
  sweeper.start();
  return {
    service: {
      enabledRules: () => store.rules().filter(rule => rule.enabled)
    },
    dispose: async () => {
      open = false;
      offTree();
      offSessions();
      offCommands();
      sweeper.stop();
      runs.stop();
      await janitor.stop();
      offLaunch();
    }
  };
}
