import { knownRef } from '../projection';
import { AssistantEvents } from '../events';
import { AssistantSpend } from '../auditStore';
import { ManualTimers } from '../../setup/setupRig';
import { createAssistantLaunch } from '../launch';
import { createOrganiser } from '../organise';
import { resolveSwarmSettings } from '../../swarm/settings';
import { registerInboxCommands } from '../../inbox/inboxCommands';
import { ItemContext } from '../../inbox/ItemContext';
import { ViewTracker } from '../../inbox/ViewTracker';
import { AssistantRegistry } from '../registry';
import { AssistantPreferencesRows, SqliteAuditStore } from '../auditStore';
import { TrustedPreferences } from '../preferences';
import { MemoryAssistantStateStore } from '../stateStore';
import { AssistantLifecycle } from '../lifecycle';
import { assistantCalls, createAssistantHandlers, registerAssistantCommands } from '../commands';
import { buildHandover } from '../handover';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { z } from 'zod';
import { InMemoryAccessBroker } from '../../access/InMemoryAccessBroker';
import { CommandRegistry } from '../../commands/CommandRegistry';
import { registerTreeCommands } from '../../commands/treeCommands';
import type { Caller } from '../../commands/types';
import { createAppEventBus } from '../../events';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../inbox/delivery';
import { SqliteInboxService } from '../../inbox/SqliteInboxService';
import { SqliteTaskStore } from '../../inbox/SqliteTaskStore';
import { registerTaskCommands } from '../../inbox/taskCommands';
import type { Label } from '../../import/types';
import { registerNoteCommands } from '../../notes/commands';
import { createNoteHandlers } from '../../notes/createNoteHandlers';
import { InMemoryNoteFiles } from '../../notes/InMemoryNoteFiles';
import { extractMdastFacts } from '../../notes/mdastFacts';
import { registerNoteAccess } from '../../notes/noteAccess';
import { DEFAULT_NOTES_SETTINGS } from '../../notes/settings';
import { SqliteNoteService } from '../../notes/SqliteNoteService';
import { FakeSessionService } from '../../session/FakeSessionService';
import { openStore } from '../../store';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION } from '../../surfaces/types';
import { GitWorkingDirectoryManager } from '../../tasks/GitWorkingDirectoryManager';
import { TaskStartService } from '../../tasks/TaskStartService';
import { TaskStartStore } from '../../tasks/TaskStartStore';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import type { ProjectionFacts } from '../projection';

import { readSummaryInput } from '../../summary/transcriptInput';
import { SummaryStore } from '../../summary/SummaryStore';
import { InMemoryMessageService } from '../../coord/InMemoryMessageService';
import { FakeClock, FakeCoordWorld } from '../../coord/fakes';
import { DEFAULT_COORD_SETTINGS } from '../../coord/settings';

export const noticeSource = readFileSync(new URL('../../../main/modules/assistant.ts', import.meta.url), 'utf8');
export const preferenceNotice = /const text = '([^']+)';/.exec(noticeSource)?.[1];
if (!preferenceNotice) throw new Error('Missing product preference notice');

export const TAINT = 'TaintChannelMarkerRepository';
export const JIRA_TAINT = 'TAINTPROJECTMARKER';
export function leaksOf(value: unknown): string[] {
  const text = (JSON.stringify(value) ?? '').toLowerCase();
  return [TAINT, JIRA_TAINT].flatMap(marker => [marker, marker.slice(0, 12)]).filter(marker => text.includes(marker.toLowerCase()));
}

