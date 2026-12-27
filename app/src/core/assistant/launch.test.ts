import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CommandRegistry } from '../commands/CommandRegistry';
import { CommandError, type Caller } from '../commands/types';
import { InMemoryHookEndpoint } from '../hooks/InMemoryHookEndpoint';
import { HeldApprovalBroker } from '../hooks/approvals/HeldApprovalBroker';
import { approvalPort } from '../hooks/approvals/approvalPort';
import { cardRevisionOf } from '../hooks/approvals/heldItem';
import { TerminalDialogReminders } from '../hooks/approvals/terminalDialogReminder';
import { HookItemMapper } from '../inbox/HookItemMapper';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import type { OutwardMode } from '../permissions/types';
import type { PermissionMode, SessionInfo } from '../session/types';
import { openStore } from '../store';
import { DEFAULT_TIERS } from '../swarm/tiers';
import type { GitWorkingDirectoryManager } from '../tasks/GitWorkingDirectoryManager';
import { TaskStartService } from '../tasks/TaskStartService';
import { TaskStartStore } from '../tasks/TaskStartStore';
import { TaskStartError, type TaskStartInput } from '../tasks/types';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteAuditStore } from './auditStore';
import { createAssistantLaunch, folderPath, launchFailureOf, launchReason, LAUNCH_FAILURE_TEXT, ASSISTANT_LAUNCH_TOOL, UNREADABLE_LAUNCH } from './launch';
import type { ProjectionFacts } from './projection';
import { AssistantRegistry } from './registry';
import { assistantLaunchInputSchema } from './schemas';
import type { AssistantLaunchInput } from './types';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); vi.useRealTimers(); });
const facts: ProjectionFacts = { now: new Date(), session: () => undefined, openItems: () => ({ approval: 0, input: 0 }), startedByAssistant: () => false, task: () => undefined, labels: () => [], tabUrl: () => undefined, isProject: () => false, userReferences: [] };
const parse = (launch: unknown) => assistantLaunchInputSchema.parse({ launch }).launch;
function rig() {
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db);
  const home = tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
  const folder = tree.createFolder({ title: 'Work', titleSource: 'user' });
  const registry = new AssistantRegistry({ db, tree }); registry.begin('assistant', home.id);
  const audit = new SqliteAuditStore(db); const inbox = new InMemoryInboxService(tree);
  const settings = { mode: 'default' as PermissionMode, class: 'approve' as OutwardMode, tiers: DEFAULT_TIERS, facts, setup: undefined as string | undefined, task: undefined as string | undefined, swarm: undefined as string | undefined };
  const sessions = { get: (id: string) => ({ id, folderId: home.id, permissionMode: settings.mode, launchPath: 'pty' } as SessionInfo) };
  const endpoint = new InMemoryHookEndpoint(); const token = endpoint.grant('assistant').token;
  const broker = new HeldApprovalBroker({ endpoint, waitMinutes: () => 1 }); endpoint.addContributor(broker);
  const reminders = new TerminalDialogReminders({ inbox, tree, sessions }); broker.connect(approvalPort({ inbox, sessions, reminders }));
  const commands = new CommandRegistry();
  const start = vi.fn((_input: unknown, _caller: Caller) => ({ folderId: 'made', sessionId: 'session', leafId: 'leaf', swarmId: 'swarm', title: 'untrusted-marker', path: 'untrusted-marker', branch: 'untrusted-marker' }));
  const offStarts: (() => void)[] = [];
  for (const id of ['task_start', 'swarm_start']) offStarts.push(commands.register({ id, title: id, description: id, input: z.unknown(), ui: false, mcp: true, run: (input, ctx) => start(input, ctx.caller) }));
  const log = vi.fn();
  const deps = { registry, commands, tree, sessions, approvals: broker, audit, folders: { setup: () => settings.setup, task: (id: string) => settings.task === id, swarm: (id: string) => settings.swarm === id ? 'ended' as const : undefined }, launchClass: () => settings.class, repositories: () => ['/known'], tiers: () => settings.tiers, facts: () => settings.facts, log };
  const launcher = createAssistantLaunch(deps);
  const mapper = new HookItemMapper({ inbox, tree, sessions, now: () => new Date(), isInView: () => false, notifyNow: () => {}, approvals: broker, appLine: launcher.reason });
  endpoint.subscribe(req => mapper.handle(req.sessionId, req.event, req.payload));
  const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: 'assistant', folderId: home.id } as const;
  const task = { kind: 'task', source: 'Write tests', parentFolderId: folder.id } as const;
  const swarm = { kind: 'swarm', parentFolderId: folder.id, definition: { version: 1, goal: 'Build it', budget: { usdTotal: 7 }, agents: [{ name: 'worker', prompt: 'Do it', workspace: 'scratch' }] } };
  const open = () => inbox.list({ kinds: ['approval'], states: ['new', 'seen', 'snoozed'] });
  const post = async (raw: unknown) => {
    const before = open().map(item => item.id);
    const reply = endpoint.receive({ sessionId: caller.sessionId, token, body: JSON.stringify({ session_id: caller.sessionId, hook_event_name: 'PermissionRequest', tool_name: ASSISTANT_LAUNCH_TOOL, tool_input: raw }) });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const item = open().find(({ id }) => !before.includes(id))!;
    return { item, reply };
  };
  const approve = async (raw: unknown) => { const { item, reply } = await post(raw); broker.answer(item.id, { behavior: 'allow' }, cardRevisionOf(item.payload)); await reply; return item; };
  const from = (raw: { launch: unknown }) => launcher.fromCard(parse(raw.launch), caller, raw);
  cleanups.push(() => { broker.dispose(); inbox.dispose(); db.close(); });
  return { offStarts, db, tree, home, folder, registry, audit, inbox, settings, endpoint, broker, commands, start, log, deps, launcher, caller, task, swarm, post, approve, from };
}

