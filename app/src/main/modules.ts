import { migrate } from '../core/store';
import { PROPOSALS_MODULE, proposalMigrations } from '../core/proposals';
import * as proposalsModule from './modules/proposals';
import * as readersModule from './modules/readers';
import * as janitorModule from './modules/janitor';
import { MODULE_DISPOSAL, type ModuleName } from './disposeAll';
import { AssistantRegistry } from '../core/assistant/index';
import { RemovalGuards } from '../core/commands/index';
import { registerEditorCommands } from '../core/editor/commands';
import { PostRate } from '../core/inbox/postRate';
import { LaunchContributors, StreamSpawners } from '../core/session/index';
import type { ModuleContext, ModuleHandle, Services } from './context';
import { startModules, type StartedModules } from './startedModules';
import * as accessModule from './modules/access';
import * as agentsModule from './modules/agents';
import * as askModule from './modules/ask';
import * as assistantModule from './modules/assistant';
import * as browserModule from './modules/browser';
import * as coordModule from './modules/coord';
import * as extensionsModule from './modules/extensions';
import * as filesModule from './modules/files';
import * as hooksModule from './modules/hooks';
import * as importsModule from './modules/imports';
import * as inboxModule from './modules/inbox';
import * as layoutModule from './modules/layout';
import * as mcpModule from './modules/mcp';
import * as mountsModule from './modules/mounts';
import * as notesModule from './modules/notes';
import * as permissionsModule from './modules/permissions';
import * as profileModule from './modules/profile';
import * as quickbarModule from './modules/quickbar';
import * as reviewModule from './modules/review';
import * as sessionModule from './modules/session';
import * as sessionRefsModule from './modules/sessionrefs';
import * as setupModule from './modules/setup';
import * as swarmModule from './modules/swarm';
import * as themeModule from './modules/theme';
import * as tasksModule from './modules/tasks';
import * as treeModule from './modules/tree';

export interface InitializedModules {
  readonly services: Services;
  dispose(): Promise<void>;
}

/** Starts the modules. When one of them fails to start, those before it are disposed and the failure goes to the caller. */
export const initModules = (ctx: ModuleContext): Promise<InitializedModules> => startModules((started) => initServices(ctx, started));

