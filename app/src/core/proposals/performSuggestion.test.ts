import { afterEach, expect, it, vi } from 'vitest';
import { migrate, openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { ProposalStore } from './ProposalStore';
import { PROPOSALS_MODULE, proposalMigrations } from './proposalMigrations';
import { createSuggestionPerformer } from './performSuggestion';
import type { AssistantHandle } from '../assistant/types';
import type { SuggestionPayload } from './types';
const disposals: (() => void)[] = [];
afterEach(() => disposals.splice(0).forEach(fn => fn()));
function rig() {
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db); const inbox = new SqliteInboxService(db, tree);
  migrate(db, PROPOSALS_MODULE, proposalMigrations);
  let path = 'Work'; let mode = 'default' as 'default' | 'plan'; let session = 'assistant'; let enabled = true; let available = true;
  const organise = vi.fn<AssistantHandle['organise']>(() => ({ status: 'done', results: [{ op: 0, nodeId: 'made', auditId: 'audit' }] }));
  const launch = vi.fn<AssistantHandle['launch']>(async () => ({ status: 'started', folderId: 'task', sessionId: 'task-session', auditId: 'audit' }));
  const handle: AssistantHandle = { present: () => enabled ? { caller: { kind: 'mcp', toolSet: 'assistant', sessionId: session, folderId: 'assistant-folder' }, mode } : undefined,
    organise, launch, folderPath: () => path, takesFolder: () => available, knownRef: () => ({ refHash: 'ref_hidden' }), readerSettings: () => ({ model: 'haiku', dailyUsd: 1 }), overBudget: () => false, launchDenied: () => false };
  const store = new ProposalStore({ db, inbox, emit: () => {}, now: () => new Date(), timers: { setTimeout: () => 0, clearTimeout: () => {} }, log: () => {} });
  store.register('suggestion', createSuggestionPerformer(handle));
  disposals.push(() => { store.dispose(); inbox.dispose(); db.close(); });
  const payload: SuggestionPayload = { runId: 'r', readFrom: 'tab', parentId: 'parent', launch: { source: 'ABC-12', site: 'work.atlassian.net' }, taskTitle: 'Quoted task' };
  const create = (p = payload) => store.create('suggestion', 'assistant', p, null);
  const approve = (id: string) => store.decide(id, { kind: 'approve', revision: store.list()[0]!.revision });
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return { store, handle, organise, launch, payload, create, approve, settle, path: (value: string) => { path = value; }, mode: () => { mode = 'plan'; }, session: () => { session = 'next-assistant'; }, off: () => { enabled = false; }, unavailable: () => { available = false; } };
}
it.each(['rename', 'move', 'remove', 'mode'])('skips a card changed by %s', async change => {
  const r = rig(); const { proposalId } = await r.create();
  if (change === 'mode') r.mode(); else r.path(change);
  r.approve(proposalId); await r.settle();
  expect(r.store.list()[0], 'changed card skipped').toMatchObject({ state: 'skipped', code: 'changed_after_card' });
  expect(r.launch, 'changed card starts nothing').not.toHaveBeenCalled();
});
it('shows the Jira site and runs through the present assistant with external titles', async () => {
  const r = rig(); const { proposalId } = await r.create();
  expect(r.store.list()[0]?.preview.facts, 'Jira source names its site').toContainEqual({ label: 'Source', value: 'Jira issue ABC-12 on work.atlassian.net' });
  r.approve(proposalId); await r.settle();
  expect(r.launch.mock.calls[0]?.[1], 'assistant caller launches').toMatchObject({ kind: 'mcp', toolSet: 'assistant', sessionId: 'assistant' });
  expect(r.organise.mock.calls[0]?.[2], 'reader title remains external').toBe('external');
  expect(r.store.list()[0]?.state, 'unchanged card performs').toBe('performed');
});
it.each(['path', 'mode', 'session'])('rechecks %s during a launch wait', async change => {
  const r = rig(); let resume!: () => void;
  r.launch.mockImplementation(async (_input, _caller, unchanged) => { await new Promise<void>(resolve => { resume = resolve; }); return (!unchanged || unchanged()) ? { status: 'started', folderId: 'task', auditId: 'a' } : { status: 'failed', code: 'not_approved', message: 'refused' }; });
  const { proposalId } = await r.create(); r.approve(proposalId); await r.settle();
  if (change === 'path') r.path('Moved'); else if (change === 'mode') r.mode(); else r.session();
  resume(); await r.settle();
  expect(r.store.list()[0]?.result, 'changed launch fails and skips rename').toEqual({ outcomes: [{ action: 'launch', outcome: 'failed', code: 'not_approved' }, { action: 'rename', outcome: 'skipped' }] });
  expect(r.organise, 'failed launch renames nothing').not.toHaveBeenCalled();
});
it('reads the new session for the title after launch', async () => {
  const r = rig(); r.launch.mockImplementation(async () => { r.session(); return { status: 'started', folderId: 'task', auditId: 'a' }; });
  const { proposalId } = await r.create(); r.approve(proposalId); await r.settle();
  expect(r.organise.mock.calls[0]?.[1].sessionId, 'rename uses present session').toBe('next-assistant');
});
it('permits a top level folder and warns for an unavailable named parent', async () => {
  const r = rig(); r.unavailable();
  const { proposalId } = await r.create({ runId: 'r', readFrom: 'tab', parentId: null, newFolderTitle: 'Reader words' });
  expect(r.store.list()[0]?.preview.facts.some(f => f.label === 'Attention'), 'top level has no refusal').toBe(false);
  r.approve(proposalId); await r.settle(); expect(r.organise, 'top level folder created').toHaveBeenCalled();
  await r.create(); expect(r.store.list()[0]?.preview.facts[0]?.label, 'named unavailable parent warns first').toBe('Attention');
});
it('skips when the assistant is off and refuses creation without a session', async () => {
  const r = rig(); const { proposalId } = await r.create(); r.off(); r.approve(proposalId); await r.settle();
  expect(r.store.list()[0], 'off approval skips').toMatchObject({ state: 'skipped', code: 'assistant_off' });
  await expect(r.create(), 'off creation refused').rejects.toMatchObject({ code: 'refused' });
});
it('records launch denial without renaming and preserves earlier folder work', async () => {
  const r = rig(); r.launch.mockResolvedValue({ status: 'failed', code: 'not_approved', message: 'denied' });
  const { proposalId } = await r.create({ ...r.payload, newFolderTitle: 'Quoted folder' }); r.approve(proposalId); await r.settle();
  expect(r.store.list()[0]?.result, 'denial retains folder and skips title').toEqual({ outcomes: [{ action: 'create_folder', outcome: 'done', nodeId: 'made' }, { action: 'launch', outcome: 'failed', code: 'not_approved' }, { action: 'rename', outcome: 'skipped' }] });
  expect(r.organise, 'rename never runs after denial').toHaveBeenCalledTimes(1);
});
it('starts the first action synchronously and records organise command errors', async () => {
  const r = rig(); const performer = createSuggestionPerformer(r.handle); const save = vi.fn();
  const running = performer.perform({ runId: 'r', readFrom: 'tab', parentId: null, newFolderTitle: 'Quoted' }, undefined, save);
  expect(r.organise, 'first action runs in calling tick').toHaveBeenCalledTimes(1); await running;
});