it.each(['task', 'swarm'] as const)('starts %s with the derived caller and returns only ids', async kind => {
  const r = rig(); const raw = { launch: r[kind] }; await r.approve(raw);
  r.start.mockImplementation((input, caller) => {
    expect(r.audit.list({ limit: 1 })[0]?.outcome, 'row exists before start').toBe('pending');
    expect(caller, 'start uses chosen scope and assistant identity').toEqual({ ...r.caller, folderId: r.folder.id, startRefusal: expect.any(Function) });
    expect(input, 'kind is absent').not.toHaveProperty('kind'); expect(input, 'bypass confirmation is absent').not.toHaveProperty('confirmBypassPermissions');
    return { folderId: 'made', sessionId: 'session', leafId: 'leaf', swarmId: 'swarm', title: 'untrusted-marker', path: 'untrusted-marker', branch: 'untrusted-marker' };
  });
  expect(await r.from(raw), 'answer contains ids only').toEqual({ status: 'started', folderId: 'made', ...(kind === 'task' ? { sessionId: 'session', leafId: 'leaf' } : { swarmId: 'swarm' }), auditId: expect.any(String) });
  expect(r.audit.list({ limit: 1 })[0]?.outcome, 'successful row').toBe('ok');
  expect(await r.from(raw), 'approval can be used once').toMatchObject({ code: 'not_approved' });
});
it('matches the raw instruction with surrounding spaces', async () => { const r = rig(); const raw = { launch: { ...r.task, source: 'AB-2', instruction: '  write it  ' } }; await r.approve(raw); expect(await r.from(raw), 'raw input survives schema trimming').toMatchObject({ status: 'started' }); });
it('gives two equal held calls one approval for each click', async () => { const r = rig(); const raw = { launch: r.task }; const cards = [await r.post(raw), await r.post(raw)]; for (const [index, { item, reply }] of cards.entries()) { r.broker.answer(item.id, { behavior: 'allow' }, cardRevisionOf(item.payload)); await reply; const answers = [await r.from(raw), await r.from(raw)]; expect(answers.map(a => a.status), 'one start per click').toEqual(['started', 'failed']); expect(r.start, 'one start for each allowed card').toHaveBeenCalledTimes(index + 1); } });
it.each(['rename', 'mode', 'tier', 'input'] as const)('refuses an approval after %s changes', async change => {
  const r = rig(); const raw = { launch: change === 'tier' ? r.swarm : r.task }; await r.approve(raw);
  if (change === 'rename') r.tree.rename(r.folder.id, 'Other', 'user');
  if (change === 'mode') r.settings.mode = 'plan';
  if (change === 'tier') r.settings.tiers = { ...DEFAULT_TIERS, mid: { model: 'sonnet', effort: 'low' } };
  const next = change === 'input' ? { launch: { ...r.task, source: 'Different' } } : raw;
  expect(await r.from(next), 'changed approval refuses').toMatchObject({ code: 'not_approved' }); expect(r.start, 'no start').not.toHaveBeenCalled();
});
it('accepts a name restored before the call', async () => { const r = rig(); const raw = { launch: r.task }; await r.approve(raw); r.tree.rename(r.folder.id, 'Other', 'user'); r.tree.rename(r.folder.id, 'Work', 'user'); expect(await r.from(raw), 'same card facts').toMatchObject({ status: 'started' }); });
it('starts nothing for a click on a card whose facts changed after it was posted', async () => {
  const r = rig(); const raw = { launch: r.task }; const a = await r.post(raw); const revision = cardRevisionOf(a.item.payload); r.tree.rename(r.folder.id, 'Other', 'user'); const b = await r.post(raw);
  expect(() => r.broker.answer(b.item.id, { behavior: 'allow' }, revision), 'the revision of another card').toThrow(expect.objectContaining({ code: 'superseded' })); expect(r.broker.get(b.item.id)?.state, 'request remains waiting').toBe('waiting');
  r.broker.answer(a.item.id, { behavior: 'allow' }, revision); await a.reply; expect(await r.from(raw), 'the card shows other facts than the launch').toMatchObject({ code: 'not_approved' });
  r.broker.answer(b.item.id, { behavior: 'allow' }, cardRevisionOf(b.item.payload)); await b.reply; expect(await r.from(raw), 'fresh click starts').toMatchObject({ status: 'started' });
});
it('does not transfer an old approval to a newly posted card', async () => { const r = rig(); const raw = { launch: r.task }; await r.approve(raw); r.tree.rename(r.folder.id, 'Other', 'user'); const next = await r.post(raw); expect(await r.from(raw), 'old approval refuses').toMatchObject({ code: 'not_approved' }); r.broker.answer(next.item.id, { behavior: 'allow' }, cardRevisionOf(next.item.payload)); await next.reply; expect(await r.from(raw), 'new approval starts').toMatchObject({ status: 'started' }); });
it.each(['allow', 'notify', 'draft', 'approve', 'deny'] as const)('reads class %s at the call', async mode => { const r = rig(); r.settings.class = mode; expect(await r.from({ launch: r.task }), 'class decides whether approval is needed').toMatchObject(mode === 'allow' || mode === 'notify' ? { status: 'started' } : { code: 'not_approved' }); });
it('reads a changed class and denies even an approved card', async () => { const r = rig(); r.settings.class = 'allow'; expect(await r.from({ launch: r.task }), 'allow starts').toMatchObject({ status: 'started' }); r.settings.class = 'approve'; expect(await r.from({ launch: r.task }), 'new class requires card').toMatchObject({ code: 'not_approved' }); await r.approve({ launch: r.task }); r.settings.class = 'deny'; expect(await r.from({ launch: r.task }), 'deny refuses approval').toMatchObject({ code: 'not_approved' }); });
it.each(['terminal', 'expiry'])('never grants approval through %s', async mode => { vi.useFakeTimers(); const r = rig(); const raw = { launch: r.task }; const pending = await r.post(raw); if (mode === 'expiry') await vi.advanceTimersByTimeAsync(60_000); else r.broker.dispose(); await pending.reply; expect(await r.from(raw), 'terminal decisions grant nothing').toMatchObject({ code: 'not_approved' }); expect(r.start, 'nothing starts').not.toHaveBeenCalled(); });
it('refuses an approved unreadable card', async () => { const r = rig(); r.deps.facts = () => { throw new Error('untrusted-marker'); }; const raw = { launch: r.task }; expect(r.launcher.reason('assistant', ASSISTANT_LAUNCH_TOOL, raw), 'facts failure is unreadable').toEqual(UNREADABLE_LAUNCH); await r.approve(raw); expect(await r.from(raw), 'unreadable cannot start').toMatchObject({ code: 'not_approved' }); expect(r.start, 'no invocation').not.toHaveBeenCalled(); });

