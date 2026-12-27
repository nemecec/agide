import { createPreferencesNotePolicy } from '../../core/assistant/preferencesPolicy';
import { folderOf } from '../../core/commands/presentCaller';
import type { AgentsRuntime } from './agents';
import { AssistantEvents, AssistantSpend, ASSISTANT_EVENT_TYPES, type AssistantEventsDeps } from '../../core/assistant';
import { appOwnedFolder } from '../../core/assistant/organise';
import { folderPath } from '../../core/assistant/launch';
import { knownRef, type AssistantHandle, type HandoverInput } from '../../core/assistant';
import type { Caller } from '../../core/commands/types';
import { askAssistant, createAssistantLaunch, createOrganiser, folderInUse, reachOf, type AppFolders, type ProjectionFacts } from '../../core/assistant';
import type { OutwardMode } from '../../core/permissions/types';
import { TaskStartStore } from '../../core/tasks/TaskStartStore';
import { SwarmStore } from '../../core/swarm/manager/SwarmStore';
import { resolveSwarmSettings } from '../../core/swarm';
import { resolveInboxSettings } from '../../core/inbox/inboxSettings';
import { startRetention } from '../../core/inbox/retention';
import type { Timers } from '../../core/inbox/ViewTracker';
import type { HeldApprovalBroker } from '../../core/hooks/approvals/HeldApprovalBroker';
import type { PermissionService } from '../../core/permissions/types';
import type { SetupService } from '../../core/setup/SetupService';
import type { CoordModuleService } from './coord';
import type { InboxModuleHandle } from './inbox';
import { registerAssistantCommands, type AssistantRegistry } from '../../core/assistant/index';
import { homedir } from 'node:os';
import { AssistantLifecycle, SqliteAuditStore, AssistantPreferencesRows, TrustedPreferences, FileAssistantStateStore, MemoryAssistantStateStore, assistantWorkingDirectory, prepareWorkingDirectory, assistantScopeGuard, assistantCalls, AssistantLaunchContributor, buildHandover, createAssistantHandlers } from '../../core/assistant/index';
import { addScopeGuard } from '../../core/commands/scope';
import { inToolSet } from '../../core/commands/types';
import { checkClaudeLogin, profilePaths } from '../../core/profile/index';
import { resolveClaudeBinary } from '../../core/session/index';
import { visibleLabels } from '../../core/sessionrefs/labelAccess';
import { summaryEnv } from '../../core/summary/summaryEnv';
import { SURFACE_BROWSER_TAB } from '../../core/surfaces/types';
import type { SessionRefsStore } from '../../core/import/types';
import type { InboxService, NoticeDelivery } from '../../core/inbox/index';
import type { AppMcpServer } from '../../core/mcp/index';
import type { NoteService } from '../../core/notes/index';
import type { ProfileService } from '../../core/profile/index';
import type { LaunchContributors, SessionService } from '../../core/session/index';
import type { TasksService } from '../../core/tasks/index';
import type { TreeService } from '../../core/tree/index';
import type { ModuleContext, ModuleHandle } from '../context';
import type { SessionModuleHandle } from './session';

export interface AssistantModuleService {
  /** Which sessions are the assistant's. */
  readonly registry: AssistantRegistry;
  readonly started: Promise<void>;
  readonly handle: AssistantHandle;
}

export interface AssistantModuleHandle extends ModuleHandle<AssistantModuleService> {
  begin(facts: { openProposals(): HandoverInput['proposals']; enabledRules(): HandoverInput['rules']; pendingProposals: AssistantEventsDeps['pendingProposals']; cleanupCard: AssistantEventsDeps['cleanupCard'] }): void;
}

/** Services for approved launches, tree organisation and the activity audit. */
export interface AssistantModuleDeps {
  readonly agents: Pick<AgentsRuntime, 'usage'>;
  /** Card approvals of launches, and whether a dialog of the assistant is open. */
  readonly approvals: HeldApprovalBroker;
  readonly setAppLine: InboxModuleHandle['setAppLine'];
  /** The mode of the class `assistant.launch`. */
  readonly permissions: PermissionService;
  /** The folders that lease resources serve. */
  readonly coord: Pick<CoordModuleService, 'resources'>;
  /** The folder that the setup service made. */
  readonly setup: Pick<SetupService, 'folder'>;