/**
 * Initializes the modules in dependency order (0029). Each module file is owned by one builder.
 *
 * - hooks comes after mcp and before session (0043): it is the hook endpoint the app's listener carries. This file passes
 *   the endpoint in the deps of the session, inbox and ask modules, so that each builder edits only its own module file:
 *   w-hooks uses it in the session module, w-approvals in the inbox module, w-ask registers its `UserPromptSubmit`
 *   contributor on it in the ask module. Sessions post their hooks to it over `http` (0043 section 4.1). The hooks
 *   module also returns the approval broker and the `GateRecorder`: the session module answers approvals and reads
 *   the close signal through the broker, the inbox module connects the broker to the items and gives both to the mapper.
 * - The assistant's registry comes right after the tree (0054 section 6.2): it needs only the database and the tree. The grant rules of the
 *   mcp module, the refusals of the session and ask modules and the notice filter of `delivery` hold from its rows, before the assistant
 *   module starts.
 * - permissions comes before session: the session module asks it for the mode, the network policy and the
 *   launch rules of every launch.
 * - The session module starts the MCP listener during its own init, because it needs the port to grant sessions.
 * - inbox comes after session because it maps session hooks to items, and its tables refer to the tree's.
 * - ask and access come right after inbox (0043): their items are inbox items, and their delivery planner is shared. The
 *   planner is created before them from the session service. `inbox_post` and `inbox_ask` take from one post rate per
 *   session, which this file makes and hands to the inbox and ask modules. Both get the tree for their folder checks (the link of a
 *   question, the target of a request before its action runs). The owners of notes and mounts (0044) register their
 *   access actions on the broker later.
 * - sessionrefs comes after access: its tool `session_label_add` files proposals on the broker and it registers the
 *   `session.label` action there. The access module does not read it, so the two do not form a cycle. `tasks` follows it, since
 *   task starts write labels through its service.
 * - extensions comes right after browser: it reads the browser service (the tab catalog and `openTab`), posts inbox items, and
 *   sets its hooks on the browser views before the renderer places the first view. Dispose runs in reverse, so the hooks return to
 *   `NO_EXTENSIONS` before the browser module disposes.
 * - browser, agents and tasks come after inbox: they post inbox items and read sessions. They add to session
 *   launches through `launch`, which the session service reads before every spawn, so registering after the
 *   session module is in time for every launch. tasks comes after browser because it opens browser tabs.
 * - swarm comes after tasks (0038): it posts inbox items, counts app-started agents through agents, and sets the
 *   stream-json runtime into `streams`, the spawner slot the session service reads at each stream-json launch.
 *   No stream-json session launches during init.
 * - coord comes after swarm and right before review (0050 section 5.14): it uses the shared `delivery` for the notices of leases
 *   and messages, posts inbox items, reads the app-started count of agents and the swarm facts, and exists before review, whose
 *   check executor books through `appLeases`. It registers the allow rules of the message tools on `launch` and the `message.reach`
 *   action on the broker that `access` built, which in turn reads `coord.startedTask` for the relation of that action. Dispose runs in
 *   reverse, so app holders end with `app_stopped` before swarm goes.
 * - review comes after swarm (0041): it reads the swarm manager for callers, captures and the merge gate, runs
 *   reviewers on the swarm's runtime and posts inbox items. Its tables refer to `swarms`, so the swarm tables
 *   exist first. Dispose runs in reverse, so reviewer runs and checks end before the swarm runtime.
 * - notes and mounts come after review (0044 section 4.14): notes after tree, profile, sessions, inbox,
 *   access, mcp and browser, mounts after those and notes. Each registers its access actions on the broker that the access module
 *   built. The tree commands exist from the mcp module on, so the removal guard of `ui_remove_node` is the object this file makes
 *   (`removal`); the mcp module hands it to them and the notes module adds its guard to it. Dispose runs in reverse, so watchers
 *   close before the store and the access actions go before the broker.
 * - files comes last, before the final `mcp.start()` (0047 section 5.15): after mounts, since mount roots delegate to the mount service, and after swarm, whose worktrees it
 *   opens. It reads the disk through a Node path guard of its own (`worktreeFs()`), with the listing limit of the file service. The
 *   review module is built earlier, so it reads the user's edits for the send-back through `connectUserEdits`, which this file
 *   calls once the files service exists.
 * - setup comes after files and before the final `mcp.start()` (0052 section 5): it needs the profile, the tree, the inbox, the sessions and
 *   the command registry, and starts the checks of `claude` and `gh` at once. Dispose runs in reverse, so its timers, listeners and a
 *   running GitHub sign-in end first.
 * - assistant comes after setup and before the quick bar (0054 section 6.2): its dependencies include the registry, approval broker, inbox card line, permissions, lease resources and setup folder; the
 *   login step that its start depends on is the one of setup.
 * - proposals, readers and janitor follow assistant. Their services supply the handover; assistant begins after the final MCP start.
 * - quickbar comes after setup (0053): it reads the tree, the layouts and the profile, and calls `ui_get_context` and
 *   `browser_tab_state` through the registry. It is a handle without a `Services` entry, as the editor commands are; dispose
 *   aborts a running model run.
 */