import { taintRig } from '../assistant/testing/taint';
import { createAssistantLaunch, folderPath } from '../assistant/launch';
import { CommandRegistry } from '../commands/CommandRegistry';
import { TaskStartService } from '../tasks/TaskStartService';
import { taskStartInputSchema } from '../tasks/types';
import { DEFAULT_TIERS } from '../swarm/tiers';
it.each(['rename', 'move', 'mode', 'deny'])('refuses real task creation after %s during the source read', async change => {
  const r = await taintRig();
  const commands = new CommandRegistry();
  let release!: () => void; let entered!: () => void; let deny = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  await r.sessions.create({ id: r.assistantCaller.sessionId, folderId: r.assistantFolder.id, cwd: r.sessions.get(r.agent.sessionId)!.cwd });
  const parent = r.tree.createFolder({ title: 'Target', titleSource: 'user' });
  const starter = new TaskStartService({ tree: r.tree, commands: r.commands, sessions: r.sessions, inbox: r.inbox, directories: r.directories, store: r.starts,
    sourceDir: () => r.sessions.get(r.agent.sessionId)!.cwd, emit: () => {}, agentCap: 50, browser: { openTab: async () => ({ leafId: 'tab' }) },
    reader: { read: async source => { entered(); await gate; return { ...source, url: '', title: 'Source title', author: 'author', state: 'open', headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }; } },
  });
  commands.register({ id: 'task_start', title: 'Start', description: 'Start a task', input: taskStartInputSchema, ui: {}, mcp: true, run: (input, ctx) => starter.start(input, ctx.caller) });
  const launcher = createAssistantLaunch({ registry: r.registry, commands, tree: r.tree, folders: { task: () => false, swarm: () => undefined, setup: () => undefined }, sessions: r.sessions,
    approvals: { takeCardApproval: () => false }, audit: r.audit, launchClass: () => deny ? 'deny' : 'approve', repositories: () => [], tiers: () => DEFAULT_TIERS, facts: () => r.facts, log: () => {} });
  const handle = { present: () => ({ caller: r.assistantCaller, mode: r.sessions.get(r.assistantCaller.sessionId)!.permissionMode }), organise: r.organiser.apply, launch: launcher.launch,
    folderPath: (id: string | null) => folderPath(r.tree, r.facts, id), takesFolder: () => true } as unknown as AssistantHandle;
  migrate(r.db, PROPOSALS_MODULE, proposalMigrations);
  const store = new ProposalStore({ db: r.db, inbox: r.sqlInbox, emit: () => {}, now: () => new Date(), timers: { setTimeout: () => 0, clearTimeout: () => {} }, log: () => {} });
  store.register('suggestion', createSuggestionPerformer(handle));
  try {
    const { proposalId } = await store.create('suggestion', 'assistant', { runId: 'run', readFrom: 'pull-request', parentId: parent.id, launch: { source: 'sample/repo#1' } }, r.assistantFolder.id);
    store.decide(proposalId, { kind: 'approve', revision: store.list()[0]!.revision });
    await Promise.race([reading, store.waitForEnd(proposalId, 30, undefined).then(() => { throw new Error('The task ended before reading its source.'); })]);
    if (change === 'rename') r.tree.rename(parent.id, 'Changed', 'user');
    else if (change === 'move') r.tree.move(parent.id, { parentId: r.folder.id });
    else if (change === 'mode') r.sessions.setPermissionMode(r.assistantCaller.sessionId, 'plan');
    else deny = true;
    release(); const ended = await store.waitForEnd(proposalId, 30, undefined);
    expect(ended?.result, 'last check refuses changed launch').toEqual({ outcomes: [{ action: 'launch', outcome: 'failed', code: 'not_approved' }] });
    expect(r.tree.children(parent.id), 'refused start creates no task folder').toEqual([]);
  } finally { release(); store.dispose(); r.dispose(); }
});
import { CommandError } from '../commands/types';
it('records organise errors and skips later actions without exposing error text', async () => {
  const r = rig(); r.organise.mockImplementation(() => { throw new CommandError('refused', 'Private text'); });
  const { proposalId } = await r.create({ ...r.payload, newFolderTitle: 'Quoted' }); r.approve(proposalId); await r.settle();
  expect(r.store.list()[0]?.result, 'organise failure has only code and skipped successors').toEqual({ outcomes: [{ action: 'create_folder', outcome: 'failed', code: 'refused' }, { action: 'launch', outcome: 'skipped' }, { action: 'rename', outcome: 'skipped' }] });
  expect(r.launch, 'failed folder prevents launch').not.toHaveBeenCalled();
});
it('reads assistant availability before each action', async () => {
  const r = rig(); r.organise.mockImplementation(() => { r.off(); return { status: 'done', results: [{ op: 0, nodeId: 'made', auditId: 'a' }] }; });
  const { proposalId } = await r.create({ ...r.payload, newFolderTitle: 'Quoted' }); r.approve(proposalId); await r.settle();
  expect(r.store.list()[0]?.result, 'assistant off fails next action').toEqual({ outcomes: [{ action: 'create_folder', outcome: 'done', nodeId: 'made' }, { action: 'launch', outcome: 'failed', code: 'assistant_off' }, { action: 'rename', outcome: 'skipped' }] });
});
it('accepts an unchanged card after an hour', async () => {
  const r = rig(); const { proposalId } = await r.create(); vi.useFakeTimers(); vi.setSystemTime(new Date(Date.now() + 3_600_000));
  try { r.approve(proposalId); await r.settle(); expect(r.store.list()[0]?.state, 'elapsed time does not change preview').toBe('performed'); } finally { vi.useRealTimers(); }
});