  readonly registry: AssistantRegistry;
  readonly tree: TreeService;
  readonly profile: ProfileService;
  readonly sessions: SessionService;
  /** The seams of the session module: `setAssistantResume`. */
  readonly session: SessionModuleHandle;
  readonly mcp: AppMcpServer;
  readonly launch: LaunchContributors;
  readonly inbox: InboxService;
  readonly delivery: NoticeDelivery;
  readonly notes: NoteService;
  readonly tasks: TasksService & { isStartingFolder(folderId: string): boolean };
  /** The labels of a session, for the projection. */
  readonly labels: Pick<SessionRefsStore, 'labelsOf'>;
}

/** The personal assistant owns its sealed folder, sessions, reads, approved launches, tree organisation and audit. */
export async function init(ctx: ModuleContext, deps: AssistantModuleDeps): Promise<AssistantModuleHandle> {
  const { registry, tree, profile, sessions, session, mcp, notes } = deps;
  const log = (message: string, error?: unknown): void => console.warn(`Assistant: ${message}`, error);
  const root = ctx.profile?.root;
  const store = root === undefined ? new MemoryAssistantStateStore() : new FileAssistantStateStore(profilePaths(root, profile.id).assistant);
  const home = ctx.setup?.home ?? homedir();
  const directory = assistantWorkingDirectory(profile.id, home);
  const env = (): Record<string, string> => {
    const location = profile.settings().claudeConfig;
    return summaryEnv(process.env, location.mode === 'directory' ? location.path : undefined);
  };
  const preferencesRows = new AssistantPreferencesRows(ctx.db);
  const preferences = new TrustedPreferences({ rows: preferencesRows, notes, now: () => new Date(), moved: () => {
    const sessionId = registry.current;
    if (sessionId === undefined) return;
    const text = 'Your preferences changed. Read them with assistant_preferences.';
    deps.delivery.enqueue({ recordId: 'assistant-prefs', source: 'assistant', contextOnly: true, sessionId, noticeLine: text, contextLine: text, onDelivered: () => undefined });
  } });
  // Record 0054 section 11 holds the start until the terminal checks are answered.
  const offered = process.env['AGIDE_ASSISTANT'] === 'on';
  const audit = new SqliteAuditStore(ctx.db, { log, written: auditId => ctx.events.emit({ type: 'assistant.audit_added', auditId }) });
  try { audit.interrupt(); } catch (error) { log('Cannot interrupt unfinished rows', error); }
  const starts = new TaskStartStore(ctx.db);
  const swarms = new SwarmStore(ctx.db);
  const goesOn = (swarm: { readonly state: string }): boolean => swarm.state === 'running' || swarm.state === 'paused';
  const folders: AppFolders = {
    setup: () => deps.setup.folder(), task: id => starts.get(id) !== undefined || deps.tasks.isStartingFolder(id),
    swarm: id => { const rows = swarms.swarms().filter(row => row.folder_id === id); return rows.length === 0 ? undefined : rows.some(goesOn) ? 'running' : 'ended'; },
  };
  /** The folders whose sessions come later: task starts under way and every swarm. Each counts as the scope of a session, so its reach stays what the card showed (0054 section 3.5). */
  const comingScopes = (): { id: string; folderId: string }[] => [
    ...tree.list().filter(node => node.kind === 'folder' && deps.tasks.isStartingFolder(node.id)).map(node => node.id),
    ...swarms.swarms().flatMap(row => row.folder_id === null ? [] : [row.folder_id]),
  ].map(folderId => ({ id: folderId, folderId }));
  const focus = (nodeId: string): void => { ctx.events.emit({ type: 'ui.focus_node', nodeId }); };
  const timers: Timers = { setTimeout: (work, ms) => { const timer = setTimeout(work, ms); timer.unref(); return timer; }, clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout) };
  let facts: Parameters<AssistantModuleHandle['begin']>[0] | undefined;
  const startedByAssistant = (id: string): boolean => { const starter = deps.tasks.startedBy(id); return starter !== undefined && registry.isAssistantSession(starter); };
  const lifecycle = new AssistantLifecycle({ offered, registry, tree, sessions, notes, store, preferences, directory, log, overBudget: () => events.overBudget(),
    prepareDirectory: () => prepareWorkingDirectory(directory, { home, insideAppData: (path) => session.insideAppData(path), writableByOthers: (path) => session.writableByOthers(path), log }),
    signedIn: async () => {
      try { return ctx.setup?.runners?.claude ? (await ctx.setup.runners.claude(env())).ok : (await checkClaudeLogin(resolveClaudeBinary(), env())).signedIn; }
      catch (error) { log('Cannot check login', error); return undefined; }
    },
    focus: async (leafId) => { ctx.events.emit({ type: 'ui.focus_node', nodeId: leafId }); },
    changed: (event) => ctx.events.emit(event),
  });
  const offPreferencesPolicy = notes.setPreferencesPolicy(createPreferencesNotePolicy({ registry, tree, notes, rows: preferencesRows,
    preferencesNoteId: () => lifecycle.preferencesNoteId(),
    isLive: id => sessions.get(id) !== undefined && sessions.get(id)?.status !== 'exited' && folderOf(tree, id) === registry.folderId,
  }));
  const events = new AssistantEvents({ registry, tree, sessions, inbox: deps.inbox, delivery: deps.delivery,
    spend: new AssistantSpend(ctx.db), settings: () => lifecycle.settings(), totals: id => deps.agents.usage?.sessionTotals(id),
    task: id => deps.tasks.startOf(id), startedByAssistant,
    swarmOfAssistant: id => swarms.swarms().some(row => row.id === id && row.caller_session_id !== null && registry.isAssistantSession(row.caller_session_id)),
    knownRef: ref => knownRef(ref, deps.tasks.userReferences()),
    pendingProposals: () => facts?.pendingProposals() ?? [], cleanupCard: id => facts?.cleanupCard(id),
    inputSincePrompt: id => session.inputSincePrompt(id), statusChanged: () => lifecycle.refresh(), now: () => new Date(), timers, log,
  });
  const projectionFacts = (urls: ReadonlyMap<string, string>): ProjectionFacts => {
    const items = deps.inbox.list().filter((item) => item.state !== 'done');
    return { now: new Date(), session: (id) => sessions.get(id),
        openItems: (id) => ({ approval: items.filter((item) => item.sessionId === id && item.kind === 'approval').length, input: items.filter((item) => item.sessionId === id && item.kind === 'input').length }),
        startedByAssistant,
        task: (id) => deps.tasks.startOf(id), labels: (id) => visibleLabels(deps.labels, id), tabUrl: (id) => urls.get(id),
        isProject: (id) => (ctx.db.prepare('SELECT is_project FROM tree_nodes WHERE id = ?').get(id) as { is_project: number } | undefined)?.is_project === 1,
        userReferences: deps.tasks.userReferences(),
      };
  };
  const launchClass = (): OutwardMode => deps.permissions.settings().outward?.['assistant.launch'] ?? 'approve';
  const launcher = createAssistantLaunch({ registry, commands: ctx.commands, tree, folders, sessions, approvals: deps.approvals, audit, launchClass: () => { const mode = launchClass(); return mode !== 'deny' && events.wakeTurn() ? 'approve' : mode; },
    repositories: () => starts.repositories(), tiers: () => resolveSwarmSettings(profile.settings().swarm).tiers, facts: () => projectionFacts(new Map()), log });
  const organiser = createOrganiser({ registry, tree, folders, audit, log, inUse: id => folderInUse(ctx.db, id),
    reach: () => reachOf(tree, [...sessions.list(), ...comingScopes()], deps.coord.resources.list().flatMap(resource => resource.folderId === null ? [] : [resource.folderId])) });
  const current = () => { const sessionId = registry.current; const leafId = lifecycle.view().state.leafId; return sessionId === undefined ? undefined : { sessionId, ...(leafId === undefined ? {} : { leafId }) }; };
  const ask = (text: string, caller: Caller) => askAssistant({ offered, current, sessions, typingRefusal: session.typingRefusal, focus: nodeId => ctx.events.emit({ type: 'ui.focus_node', nodeId, userRequested: caller.kind === 'ui', keepKeyboard: true }) }, text);
  const offGuard = addScopeGuard(assistantScopeGuard(registry));
  ctx.commands.setAssistantCalls(assistantCalls({ registry, tree, audit, log: (commandId, error) => log(`${commandId} failed`, error) }));
  const offLaunch = deps.launch.register(new AssistantLaunchContributor({ launchClass,
    isAssistantSession: (id) => registry.isAssistantSession(id), current: () => registry.current, model: () => lifecycle.settings().model,
    toolIds: () => ctx.commands.list({ mcp: true }).filter((command) => inToolSet(command, 'assistant')).map((command) => command.id),
    handover: () => buildHandover({ digest: events.digest(), proposals: facts?.openProposals() ?? [], rules: facts?.enabledRules() ?? [], activity: audit.handoverRows(), folderId: registry.folderId!, preferences: preferences.answer(lifecycle.view().state.preferencesNoteId) }),
    requireGrant: (id) => { void mcp.configFor(id); }, refused: (blocked) => lifecycle.launchRefused(blocked),
  }));
  session.setAssistantResume((id) => lifecycle.resume(id));
  const offCommands = registerAssistantCommands(ctx.commands, createAssistantHandlers({ launch: (launch, caller, rawInput, signal) => launcher.fromCard(launch, caller, rawInput, signal), organise: organiser.apply, ask, focus: nodeId => ctx.events.emit({ type: 'ui.focus_node', nodeId, keepKeyboard: true }),
    audit: { list: input => audit.list(input), undo: id => organiser.undo(id) }, registry, tree, lifecycle, preferences, events, reads: {
    context: async () => {
      const answer = await ctx.commands.invoke('ui_get_context', {}, { kind: 'ui' });
      const value = answer.ok ? answer.value as Record<string, unknown> : {};
      return { ...(typeof value['node.current'] === 'string' ? { current: value['node.current'] } : {}), ...(typeof value['node.secondary'] === 'string' ? { secondary: value['node.secondary'] } : {}) };
    },
    inboxItems: () => deps.inbox.list(),
    facts: async (ids) => {
      const urls = new Map<string, string>();
      for (const id of ids) {
        const node = tree.get(id);
        if (node?.kind !== 'leaf' || node.surfaceType !== SURFACE_BROWSER_TAB) continue;
        const answer = await ctx.commands.invoke('browser_tab_state', { leafId: id }, { kind: 'ui' });
        const value = answer.ok ? answer.value as { known?: boolean; url?: string } : undefined;
        if (value?.known && typeof value.url === 'string') urls.set(id, value.url);
      }
      return projectionFacts(urls);
    },
  } }));
  const offs = [offCommands, offGuard, offLaunch, offPreferencesPolicy, tree.subscribe(() => { void lifecycle.checkPreferences().catch(error => log('Cannot stop invalid preferences session', error)); }), () => events.end(),
    ...ASSISTANT_EVENT_TYPES.map(type => ctx.events.on(type, event => events.onEvent(event))),
    // The agents subscription reads the final transcript cost before this subscription.
    sessions.subscribe((event) => {
      if (event.type === 'session.exited') events.ended(event.session.id);
      else if (event.type === 'session.closed') events.ended(event.sessionId);
    }),
    deps.setAppLine((sessionId, tool, input) => launcher.reason(sessionId, tool, input)),
    startRetention({ inbox: audit, now: () => new Date(), retentionDays: () => resolveInboxSettings(profile.settings().inbox).retentionDays, timers, onError: error => log('Cannot remove old rows', error) }),
    ctx.events.on('session.exited', (event) => lifecycle.sessionEnded(event.session.id)),
    ctx.events.on('session.closed', (event) => lifecycle.sessionEnded(event.sessionId)),
    ctx.events.on('setup.changed', (event) => { if (event.status.steps.some((step) => step.id === 'login' && step.state === 'done')) void lifecycle.retryAfterSignIn().catch((error) => log('Cannot retry assistant', error)); }),
    ctx.events.on('note.changed', (event) => { if (event.noteId === lifecycle.preferencesNoteId()) preferences.followSave(event.noteId, event); }),
  ];
  lifecycle.sealAll();
  let settle!: () => void;
  const started = new Promise<void>(resolve => { settle = resolve; });
  let begun = false;
  let disposed = false;
  const handle: AssistantHandle = {
    present: () => {
      const sessionId = registry.current;
      const folderId = registry.folderId;
      const record = sessionId === undefined ? undefined : sessions.get(sessionId);
      if (sessionId === undefined || folderId === undefined || record === undefined || record.status === 'exited') return undefined;
      return { caller: { kind: 'mcp', toolSet: 'assistant', sessionId, folderId }, mode: record.permissionMode ?? 'default' };
    },
    launch: launcher.launch, organise: organiser.apply,
    takesFolder: id => tree.get(id)?.kind === 'folder' && appOwnedFolder(tree, folders, id) === undefined,
    folderPath: id => folderPath(tree, projectionFacts(new Map()), id),
    knownRef: ref => knownRef(ref, deps.tasks.userReferences()),
    readerSettings: () => lifecycle.settings().readers,
    launchDenied: () => launchClass() === 'deny',
    overBudget: () => events.overBudget(),
  };
  return { service: { registry, started, handle }, begin: value => {
    if (begun || disposed) return;
    begun = true;
    facts = value;
    void lifecycle.startIfEnabled().catch((error) => log('Cannot start assistant', error)).finally(settle);
  }, dispose: async () => { disposed = true; settle(); try { await lifecycle.dispose(); } catch (error) { log('Cannot dispose assistant', error); } finally { for (const off of offs) off(); } } };
}