/** Core services and writable facts for the command and handover tests. */
export async function taintRig() {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-taint-'));
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new InMemoryInboxService(tree);
  const sqlInbox = new SqliteInboxService(db, tree);
  const tasks = new SqliteTaskStore(db, tree);
  const starts = new TaskStartStore(db);
  const sessions = new FakeSessionService();
  const commands = new CommandRegistry();
  const events = createAppEventBus();
  registerTaskCommands(commands, { tree, tasks });
  const files = new InMemoryNoteFiles();
  const notes = new SqliteNoteService({ db, tree, files, extract: extractMdastFacts, settings: () => DEFAULT_NOTES_SETTINGS });
  const broker = new InMemoryAccessBroker({ inbox: sqlInbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Session', isLive: () => true });
  const log = () => {};
  const access = registerNoteAccess({ broker, notes, tree, inbox: sqlInbox, log });
  registerTreeCommands(commands, { tree, events, removalGuard: access.removalGuard });
  registerNoteCommands(commands, createNoteHandlers({ notes, tree, inbox, commands, broker, access, log, dialogs: () => undefined, notesDir: dir }));
  const call = async <T = unknown>(id: string, input: unknown, caller: Caller = { kind: 'ui' }): Promise<T> => {
    const result = await commands.invoke(id, input, caller);
    if (!result.ok) throw new Error(`${id}: ${result.error.code}: ${result.error.message}`);
    return result.value as T;
  };
  const folder = tree.createFolder({ title: 'Agent work', titleSource: 'user' });
  const agent = { kind: 'mcp', sessionId: 'agent-session', folderId: folder.id } as const;
  await sessions.create({ id: agent.sessionId, folderId: folder.id, cwd: dir });
  tree.createLeaf({ parentId: folder.id, title: 'Agent', titleSource: 'user', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: agent.sessionId });
  const channels = new Map<string, () => unknown>();
  const nodeChannel = (name: string, id: string) => channels.set(name, () => tree.get(id));
  await call('ui_rename_node', { nodeId: folder.id, title: TAINT }, agent);
  nodeChannel('MCP rename', folder.id);
  commands.register({ id: 'session_create', title: 'Session', description: 'Fixture session', input: z.object({ folderId: z.string(), title: z.string(), titleSource: z.enum(['user', 'agent', 'assistant', 'external', 'unknown', 'app']) }), ui: {}, mcp: false,
    run: async input => {
      const session = await sessions.create({ folderId: input.folderId, title: input.title, cwd: dir });
      const leaf = tree.createLeaf({ parentId: input.folderId, title: input.title, titleSource: input.titleSource, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id });
      return { sessionId: session.id, leafId: leaf.id };
    } });
  const directories = new GitWorkingDirectoryManager({ baseDir: dir, appRoot: dir, env: () => ({}), knownRepositories: () => [] });
  vi.spyOn(directories, 'defaultDir').mockReturnValue(dir);
  vi.spyOn(directories, 'findRepository').mockResolvedValue({ repoPath: dir, remote: 'origin' });
  vi.spyOn(directories, 'repositoryRoot').mockResolvedValue(dir);
  vi.spyOn(directories, 'remoteOf').mockResolvedValue('origin');
  vi.spyOn(directories, 'createWorktree').mockResolvedValue({ path: dir, branch: 'task', base: 'main' });
  vi.spyOn(directories, 'readFileAtRevision').mockResolvedValue(undefined);
  vi.spyOn(directories, 'removeWorktree').mockResolvedValue(undefined);
  const starter = new TaskStartService({ tree, commands, directories, inbox, store: starts, sessions, agentCap: 20,
    browser: { openTab: async () => ({ leafId: 'tab' }) }, reader: { read: async source => ({ ...source, url: '', title: TAINT, author: TAINT, state: 'open', headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: TAINT, files: [] }) }, sourceDir: id => join(dir, id), emit: () => {} });
  const taskFolders: string[] = [];
  for (const [channel, source] of [['PR title', 'sample/repo#1'], ['agent prompt', TAINT], ['agent Jira', `${JIRA_TAINT}-12`], ['repository name', `sample/${TAINT}#2`]] as const) {
    const started = await starter.start({ source }, agent);
    taskFolders.push(started.folderId);
    nodeChannel(channel, started.folderId);
    nodeChannel(`${channel} session`, started.leafId);
  }
  const failures = new Map<string, unknown>();
  const failedReader = new TaskStartService({ tree, commands, directories, inbox, store: starts, sessions, agentCap: 20,
    browser: { openTab: async () => ({ leafId: 'tab' }) }, reader: { read: async () => { throw new Error(`gh stderr ${TAINT}`); } }, sourceDir: id => join(dir, id), emit: () => {} });
  try { await failedReader.start({ source: 'sample/repo#3' }, agent); } catch (error) { failures.set('gh stderr', String(error)); }
  vi.mocked(directories.createWorktree).mockRejectedValueOnce(new Error(`git stderr ${TAINT}`));
  try { await starter.start({ source: 'sample/repo#4' }, agent); } catch (error) { failures.set('git stderr', String(error)); }
  vi.spyOn(sessions, 'create').mockRejectedValueOnce(new Error(`session error ${TAINT}`));
  try { await starter.start({ source: 'sample/repo#5' }, agent); } catch (error) { failures.set('session error', String(error)); }
  for (const [channel, failure] of failures) channels.set(channel, () => failure);
  const transcript = join(dir, 'transcript.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: TAINT } }) + '\n');
  channels.set('transcript line', () => readSummaryInput(transcript).text);
  const summary = new SummaryStore(db);
  const sessionId = sessions.list()[0]!.id;
  summary.save(sessionId, TAINT, 'sonnet', new Date().toISOString(), { turns: 0, transcriptBytes: 0 });
  channels.set('session summary', () => summary.get(sessionId));
  const clock = new FakeClock();
  const world = new FakeCoordWorld(clock);
  world.add('assistant-session');
  world.add('task-child', { parentSessionId: 'assistant-session' });
  world.addSwarm('assistant-swarm', 'assistant-session', [{ sessionId: 'swarm-child', agent: 'worker' }]);
  const messages = new InMemoryMessageService({ clock, facts: world, settings: () => DEFAULT_COORD_SETTINGS, delivery: new InMemoryNoticeDelivery(world) });
  const as = (sessionId: string) => ({ kind: 'mcp' as const, sessionId, folderId: 'root' });
  const prior = messages.send(as('assistant-session'), { to: { session: 'task-child' }, subject: TAINT, body: TAINT });
  channels.set('message body', () => messages.read(as('task-child'), { limit: 20, waitSeconds: 0 }));
  world.assistants.add('assistant-session');
  const made = await call<{ noteId: string; nodeId: string }>('note_create', { title: TAINT, body: TAINT }, agent);
  nodeChannel('agent note', made.nodeId);
  const removed = await call<{ noteId: string; nodeId: string }>('note_create', { title: TAINT, body: TAINT }, agent);
  const removal = await call<{ requestId: string }>('ui_remove_node', { nodeId: removed.nodeId }, agent);
  await broker.decide(removal.requestId, { allow: 'once' });
  const restored = notes.restore(notes.recoverable()[0]!.id);
  nodeChannel('restored note', restored.note.nodeId);
  const posted = inbox.post({ folderId: folder.id, source: 'agent', kind: 'alert', origin: 'mcp:inbox_post', textAuthor: 'agent', message: TAINT }).item;
  const captured = await call<{ nodeId: string }>('note_capture_item', { itemId: posted.id });
  nodeChannel('captured note', captured.nodeId);
  const heading = notes.create({ folderId: folder.id, body: `# First\n# ${TAINT}` }, { kind: 'ui' });
  await call('ui_confirm_titles', { titles: [{ nodeId: heading.nodeId, title: 'First' }] });
  await notes.save(heading.id, `# ${TAINT}`, heading.revision);
  nodeChannel('exposed heading', heading.nodeId);
  const tab = tree.createLeaf({ parentId: folder.id, title: TAINT, titleSource: 'external', surfaceType: SURFACE_BROWSER_TAB, surfaceId: 'tab' });
  const imported = tree.createLeaf({ parentId: folder.id, title: TAINT, titleSource: 'external', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'imported' });
  nodeChannel('browser title', tab.id);
  nodeChannel('import title', imported.id);
  const labels: Label[] = ['scan', 'pr_link', 'agent'].map(addedBy => ({ refKind: 'pr', refKey: `sample/${TAINT}#1`, relation: 'mentioned', addedBy: addedBy as Label['addedBy'], inUserMessage: false, suppressed: false, firstSeenAt: new Date().toISOString() }));
  for (const label of labels) channels.set(`${label.addedBy} label`, () => label);
  const tabUrls = new Map([[tab.id, `https://github.com/sample/${TAINT}/pull/1`]]);
  channels.set('tab URL', () => tabUrls.get(tab.id));
  for (const [kind, origin, payload] of [['approval', 'browser:approval', { input: TAINT }], ['alert', 'coord:wait', { resourceId: TAINT }], ['alert', `hook:Notification:${TAINT}`, { type: TAINT }]] as const) {
    inbox.post({ folderId: folder.id, kind, source: 'app', origin, payload, message: TAINT, textAuthor: 'agent' });
  }
  for (const item of inbox.list()) channels.set(`inbox ${item.origin}`, () => inbox.get(item.id));
  const assistantFolder = tree.createFolder({ title: 'Assistant', titleSource: 'app' });
  const initialPreferences = notes.create({ folderId: assistantFolder.id, title: 'Preferences', titleSource: 'app', body: '' }, { kind: 'ui' });
  const preferencesPath = join(dir, 'preferences.md');
  await notes.saveToFile(initialPreferences.id, preferencesPath, false);
  files.external(preferencesPath, `- [ ] ${TAINT}`);
  const preferences = await notes.checkFile(initialPreferences.id);
  channels.set('disk task line', () => notes.read(preferences.id, {}, { kind: 'ui' }).text);
  const assistantLeaf = tree.createLeaf({ parentId: assistantFolder.id, title: 'Assistant', titleSource: 'app', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'assistant-session' });
  const sealed = tree.seal(assistantFolder.id, 'assistant');
  const dueTask = tasks.createTask({ folderId: taskFolders[0]!, title: TAINT, dueAt: new Date(Date.now() + 3600000).toISOString(), owner: { kind: 'agent', sessionId: agent.sessionId } });
  const facts: ProjectionFacts = { now: new Date(), session: id => sessions.get(id), openItems: () => ({ approval: 0, input: 0 }), startedByAssistant: () => false, task: id => starts.startOf(id), labels: () => labels, tabUrl: id => tabUrls.get(id), isProject: () => false, userReferences: starts.userReferences() };
  const registry = new AssistantRegistry({ db, tree });
  registry.begin('assistant-session', assistantFolder.id);
  registry.setLeaf('assistant-session', assistantLeaf.id);
  const noticeTexts: string[] = [];
  const errors: unknown[] = [];
  const trusted = new TrustedPreferences({ rows: new AssistantPreferencesRows(db), notes, now: () => new Date(), moved: () => noticeTexts.push(preferenceNotice!) });
  const store = new MemoryAssistantStateStore();
  store.set({ ...store.get().state, enabled: true, folderId: assistantFolder.id, leafId: assistantLeaf.id, sessionId: 'assistant-session', preferencesNoteId: preferences.id });
  const lifecycle = new AssistantLifecycle({ overBudget: () => false, offered: true, registry, tree, sessions, notes, store, preferences: trusted, directory: join(dir, 'assistant'), prepareDirectory: () => undefined, signedIn: async () => true, focus: async () => {}, changed: () => {}, log: (_message, error) => errors.push(error) });
  const audit = new SqliteAuditStore(db);
  const views = new ViewTracker(inbox);
  registerInboxCommands(commands, { inbox, tree, views, context: new ItemContext(db, tree, sessions) });
  const startResult = { fail: false };
  for (const id of ['task_start', 'swarm_start']) commands.register({ id, title: 'Start', description: 'Scripted start', input: z.unknown(), ui: {}, mcp: true,
    run: () => { if (startResult.fail) throw new Error(TAINT); return { folderId: folder.id, sessionId: 'started', leafId: tab.id, swarmId: 'swarm', title: TAINT }; } });
  const folders = { task: () => false, swarm: () => undefined, setup: () => undefined };
  const launcher = createAssistantLaunch({ registry, commands, tree, folders, sessions, approvals: { takeCardApproval: () => true }, audit, launchClass: () => 'approve', repositories: () => [], tiers: () => resolveSwarmSettings(undefined).tiers, facts: () => facts, log: (_message, error) => errors.push(error) });
  const organiser = createOrganiser({ registry, tree, folders, audit, reach: () => ({ sessions: [], grantFolders: [] }), inUse: () => false, log: (_message, error) => errors.push(error) });
  const estimate: { costUsd?: number } = {};
  const assistantEvents = new AssistantEvents({ registry, tree, sessions, inbox, spend: new AssistantSpend(db),
    delivery: { enqueue: notice => noticeTexts.push(notice.noticeLine, notice.contextLine), cancel: () => {} },
    settings: () => ({ ...store.get().state.settings, wake: { facts: ['session_ended', 'task_started'], minutes: 15, perDay: 24 } }),
    totals: () => estimate.costUsd === undefined ? undefined : { costUsd: estimate.costUsd, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } }, task: id => facts.task(id), startedByAssistant: () => false, swarmOfAssistant: () => false,
    knownRef: ref => knownRef(ref, []), pendingProposals: () => [], cleanupCard: () => ({ subject: 'empty-task-folder', matches: 1 }),
    inputSincePrompt: () => false, statusChanged: () => {}, now: () => new Date(), timers: new ManualTimers(), log: () => {},
  });
  const ownSession = sessions.get('assistant-session');
  if (ownSession) assistantEvents.onEvent({ type: 'session.created', session: ownSession });
  const reads = { context: async () => ({ current: tab.id, secondary: imported.id }), facts: async () => facts, inboxItems: () => inbox.list() };
  registerAssistantCommands(commands, createAssistantHandlers({ launch: (launch, caller, rawInput) => launcher.fromCard(launch, caller, rawInput), organise: organiser.apply, ask: async () => ({ sent: false, reason: 'Off' }), focus: () => {}, audit: { list: input => audit.list(input), undo: id => organiser.undo(id) }, registry, tree, lifecycle, preferences: trusted, events: assistantEvents, reads }));
  commands.setAssistantCalls(assistantCalls({ registry, tree, audit, log: (_command, error) => { errors.push(error); } }));
  const assistantCaller = { kind: 'mcp', sessionId: 'assistant-session', folderId: assistantFolder.id, toolSet: 'assistant' } as const;
  const handover = () => buildHandover({ digest: assistantEvents.digest(), proposals: [], rules: [], activity: audit.handoverRows(), folderId: assistantFolder.id, preferences: trusted.answer(preferences.id) });
  return { estimate, events: assistantEvents, audit, organiser, launcher, startResult, messages, world, prior, as, failures, registry, trusted, noticeTexts, errors, lifecycle, reads, assistantCaller, handover, db, tree, inbox, sqlInbox, tasks, starts, sessions, commands, files, notes, broker, access, starter, directories, facts, channels, labels, tabUrls, agent, folder, taskFolders, assistantFolder, assistantLeaf, preferences, sealed, dueTask, call,
    dispose() { assistantEvents.end(); views.dispose(); messages.dispose(); access.dispose(); broker.dispose(); notes.dispose(); inbox.dispose(); sqlInbox.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