it.each([
  [{ permissionMode: 'bypassPermissions', repoPath: '/unknown' }, 'bypass_refused'],
  [{ permissionMode: 'auto', repoPath: '/unknown' }, 'mode_above_cap'],
  [{ repoPath: '/unknown' }, 'unknown_repository'],
] as const)('prechecks %j before any start', async (extra, code) => { const r = rig(); expect(await r.launcher.launch(parse({ ...r.task, ...extra }), r.caller), 'precheck code').toMatchObject({ code }); expect(r.start, 'no start').not.toHaveBeenCalled(); expect(r.audit.list({ limit: 1 })[0]?.outcome, 'refusal row').toBe('refused'); });
it.each(['unknown', 'leaf', 'assistant', 'setup', 'task', 'swarm', 'nested'] as const)('refuses parent %s', async kind => { const r = rig(); let id = r.folder.id; if (kind === 'unknown') id = 'missing'; if (kind === 'leaf') id = r.tree.createLeaf({ title: 'Leaf', titleSource: 'user', parentId: null, surfaceType: 'note', surfaceId: 'note' }).id; if (kind === 'assistant') id = r.home.id; if (kind === 'setup' || kind === 'task' || kind === 'swarm') r.settings[kind] = id; if (kind === 'nested') { r.settings.task = id; id = r.tree.createFolder({ title: 'Nested', titleSource: 'user', parentId: id }).id; } for (const launch of [r.task, r.swarm]) expect(await r.launcher.launch(parse({ ...launch, parentFolderId: id }), r.caller), 'protected parent refuses both kinds').toMatchObject({ code: 'parent_refused' }); expect(r.start, 'no start').not.toHaveBeenCalled(); });
it('uses the stored mode when omitted, and applies task checks only to tasks', async () => { const r = rig(); r.settings.mode = 'plan'; expect(await r.launcher.launch(parse(r.task), r.caller), 'omitted mode passes').toMatchObject({ status: 'started' }); expect(await r.launcher.launch(parse({ ...r.task, permissionMode: 'default' }), r.caller), 'explicit default exceeds plan').toMatchObject({ code: 'mode_above_cap' }); expect(await r.launcher.launch(parse({ ...r.swarm, definition: { ...r.swarm.definition, permissionMode: 'auto', repository: { path: '/unknown' } } }), r.caller), 'swarm performs its own checks').toMatchObject({ status: 'started' }); });
it('allows a user folder holding a moved setup leaf', async () => { const r = rig(); r.settings.setup = r.tree.createFolder({ title: 'Setup', titleSource: 'app' }).id; r.tree.createLeaf({ title: 'Step', titleSource: 'app', parentId: r.folder.id, surfaceType: 'profile-setup', surfaceId: 'step' }); expect(await r.launcher.launch(parse(r.task), r.caller), 'step does not own its parent').toMatchObject({ status: 'started' }); });