async function initServices(ctx: ModuleContext, started: StartedModules): Promise<Services> {
  const keep = <S>(name: ModuleName, handle: ModuleHandle<S>): S => started.keep(handle, MODULE_DISPOSAL.find((limit) => limit.name === name));
  const launch = new LaunchContributors();
  const streams = new StreamSpawners();
  const removal = new RemovalGuards();

  const profile = keep('profile', await profileModule.init(ctx));
  const tree = keep('tree', treeModule.init(ctx));
  const registry = new AssistantRegistry({ db: ctx.db, tree });
  const mcp = keep('mcp', await mcpModule.init(ctx, { tree, removal, registry }));
  const hooksHandle = hooksModule.init(ctx, { mcp, profile });
  const hooks = keep('hooks', hooksHandle);
  const { approvals, gates } = hooksHandle;
  const permissions = keep('permissions', permissionsModule.init(ctx, { profile, launch }));
  const sessionHandle = await sessionModule.init(ctx, { tree, mcp, hooks, approvals, profile, permissions, launch, streams, registry });
  // The final reference pass reads after session shutdown and before the profile database closes.
  let disposeRefs: ModuleHandle<unknown>['dispose'];
  keep('session references', { service: undefined, dispose: () => disposeRefs?.() });
  const sessions = keep('sessions', sessionHandle);
  const layout = keep('layout', await layoutModule.init(ctx, { tree }));
  const theme = keep('theme', themeModule.init(ctx));
  const postRate = new PostRate();
  const inboxHandle = await inboxModule.init(ctx, { tree, sessions, hooks, approvals, gates, profile, postRate });
  const inbox = keep('inbox', inboxHandle);
  const delivery = askModule.createNoticeDelivery(sessions, registry, sessionHandle.typingRefusal);
  const ask = keep('ask', askModule.init(ctx, { inbox, sessions, hooks, delivery, tree, postRate, registry }));
  // The relation of a message to a task session reads the coordination facts, which exist when coord has started; a request is raised only after init.
  const access = keep('access', accessModule.init(ctx, { inbox, sessions, folderOf: sessionHandle.folderOf, profile, delivery, tree, startedTask: (task, requester): boolean => coord.startedTask(task, requester) }));
  const browser = keep('browser', browserModule.init(ctx, { tree, mcp, sessions, folderOf: sessionHandle.folderOf, profile, permissions, inbox, launch, registry }));
  const extensions = keep('extensions', extensionsModule.init(ctx, { tree, profile, inbox, browser }));
  const agents = keep('agents', agentsModule.init(ctx, { tree, sessions, folderOf: sessionHandle.folderOf, inbox, profile, launch }));
  const refs = sessionRefsModule.init(ctx, {
    sessions, profile, launch, tree, access,
    startedByTask: (id): boolean => tasks.startedBy(id) !== undefined,
  });
  disposeRefs = refs.dispose;
  const tasks = keep('tasks', tasksModule.init(ctx, { tree, sessions, folderOf: sessionHandle.folderOf, profile, permissions, inbox, browser, launch, agents, labels: refs.service }));
  const swarm = keep('swarm', swarmModule.init(ctx, { tree, sessions, folderOf: sessionHandle.folderOf, profile, permissions, inbox, agents, tasks, launch, streams, mcp, registry }));
  const coord = keep('coord', coordModule.init(ctx, { tree, profile, sessions, folderOf: sessionHandle.folderOf, inbox, mcp, delivery, agents, swarm, tasks, launch, access, registry }));
  const review = keep('review', reviewModule.init(ctx, { tree, sessions, profile, inbox, mcp, swarm, coord, writable: sessionHandle.writable }));
  const notes = keep('notes', notesModule.init(ctx, { tree, profile, inbox, access, mcp, browser, sessions, removal }));
  const mounts = keep('mounts', mountsModule.init(ctx, { tree, profile, access, mcp, browser, sessions }));
  const files = keep('files', filesModule.init(ctx, { profile, swarm, mounts, fs: filesModule.worktreeFs() }));
  review.connectUserEdits(files);
  const setup = keep('setup', setupModule.init(ctx, { tree, inbox, sessions, profile }, ctx.setup));
  const assistantHandle = await assistantModule.init(ctx, { agents, registry, tree, profile, sessions, session: sessionHandle, mcp, launch, inbox, delivery, notes, tasks, labels: refs.service.store, approvals, setAppLine: inboxHandle.setAppLine, permissions, coord, setup });
  const assistant = keep('assistant', assistantHandle);
  migrate(ctx.db, PROPOSALS_MODULE, proposalMigrations);
  const proposals = keep('proposals', proposalsModule.init(ctx, { tree, registry, assistant: assistant.handle, inbox }));
  const readers = keep('readers', readersModule.init(ctx, { tree, registry, assistant: assistant.handle, sessions, profile, browser, proposals }));
  const janitor = keep('janitor', janitorModule.init(ctx, { tree, registry, assistant: assistant.handle, sessions, launch, profile, inbox, browser, proposals, setup }));
  keep('quickbar', quickbarModule.init(ctx, { tree, profile, layout }));
  const imports = importsModule.init(ctx, { profile, tree, sessions, refs: refs.service, createSessionWithLeaf: sessionHandle.createSessionWithLeaf, registry });
  keep('imports', { service: undefined, dispose: async () => {
    // The worker can be waiting for a scan when the profile closes.
    await Promise.all([imports.dispose?.(), refs.stopPolling()]);
  } });
  keep('editor commands', { service: undefined, dispose: registerEditorCommands(ctx.commands, () => profile.settings()) });
  await mcp.start();
  assistantHandle.begin({
    openProposals: () => proposals.list().filter(({ origin, state }) => origin === 'assistant' && (state === 'pending' || state === 'approved')),
    enabledRules: () => janitor.enabledRules(),
    pendingProposals: () => proposals.list().filter(({ state }) => state === 'pending').map(({ proposalId, kind }) => ({ proposalId, kind })),
    cleanupCard: (proposalId) => {
      const card = proposals.list().find((row) => row.proposalId === proposalId);
      return card?.kind === 'cleanup' ? { subject: card.payload.subject, matches: card.payload.matches.length } : undefined;
    },
  });

  return { profile, tree, mcp, hooks, permissions, sessions, layout, theme, inbox, delivery, ask, access, browser, extensions, agents, tasks, swarm, coord, review, notes, mounts, files, setup, assistant, proposals, readers, janitor };
}