it.each(['move', 'mode', 'deny'])('refuses real task creation after %s during worktree creation', async change => {
  const r = await taintRig();
  const commands = new CommandRegistry();
  let release!: () => void; let entered!: () => void; let deny = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  await r.sessions.create({ id: r.assistantCaller.sessionId, folderId: r.assistantFolder.id, cwd: r.sessions.get(r.agent.sessionId)!.cwd });
  const parent = r.tree.createFolder({ title: 'Target', titleSource: 'user' });
  vi.mocked(r.directories.createWorktree).mockImplementation(async () => { entered(); await gate; return { path: '/worktree', branch: 'task', base: 'main' }; });
  const starter = new TaskStartService({ tree: r.tree, commands: r.commands, sessions: r.sessions, inbox: r.inbox, directories: r.directories, store: r.starts,
    sourceDir: () => r.sessions.get(r.agent.sessionId)!.cwd, emit: () => {}, agentCap: 50, browser: { openTab: async () => ({ leafId: 'tab' }) },
    reader: { read: async source => { return { ...source, url: '', title: 'Source title', author: 'author', state: 'open', headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }; } },
  });
  commands.register({ id: 'task_start', title: 'Start', description: 'Start a task', input: taskStartInputSchema, ui: {}, mcp: true, run: (input, ctx) => starter.start(input, ctx.caller) });
  const launcher = createAssistantLaunch({ registry: r.registry, commands, tree: r.tree, folders: { task: () => false, swarm: () => undefined, setup: () => undefined }, sessions: r.sessions,
    approvals: { takeCardApproval: () => false }, audit: r.audit, launchClass: () => deny ? 'deny' : 'approve', repositories: () => [], tiers: () => DEFAULT_TIERS, facts: () => r.facts, log: () => {} });
  const handle = { present: () => ({ caller: r.assistantCaller, mode: r.sessions.get(r.assistantCaller.sessionId)!.permissionMode }), organise: r.organiser.apply, launch: launcher.launch,
    folderPath: (id: string | null) => folderPath(r.tree, r.facts, id), takesFolder: () => true } as unknown as AssistantHandle;
  migrate(r.db, PROPOSALS_MODULE, proposalMigrations);
  const store = new ProposalStore({ db: r.db, inbox: r.sqlInbox, emit: () => {}, now: () => new Date(), timers: { setTimeout: () => 0, clearTimeout: () => {} }, log: () => {} });
  store.register('suggestion', createSuggestionPerformer(handle));
  try {
    const { proposalId } = await store.create('suggestion', 'assistant', { runId: 'run', readFrom: 'pull-request', parentId: parent.id, launch: { source: 'sample/repo#1' } }, r.assistantFolder.id);
    store.decide(proposalId, { kind: 'approve', revision: store.list()[0]!.revision });
    await Promise.race([reading, store.waitForEnd(proposalId, 30, undefined).then(() => { throw new Error('The task ended before reading its source.'); })]);
    if (change === 'move') r.tree.move(parent.id, { parentId: r.folder.id });
    else if (change === 'mode') r.sessions.setPermissionMode(r.assistantCaller.sessionId, 'plan');
    else deny = true;
    release(); const ended = await store.waitForEnd(proposalId, 30, undefined);
    expect(ended?.result, 'last check refuses changed launch').toEqual({ outcomes: [{ action: 'launch', outcome: 'failed', code: 'not_approved' }] });
    expect(r.directories.removeWorktree, 'failed start removes its working copy').toHaveBeenCalled();
    expect(r.tree.children(parent.id), 'refused start creates no task folder').toEqual([]);
  } finally { release(); store.dispose(); r.dispose(); }
});