it.each([['invalid_source', 'invalid_source'], ['gh_failed', 'source_unreadable'], ['gh_not_signed_in', 'gh_not_signed_in'], ['no_repository', 'no_repository'], ['git_failed', 'worktree_failed'], ['at_cap', 'agent_cap'], ['not_allowed', 'session_failed'], ['unknown', 'internal']] as const)('maps task error %s without exposing its text', async (code, expected) => { const r = rig(); r.start.mockImplementation(() => { throw new CommandError('failed', 'untrusted-marker', { code }); }); const result = await r.launcher.launch(parse(r.task), r.caller); expect(result, 'fixed failure text').toMatchObject({ code: expected, message: LAUNCH_FAILURE_TEXT[expected] }); expect(JSON.stringify([result, r.audit.list({ limit: 1 }), r.audit.handoverRows()]), 'error text stays out of answers and rows').not.toContain('untrusted-marker'); expect(r.log.mock.calls[0]?.[1], 'log retains original text').toEqual(new Error('untrusted-marker')); });
it.each([undefined, 'text', null, { code: 4 }])('maps invalid details %j and swarm failures', details => { expect(launchFailureOf('task', { code: 'failed', details }), 'unknown task details').toBe('internal'); expect(launchFailureOf('swarm', { code: 'failed', details }), 'swarm failure is fixed').toBe('swarm_refused'); });
it('records swarm failures and thrown starts', async () => { const r = rig(); r.start.mockImplementation(() => { throw new Error('untrusted-marker'); }); expect(await r.launcher.launch(parse(r.swarm), r.caller), 'swarm errors are fixed').toMatchObject({ code: 'swarm_refused' }); vi.spyOn(r.commands, 'invoke').mockRejectedValue(new Error('untrusted-marker')); expect(await r.launcher.launch(parse(r.task), r.caller), 'thrown call is internal').toMatchObject({ code: 'internal' }); expect(r.audit.list({ limit: 1 })[0]?.outcome, 'failure recorded').toBe('failed'); });
it('starts nothing when begin fails', async () => { const r = rig(); vi.spyOn(r.audit, 'begin').mockImplementation(() => { throw new Error('disk'); }); expect(await r.launcher.launch(parse(r.task), r.caller), 'no audit id without row').toEqual({ status: 'failed', code: 'internal', message: LAUNCH_FAILURE_TEXT.internal }); expect(r.start, 'no unaudited start').not.toHaveBeenCalled(); });
it('refuses former sessions with a row, and other callers without one', async () => { const r = rig(); for (const caller of [{ kind: 'ui' }, { ...r.caller, toolSet: 'default' }] as const) expect(() => r.launcher.fromCard(parse(r.task), caller, { launch: r.task }), 'caller must be assistant').toThrow(expect.objectContaining({ code: 'refused' })); expect(r.audit.list({ limit: 20 }), 'foreign callers write no row').toEqual([]); r.registry.clear('assistant'); expect(await r.from({ launch: r.task }), 'former assistant is off').toMatchObject({ code: 'assistant_off' }); expect(r.audit.list({ limit: 1 })[0]?.outcome, 'former session refusal is recorded').toBe('refused'); });

it('keeps task facts and long quotes whole on the app card', async () => {
  const r = rig(); const prompt = 'x'.repeat(20_000); const raw = { launch: { ...r.task, source: prompt } }; const item = await r.approve(raw);
  expect(item, 'app owns card text').toMatchObject({ textAuthor: 'app', message: 'Start a task in Work' }); expect(item.details, 'no input details').toBeUndefined();
  expect(item.payload, 'raw input is stored separately from app facts').toMatchObject({ toolInput: raw, appLine: { quotes: [{ label: 'Written by the assistant: the prompt', text: prompt }], facts: expect.arrayContaining([{ label: 'Length', value: 'The task may not receive the end of this text' }]) } });
  const instruction = 'y'.repeat(4000);
  const card = launchReason(parse({ ...r.task, source: 'acme/repo#42', instruction, base: 'main' }), { folder: 'Work', mode: 'plan', tiers: DEFAULT_TIERS });
  expect(card.quotes, 'long instruction is whole').toEqual([{ label: 'Written by the assistant: the instruction', text: instruction }]);
  expect(card.facts, 'pull request facts').toEqual([{ label: 'Folder', value: 'Work' }, { label: 'Source', value: 'Pull request acme/repo#42' }, { label: 'Mode', value: 'plan' }, { label: 'Repository', value: 'The app looks for a local repository of acme/repo' }, { label: 'Base', value: '"main", which this task does not use' }, { label: 'Length', value: 'The task may not receive the end of this text' }]);
});
it.each([
  ['AB-2', undefined, 'Jira issue AB-2', 'The default for a Jira issue'],
  ['https://site.atlassian.net/browse/AB-2', ' ', 'Jira issue AB-2 on site.atlassian.net', 'The default for a Jira issue'],
  ['acme/repo#2', '', 'Pull request acme/repo#2', 'The default for a pull request'],
  ['a prompt', 'ignored', 'A prompt that the assistant wrote', 'Left out, since the source is a prompt'],
] as const)('describes task source %s', (source, instruction, expected, guidance) => {
  const card = launchReason(parse({ kind: 'task', source, instruction, parentFolderId: 'target', repoPath: '/repo', base: 'main', permissionMode: 'plan' }), { folder: 'Work', mode: 'auto', tiers: DEFAULT_TIERS, refusal: 'unknown_repository' });
  expect(card.facts, 'source and instruction facts').toEqual(expect.arrayContaining([{ label: 'Attention', value: `The app will not start this. ${LAUNCH_FAILURE_TEXT.unknown_repository}` }, { label: 'Source', value: expected }, { label: 'Instruction', value: guidance }, { label: 'Mode', value: 'plan' }, { label: 'Repository', value: '/repo' }]));
});
it('shows empty repository and unused base for a prompt', () => { const card = launchReason(parse({ kind: 'task', source: 'prompt', parentFolderId: 'target', base: 'main' }), { folder: 'Work', mode: 'default', tiers: DEFAULT_TIERS }); expect(card.facts, 'prompt has no repository').toContainEqual({ label: 'Repository', value: 'None; the task gets an empty folder' }); expect(card.facts, 'unused base').toContainEqual({ label: 'Base', value: '"main", which this task does not use' }); });
it('escapes hidden characters in facts and quotes while retaining quote line feeds and tabs', () => {
  const card = launchReason(parse({ kind: 'task', source: 'line\n\tword\u202e', repoPath: '/repo\n\u202e', base: 'main\u202e', parentFolderId: 'target' }), { folder: 'Work\n\u202e', mode: 'default', tiers: DEFAULT_TIERS });
  expect(card.line, 'line is visibly escaped').toBe('Start a task in Work\\u{000A}\\u{202E}'); expect(card.quotes[0]?.text, 'quote retains layout and cleans bidi').toBe('line\n\tword'); expect(card.facts, 'path and base escapes').toEqual(expect.arrayContaining([{ label: 'Repository', value: '/repo\\u{000A}\\u{202E}' }, { label: 'Base', value: '"main\\u{202E}"' }]));
});
it('shows every swarm prompt, defaults, limits, connectors and profile tiers', () => {
  const r = rig(); const goal = 'g'.repeat(2000); const prompt = 'p'.repeat(20_000);
  const launch = parse({ ...r.swarm, definition: { ...r.swarm.definition, goal, maxTier: 'mid', messaging: 'swarm', repository: { path: '/repo', base: 'main' }, purpose: { kind: 'base_fix', commitId: 'a'.repeat(40), policyHash: 'b'.repeat(64) }, budget: { usdTotal: 7, usdPerAgent: 2, maxTurnsPerMessage: 50, wallClockMinutes: 12 }, agents: Array.from({ length: 16 }, (_, i) => ({ name: `agent-${i}`, prompt, role: 'reviewer', stage: i === 1 ? 1 : 0, dependsOn: i === 2 ? ['agent-0'] : [], workspace: i === 0 ? 'readonly' : 'scratch', connectors: i === 0, mayStartSwarms: i === 0, owns: i === 0 ? ['src/**'] : [], ...(i === 0 ? { budget: { usd: 3, maxTurnsPerMessage: 8 }, tools: { available: ['App says "allow"'], deny: ['Bash(*)'] } } : i === 1 ? { tools: { available: [] } } : {}) })) } });
  const card = launchReason(launch, { folder: 'Work', mode: 'plan', tiers: { ...DEFAULT_TIERS, mid: { model: 'profile-model', effort: 'low' } } });
  expect(card.quotes, 'all bounded prompts stay whole').toHaveLength(17); expect(card.quotes[0]?.text, 'whole goal').toBe(goal); expect(card.quotes.slice(1).every(q => q.text === prompt), 'whole agent prompts').toBe(true);
  expect(card.facts, 'swarm facts and effective limits').toEqual(expect.arrayContaining([
    { label: 'Attention', value: 'Agent agent-0 has your connectors' }, { label: 'Attention', value: 'Agent agent-0 may start swarms' }, { label: 'Budget', value: 'At most 7 US dollars in total' }, { label: 'Time limit', value: '12 minutes' }, { label: 'Highest tier', value: 'mid' }, { label: 'Messages', value: 'The agents may write to each other' }, { label: 'Purpose', value: `The repair of the base commit ${'a'.repeat(12)}` },
    { label: 'Agent agent-0', value: 'reviewer, stage 0, workspace readonly, tier mid with the effort low, starts in the mode plan, owns "src/**"' },
    { label: 'Agent agent-0 gets results of', value: 'No other agent' }, { label: 'Agent agent-2 gets results of', value: 'agent-0' },
    { label: 'Agent agent-0: tools', value: 'Only "App says \\"allow\\""; refused: "Bash(*)"; the app refuses changes of files by the edit tools' },
    { label: 'Agent agent-1: tools', value: 'No tool of the CLI' }, { label: 'Agent agent-2: tools', value: 'The default tools of the CLI, its shell and file tools among them' },
    { label: 'Agent agent-0: limits', value: 'At most 3 US dollars and 8 turns for each message' }, { label: 'Agent agent-2: limits', value: 'At most 2 US dollars and 50 turns for each message' },
  ]));
  expect(card.facts.find(f => f.label === 'Agent agent-1 gets results of')?.value.split(', '), 'stage receives lower-stage results').toHaveLength(15);
});
it.each(['continue', 'stop-dependents', 'stop-swarm'] as const)('describes swarm policy %s and defaults', failurePolicy => { const r = rig(); const card = launchReason(parse({ ...r.swarm, definition: { ...r.swarm.definition, failurePolicy } }), { folder: 'Work', mode: 'default', tiers: DEFAULT_TIERS }); expect(card.facts, 'failure policy').toContainEqual({ label: 'When an agent fails', value: { continue: 'The others go on', 'stop-dependents': 'The agents that depend on it do not start', 'stop-swarm': 'The swarm stops' }[failurePolicy] }); expect(card.facts, 'default per-agent budget').toContainEqual({ label: 'Agent worker: limits', value: 'At most 1 US dollars and 40 turns for each message' }); expect(card.facts.filter(f => f.label === 'Attention'), 'connectors absent by default').toEqual([]); });
it('returns unreadable text for invalid input and missing folders, and no card for other callers or tools', () => { const r = rig(); for (const raw of [{ marker: 'untrusted-marker' }, { launch: { ...r.task, parentFolderId: 'missing' } }]) expect(r.launcher.reason('assistant', ASSISTANT_LAUNCH_TOOL, raw), 'unreadable card contains no raw text').toEqual(UNREADABLE_LAUNCH); expect(r.launcher.reason('other', ASSISTANT_LAUNCH_TOOL, { launch: r.task }), 'other session').toBeUndefined(); expect(r.launcher.reason('assistant', 'Other', { launch: r.task }), 'other tool').toBeUndefined(); });
it('forms paths from trusted titles and descriptors of untrusted titles', () => {
  const r = rig(); let parentId: string | null = null;
  for (const titleSource of ['user', 'app', 'assistant'] as const) parentId = r.tree.createFolder({ title: `${titleSource} › title`, titleSource, parentId }).id;
  expect(folderPath(r.tree, facts, parentId), 'trusted names cannot forge path separators').toBe('user > title › app > title › assistant > title');
  for (const titleSource of ['agent', 'external', 'unknown'] as const) { const node = r.tree.createFolder({ title: 'untrusted-marker', titleSource }); expect(folderPath(r.tree, facts, node.id), 'untrusted title uses a descriptor').toBe(`Folder ${node.id.slice(0, 8)} (${titleSource === 'agent' ? 'named by an agent' : titleSource === 'external' ? 'named by a page or a file' : 'of unknown name'})`); }
  expect(folderPath(r.tree, facts, null), 'top level').toBe('the top level'); expect(folderPath(r.tree, facts, 'missing'), 'removed folder').toBe('a removed folder');
  const blank = r.tree.createFolder({ title: '\u200B', titleSource: 'user' }); expect(folderPath(r.tree, facts, blank.id), 'blank title uses descriptor').toContain('of unknown name');
  r.db.prepare('UPDATE tree_nodes SET parent_id = id WHERE id = ?').run(blank.id); expect(folderPath(r.tree, facts, blank.id), 'cycle stops after one node').toBe(`Folder ${blank.id.slice(0, 8)} (of unknown name)`);
});
it('accepts a card in draft mode and contains errors during prechecks', async () => {
  const r = rig(); r.settings.class = 'draft'; const raw = { launch: r.task }; await r.approve(raw);
  expect(await r.from(raw), 'draft card approval starts').toMatchObject({ status: 'started' });
  r.deps.repositories = () => { throw new Error('untrusted-marker'); };
  expect(await r.launcher.launch(parse({ ...r.task, repoPath: '/known' }), r.caller), 'precheck exceptions are fixed errors').toMatchObject({ code: 'internal', message: LAUNCH_FAILURE_TEXT.internal });
});
it('keeps task references out of the handover summary and permits known repositories', async () => {
  const r = rig();
  for (const source of ['untrusted-marker/repo#2', 'MARKER-2', 'untrusted-marker prompt']) {
    await r.launcher.launch(parse({ ...r.task, source, repoPath: '/known' }), r.caller);
    expect(r.audit.list({ limit: 1 })[0]?.summary, 'activity retains the reference or prompt descriptor').toContain(source.includes('#') ? 'untrusted-marker/repo#2' : source === 'MARKER-2' ? 'MARKER-2' : 'a prompt');
  }
  expect(JSON.stringify(r.audit.handoverRows()), 'handover contains only source enums and folder ids').not.toMatch(/untrusted-marker|MARKER/);
});

for (const kind of ['task', 'swarm'] as const) {
  it.each(['assistant_off', 'parent_refused', 'not_approved', 'deny'] as const)(`refuses ${kind} after its command waits: %s`, async code => {
    const r = rig(); const raw = { launch: r[kind] }; await r.approve(raw);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const created = vi.fn();
    r.offStarts.forEach(off => off());
    r.commands.register({ id: kind === 'task' ? 'task_start' : 'swarm_start', title: 'Start', description: 'Start', input: z.unknown(), ui: false, mcp: true,
      run: async (_input, { caller }) => {
        entered(); await gate;
        const refusal = caller.kind === 'mcp' ? caller.startRefusal?.() : undefined;
        if (refusal !== undefined) throw new CommandError('failed', refusal);
        created(); return {};
      },
    });
    const pending = r.from(raw); await waiting;
    if (code === 'assistant_off') r.registry.clear('assistant');
    if (code === 'parent_refused') {
      const owned = r.tree.createFolder({ title: 'Task', titleSource: 'app' });
      r.settings.task = owned.id;
      r.tree.move(r.folder.id, { parentId: owned.id });
    }
    if (code === 'deny') r.settings.class = 'deny';
    const expectedCode = code === 'deny' ? 'not_approved' : code;
    if (code === 'not_approved') r.tree.rename(r.folder.id, 'Other', 'user');
    release();
    expect(await pending, 'refusal keeps its code and fixed text').toMatchObject({ status: 'failed', code: expectedCode, message: LAUNCH_FAILURE_TEXT[expectedCode] });
    expect(created, 'refusal creates nothing').not.toHaveBeenCalled();
    expect(r.audit.list({ limit: 1 })[0], 'audit keeps the refusal code').toMatchObject({ outcome: 'refused', code: expectedCode });
  });
}

it('quotes the cleaned text that composePrompt sends and counts its cleaned length', async () => {
  const { composePrompt } = await import('../tasks/promptComposer');
  const r = rig();
  const text = 'Read\x1b]0;hidden\x07 this\x1b[31m\u200B\r\n\tcarefully';
  for (const source of [text, 'AB-2']) {
    const launch = parse({ ...r.task, source, instruction: text });
    const line = launchReason(launch, { folder: 'Work', mode: 'default', tiers: DEFAULT_TIERS });
    const prompt = composePrompt({ source: source === text ? { kind: 'prompt', text } : { kind: 'jira', key: 'AB-2' }, instruction: text, author: { kind: 'user' }, workdir: {} });
    expect(prompt.endsWith(line.quotes[0]!.text), 'card quotes the received text').toBe(true);
    expect(line.facts, 'cleaning is explained').toContainEqual({ label: 'Attention', value: 'The app removes hidden characters and escape sequences from this text; below stands what the task gets' });
  }
  const hidden = '\x1b]0;' + 'x'.repeat(3100) + '\x07';
  const line = launchReason(parse({ ...r.task, source: 'AB-2', instruction: hidden }), { folder: 'Work', mode: 'default', tiers: DEFAULT_TIERS });
  expect(line.facts, 'empty instruction has no default').toContainEqual({ label: 'Instruction', value: 'The task gets an empty instruction; no default is substituted' });
  expect(line.facts.some(f => f.label === 'Length'), 'cleaned length is counted').toBe(false);
  expect(await r.launcher.launch(parse({ ...r.task, source: hidden }), r.caller), 'empty cleaned prompt refused').toMatchObject({ code: 'invalid_source' });
});
it('shows default tools plus extra tools and literal bases', () => {
  const r = rig();
  const launch = parse({ ...r.swarm, definition: { ...r.swarm.definition, repository: { path: '/known', base: 'a\nb' }, agents: [{ name: 'worker', prompt: '\x1b[31mkeep', workspace: 'scratch', tools: { available: ['default', 'Extra'] } }] } });
  const line = launchReason(launch, { folder: 'Work', mode: 'default', tiers: DEFAULT_TIERS });
  expect(line.facts.find(f => f.label === 'Agent worker: tools')?.value, 'default expands with extra names').toContain('The default tools of the CLI, its shell and file tools among them, "Extra"');
  expect(line.facts.find(f => f.label === 'Base')?.value, 'base is literal').toBe('"a\\nb"');
  expect(line.quotes.at(-1)?.text, 'swarm escapes remain visible').toBe('\\u{001B}[31mkeep');
  expect(launchReason(parse({ ...r.task, base: 'a\nb' }), { folder: 'Work', mode: 'default', tiers: DEFAULT_TIERS }).facts.find(f => f.label === 'Base')?.value, 'task base is literal').toContain('"a\\nb"');
});
it.each(['before', 'creation', 'after'] as const)('checks cancellation at %s', async when => {
  const r = rig(); const raw = { launch: r.task }; await r.approve(raw);
  const controller = new AbortController();
  if (when === 'before') controller.abort();
  else r.start.mockImplementation((_input, caller) => {
    if (when === 'creation') controller.abort();
    const refusal = caller.kind === 'mcp' ? caller.startRefusal?.() : undefined;
    if (refusal) throw new CommandError('failed', refusal);
    controller.abort();
    return { folderId: 'made', sessionId: 'session', leafId: 'leaf', swarmId: 'swarm', title: '', path: '', branch: '' };
  });
  expect(await r.launcher.fromCard(parse(raw.launch), r.caller, raw, controller.signal), 'cancellation only before creation').toMatchObject(when === 'after' ? { status: 'started' } : { code: 'cancelled' });
  if (when === 'before') expect(await r.from(raw), 'cancelled call retains approval').toMatchObject({ status: 'started' });
});
it.each(['task', 'swarm'] as const)('reports a %s start that its cancelled call stopped', async kind => {
  const r = rig(); const raw = { launch: r[kind] }; await r.approve(raw);
  const controller = new AbortController();
  const id = `${kind}_start`;
  r.offStarts.splice(0).forEach(off => off());
  r.commands.register({ id, title: id, description: id, input: z.unknown(), ui: false, mcp: true, run: (_input, ctx) => { controller.abort(); ctx.signal?.throwIfAborted(); return { folderId: 'made', swarmId: 'swarm' }; } });
  expect(await r.launcher.fromCard(parse(raw.launch), r.caller, raw, controller.signal), 'the start sees the end of its call').toMatchObject({ status: 'failed', code: 'cancelled' });
  expect(r.audit.list({ limit: 1 })[0], 'the row of the cancelled launch').toMatchObject({ outcome: 'refused', code: 'cancelled' });
});

it('refuses a direct launch while the launch class denies it', async () => {
  const r = rig(); r.settings.class = 'deny';
  expect(await r.launcher.launch(r.task, r.caller), 'direct launch observes deny').toMatchObject({ status: 'failed', code: 'not_approved' });
  expect(r.start, 'no task start').not.toHaveBeenCalled();
});
it.each(['unchanged', 'deny', 'approve'] as const)('checks a direct launch after a wait: %s', async change => {
  const r = rig(); r.offStarts.forEach(off => off());
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let unchanged = true;
  const check = vi.fn(() => unchanged);
  const made = vi.fn();
  r.commands.register({ id: 'task_start', title: 'start', description: 'start', input: z.unknown(), ui: false, mcp: true, run: async (_input, ctx) => {
    await wait;
    const refusal = ctx.caller.kind === 'mcp' ? ctx.caller.startRefusal?.() : undefined;
    if (refusal) throw new CommandError('refused', refusal);
    made(); return { folderId: 'made', sessionId: 'session', leafId: 'leaf' };
  } });
  const result = r.launcher.launch(r.task, r.caller, check);
  await Promise.resolve();
  if (change === 'unchanged') unchanged = false;
  if (change === 'deny') r.settings.class = 'deny';
  release();
  expect(await result, 'post-wait decision').toMatchObject(change === 'approve' ? { status: 'started' } : { status: 'failed', code: 'not_approved' });
  expect(made, 'only approved unchanged work starts').toHaveBeenCalledTimes(change === 'approve' ? 1 : 0);
  if (change !== 'deny') expect(check, 'check runs after the wait').toHaveReturnedWith(change === 'approve');
});

it.each(['assistant_off', 'mode_above_cap', 'parent_refused', 'moved_out', 'removed', 'moved_inside'] as const)('keeps the launch result when its context changes during worktree creation: %s', async code => {
  const r = rig(); const directory = mkdtempSync(join(tmpdir(), 'launch-start-')); cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  let status = 'busy'; let release!: () => void; let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const removeWorktree = vi.fn(async () => undefined);
  const invoke = vi.fn(async (_id: string) => ({ ok: true, value: { sessionId: 'started', leafId: 'leaf' } }));
  const starter = new TaskStartService({
    tree: r.tree, inbox: r.inbox, store: new TaskStartStore(r.db), commands: { invoke } as unknown as CommandRegistry, emit: () => {}, sourceDir: () => join(directory, 'source'),
    sessions: { get: id => ({ ...r.deps.sessions.get(id), title: 'Assistant', status } as SessionInfo), list: () => [], close: async () => undefined },
    browser: { openTab: async () => ({ leafId: 'tab' }) },
    reader: { read: async source => ({ ...source, url: '', title: 'Sample', author: 'author', state: 'open', headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }) },
    directories: { findRepository: async () => ({ repoPath: '/repo', remote: 'origin' }), defaultDir: () => directory, readFileAtRevision: async () => undefined, removeWorktree,
      createWorktree: async () => { entered(); await gate; return { path: '/worktree', branch: 'task', base: 'main' }; } } as unknown as GitWorkingDirectoryManager,
  });
  r.offStarts.forEach(off => off());
  r.commands.register({ id: 'task_start', title: 'Start', description: 'Start', input: z.unknown(), ui: false, mcp: true,
    run: async (input, { caller }) => {
      try { return await starter.start(input as TaskStartInput, caller); }
      catch (error) { if (error instanceof TaskStartError) throw new CommandError('invalid_input', error.message, { code: error.code }); throw error; }
    },
  });
  const pending = r.launcher.launch({ kind: 'task', source: 'sample/repo#2', parentFolderId: r.folder.id, permissionMode: 'default' }, r.caller);
  await waiting;
  if (code === 'assistant_off') { r.registry.clear('assistant'); status = 'exited'; }
  if (code === 'mode_above_cap') r.settings.mode = 'plan';
  if (code === 'parent_refused') r.tree.remove(r.folder.id);
  const task = r.tree.children(r.folder.id)[0];
  if (code === 'moved_out') r.tree.move(task!.id, { parentId: r.tree.createFolder({ title: 'Elsewhere', titleSource: 'user' }).id });
  if (code === 'removed') r.tree.remove(task!.id);
  const inside = code === 'moved_inside' ? r.tree.createFolder({ title: 'Inside', titleSource: 'user', parentId: r.folder.id }) : undefined;
  if (inside) r.tree.move(task!.id, { parentId: inside.id });
  release();
  if (code === 'moved_inside') {
    expect(await pending, 'a task moved inside the approved parent starts').toMatchObject({ status: 'started', folderId: task!.id, sessionId: 'started' });
    expect(r.tree.get(task!.id)?.parentId, 'the task keeps its new place inside the parent').toBe(inside!.id);
    expect(invoke.mock.calls.filter(([id]) => id === 'session_create'), 'the allowed move starts one session').toHaveLength(1);
    expect(removeWorktree, 'the started task keeps its working copy').not.toHaveBeenCalled();
    return;
  }
  const expectedCode = code === 'moved_out' || code === 'removed' ? 'not_approved' : code;
  expect(await pending, 'the launch names the real reason').toMatchObject({ status: 'failed', code: expectedCode, message: LAUNCH_FAILURE_TEXT[expectedCode] });
  expect(r.audit.list({ limit: 1 })[0], 'Activity shows a refusal').toMatchObject({ outcome: 'refused', code: expectedCode });
  if (task) expect(r.tree.get(task.id), 'the refused start leaves no task folder').toBeUndefined();
  expect(invoke, 'no session starts').not.toHaveBeenCalled();
  expect(removeWorktree, 'the working copy goes').toHaveBeenCalledTimes(1);
});
