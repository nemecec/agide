import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStore } from '../store';
import { AssistantRegistry } from './registry';
import { AssistantSpend } from './auditStore';
import { AssistantEvents, dayOf, isQuiet, WAKE_LINE, type AssistantEventsDeps } from './events';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantSettings } from './types';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { FakeSessionService } from '../session/FakeSessionService';
import { ScriptedDeliverySessions } from '../inbox/delivery/ScriptedDeliverySessions';
import { SessionNoticePlanner } from '../inbox/delivery/SessionNoticePlanner';
import { ManualTimers } from '../setup/setupRig';
import { SURFACE_CLAUDE_SESSION } from '../surfaces/types';
import { UsageEngine } from '../usage/UsageEngine';
import type { SessionInfo } from '../session/types';

const cleanups: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 27, 12)); });
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); vi.useRealTimers(); });
async function rig(start = true, firstCheck = true) {
  const db = openStore(':memory:'); const tree = new InMemoryTreeService();
  const registry = new AssistantRegistry({ db, tree }); const spend = new AssistantSpend(db);
  const sessions = new FakeSessionService(); const wire = new ScriptedDeliverySessions();
  const delivery = new SessionNoticePlanner(wire); const timers = new ManualTimers();
  const inbox = new InMemoryInboxService(tree); const engine = new UsageEngine({ now: () => Date.now(), windowMinutes: () => 5 });
  let settings: AssistantSettings = { ...DEFAULT_ASSISTANT_SETTINGS, wake: { facts: ['session_ended', 'session_waiting', 'task_started', 'swarm_changed', 'review_ready', 'janitor_card'], minutes: 15, perDay: 24 } };
  let input = false;
  const deps: AssistantEventsDeps = { registry, tree, sessions, delivery, timers, inbox, spend,
    settings: () => settings, totals: id => engine.sessionTotals(id), task: () => ({ startedBy: 'user' }),
    startedByAssistant: () => false, swarmOfAssistant: () => false, knownRef: () => ({ refHash: 'ref_hidden' }),
    pendingProposals: () => [], cleanupCard: () => ({ subject: 'empty-task-folder', matches: 2 }),
    inputSincePrompt: () => input, statusChanged: vi.fn(), now: () => new Date(), log: vi.fn(),
  };
  const events = new AssistantEvents(deps);
  cleanups.push(() => { events.end(); delivery.cancel('assistant-events'); inbox.dispose(); db.close(); });
  const begin = async (id = 'assistant') => {
    if (!registry.isAssistantSession(id)) registry.begin(id, 'own');
    const session = sessions.get(id) ?? await sessions.create({ id, folderId: 'own', cwd: '/test', title: 'untrusted title' });
    wire.set(id, 'idle'); events.onEvent({ type: 'session.created', session });
    if (firstCheck) timers.fire();
    return session;
  };
  if (start) await begin();
  let next = 0;
  const fact = () => events.onEvent({ type: 'session.exited', session: { id: `other-${++next}` } as SessionInfo, exitCode: 0, signal: null });
  const hook = (hookEvent: string, payload: unknown = {}) => events.onEvent({ type: 'session.hook', sessionId: 'assistant', hookEvent, payload });
  return { db, tree, registry, spend, sessions, wire, delivery, timers, inbox, engine, deps, events, begin, fact, hook,
    input: (value: boolean) => { input = value; }, settings: (value: AssistantSettings) => { settings = value; }, getSettings: () => settings,
    advance: (ms: number) => vi.setSystemTime(Date.now() + ms),
  };
}

it('has no timer, row, notice or fact without an assistant, and defaults to no wake', async () => {
  const r = await rig(false); r.fact(); r.events.check();
  for (const event of [
    { type: 'session.created', session: { id: 'other' } },
    { type: 'session.status_changed', session: { id: 'other', status: 'idle' }, previous: 'busy' },
    { type: 'session.hook', sessionId: 'other', hookEvent: 'Stop', payload: {} },
    { type: 'tasks.started', record: {} },
    { type: 'swarm.changed', swarmId: 'swarm', state: 'done' },
    { type: 'review.changed', changesetId: 'change', state: 'awaiting_human' },
    { type: 'proposal.changed', proposalId: 'proposal', kind: 'cleanup', state: 'pending', origin: 'janitor' },
    { type: 'reader.done', runId: 'reader', state: 'done' },
  ]) r.events.onEvent(event as Parameters<AssistantEvents['onEvent']>[0]);
  expect(r.timers.pending.size, 'no event timer without session').toBe(0);
  expect(r.db.prepare('SELECT * FROM assistant_spend').all(), 'no spend rows without session').toEqual([]);
  expect(r.events.read().facts, 'no facts without session').toEqual([]);
  await r.begin(); r.settings(DEFAULT_ASSISTANT_SETTINGS); r.fact();
  expect(r.wire.typed, 'empty selection types no line').toEqual([]);
});
it('reserves once while typing and permits the reserved line at the last daily wake', async () => {
  const r = await rig(); r.settings({ ...r.getSettings(), wake: { ...r.getSettings().wake, perDay: 1 } });
  r.wire.typing = () => undefined; r.fact(); r.events.check(); r.fact();
  expect(r.wire.typed, 'one fixed line without title').toEqual([{ sessionId: 'assistant', line: WAKE_LINE }]);
  expect(r.events.today().wakes, 'reservation counts before Enter').toBe(1);
  expect(r.wire.guards[0]?.(), 'reserved line passes its own limits').toBeUndefined();
  r.wire.end({ sent: true }); r.events.check();
  expect(r.wire.typed, 'completion starts no second line').toHaveLength(1);
});
it('keeps interval and daily count over a restart including a line in flight', async () => {
  const r = await rig(); r.wire.typing = () => undefined; r.fact();
  const second = new AssistantEvents(r.deps); cleanups.push(() => second.end());
  second.onEvent({ type: 'session.created', session: r.sessions.get('assistant')! });
  const enqueue = vi.spyOn(r.delivery, 'enqueue');
  second.onEvent({ type: 'session.exited', session: { id: 'later' } as SessionInfo, exitCode: 0, signal: null });
  expect(enqueue, 'restart preserves interval before delivery').not.toHaveBeenCalled();
  r.settings({ ...r.getSettings(), wake: { ...r.getSettings().wake, perDay: 1 } }); r.advance(16 * 60_000); second.check();
  expect(enqueue, 'restart preserves daily count').not.toHaveBeenCalled();
});
it('waits a full interval after a backwards clock and carries interval across midnight', async () => {
  const r = await rig(); r.fact(); r.hook('Stop'); r.advance(-3_600_000); r.fact();
  r.delivery.flush('assistant'); r.advance(14 * 60_000); r.events.check();
  expect(r.wire.typed, 'clock reversal holds for interval').toHaveLength(1);
  r.advance(60_000); r.events.check(); expect(r.wire.typed, 'clock reversal eventually permits wake').toHaveLength(2);
  r.hook('Stop'); vi.setSystemTime(new Date(2026, 11, 27, 23, 59)); r.delivery.flush('assistant'); r.fact();
  r.hook('Stop'); vi.setSystemTime(new Date(2026, 11, 28, 0, 1)); r.fact(); r.delivery.flush('assistant');
  expect(r.events.today().wakes, 'new day has no wake before interval').toBe(0);
  r.advance(13 * 60_000); r.events.check(); expect(r.events.today().wakes, 'new day gets its first wake').toBe(1);
});
it.each([false, true])('returns an unsent reservation with typed=%s and lets user context announce facts', async typed => {
  const r = await rig(); r.wire.typing = () => ({ sent: false, typed, reason: 'held' }); r.fact();
  expect(r.events.today().wakes, 'unsent line returns wake').toBe(0);
  expect(r.spend.lastWake(), 'unsent first line returns interval').toBeUndefined();
  expect(r.delivery.takeContext('assistant'), 'user prompt gets fixed context').toEqual([{ recordId: 'assistant-events', contextLine: WAKE_LINE }]);
  r.delivery.flush('assistant'); r.events.check(); expect(r.wire.typed, 'context announces facts').toHaveLength(1);
});
it('refuses a failed reservation and retries once storage works', async () => {
  const r = await rig(); const woke = vi.spyOn(r.spend, 'woke').mockImplementation(() => { throw new Error('disk'); });
  r.fact(); expect(r.wire.typed, 'failed reservation types nothing').toEqual([]);
  expect(vi.getTimerCount(), 'planner sets no retry timer').toBe(0);
  woke.mockRestore(); r.events.check(); expect(r.wire.typed, 'next check reserves and sends').toHaveLength(1);
});
it('keeps the conservative reservation when taking it back fails', async () => {
  const r = await rig(); vi.spyOn(r.spend, 'takeBack').mockImplementation(() => { throw new Error('disk'); });
  r.wire.typing = () => ({ sent: false, typed: false, reason: 'held' }); r.fact(); r.delivery.flush('assistant'); r.events.check();
  expect(r.events.today().wakes, 'failed rollback retains wake').toBe(1);
  expect(r.wire.typed, 'failed rollback retains interval').toHaveLength(1);
});
it('holds wakes until every failed estimate write succeeds, including an exited session', async () => {
  const r = await rig(); r.engine.apply({ kind: 'session-cost', sessionId: 'assistant', at: 't', costUsd: 0.3, basis: 'status-line' });
  const book = vi.spyOn(r.spend, 'book').mockImplementation(() => { throw new Error('disk'); }); r.fact(); r.events.check();
  expect(r.wire.typed, 'pending write holds wakes across checks').toEqual([]);
  r.events.ended('assistant'); book.mockRestore(); await r.begin('next'); r.events.check();
  expect(r.events.today().costUsd, 'next session retries final figure').toBe(0.3);
  r.fact(); expect(r.wire.typed, 'successful retry permits wake').toHaveLength(1);
});
it('retries the same failed figure without waiting for it to change', async () => {
  const r = await rig(); r.engine.apply({ kind: 'session-cost', sessionId: 'assistant', at: 't', costUsd: 0.3, basis: 'status-line' });
  const book = vi.spyOn(r.spend, 'book').mockImplementationOnce(() => { throw new Error('disk'); }); r.fact();
  r.events.check(); expect(r.events.today().costUsd, 'same figure retried').toBe(0.3);
  expect(r.wire.typed, 'retry permits one wake').toHaveLength(1); expect(book, 'write retried once').toHaveBeenCalledTimes(2);
});
it.each(['prompt', 'failure', 'failure-without-prompt'])('holds an unfinished turn: %s, including clear', async mode => {
  const r = await rig();
  if (mode !== 'failure-without-prompt') r.hook('UserPromptSubmit', { prompt: 'user words' });
  if (mode !== 'prompt') r.hook('StopFailure');
  r.hook('SessionStart', { source: 'clear' }); r.fact();
  expect(r.wire.typed, 'unfinished or failed turn holds line').toEqual([]);
  r.hook('Stop'); r.events.check(); expect(r.wire.typed, 'ordinary end permits line').toHaveLength(1);
});
it('holds input and treats only the exact wake prompt or absent prompt as a wake turn', async () => {
  const r = await rig(); r.input(true); r.fact(); expect(r.wire.typed, 'user input prevents typing').toEqual([]);
  for (const [payload, wake] of [[{ prompt: WAKE_LINE }, true], [{ prompt: `${WAKE_LINE} user words` }, false], [{}, true]] as const) {
    r.hook('UserPromptSubmit', payload); expect(r.events.wakeTurn(), 'prompt controls wake turn').toBe(wake);
    expect(r.events.today().wakes, 'prompt never books wake').toBe(0);
  }
  r.input(false); r.hook('Stop'); r.events.check(); expect(r.wire.typed, 'ordinary end with no input permits wake').toHaveLength(1);
});
it('books usage totals at exit, on resume and across days, and skips unchanged figures', async () => {
  const r = await rig();
  const cost = (value: number, basis: 'status-line' | 'cost-state') => r.engine.apply({ kind: 'session-cost', sessionId: 'assistant', at: 't', costUsd: value, basis });
  cost(0.3, 'status-line'); r.events.check(); cost(0.42, 'cost-state'); r.events.ended('assistant');
  expect(r.events.today().costUsd, 'final transcript cost booked').toBe(0.42);
  r.engine.beginProcess('assistant', { savedCost: 0.42 }); cost(0.5, 'cost-state'); await r.begin(); r.events.check();
  expect(r.events.today().costUsd, 'resume total not added twice').toBe(0.5);
  const book = vi.spyOn(r.spend, 'book'); r.events.check(); expect(book, 'unchanged total does not write').not.toHaveBeenCalled();
  r.advance(24 * 3_600_000); cost(0.7, 'cost-state'); r.events.check();
  expect(r.events.today().costUsd, 'new day holds difference').toBeCloseTo(0.2);
});
it('posts the estimate item and refuses wakes above the estimate', async () => {
  const r = await rig(); r.engine.apply({ kind: 'session-cost', sessionId: 'assistant', at: 't', costUsd: 4, basis: 'cost-state' }); r.fact();
  expect(r.wire.typed, 'daily estimate stops wake').toEqual([]);
  expect(r.inbox.list().map(item => item.message), 'fixed estimate status').toEqual(['The assistant reached its daily estimate']);
  r.events.check(); expect(r.inbox.list(), 'one status item per crossing').toHaveLength(1);
});
it('handles quiet hours crossing midnight and equal times', () => {
  for (const hour of [23, 0, 5]) expect(isQuiet({ from: '22:00', to: '06:00' }, new Date(2026, 11, 27, hour)), 'night quiet').toBe(true);
  expect(isQuiet({ from: '22:00', to: '06:00' }, new Date(2026, 11, 27, 6)), 'end excluded').toBe(false);
  expect(isQuiet({ from: '12:00', to: '12:00' }, new Date()), 'equal times cover whole day').toBe(true);
  expect(dayOf(new Date(2026, 0, 2)), 'local padded date').toBe('2026-01-02');
});
it('keeps bounded unread facts, clears them on read and drops old facts', async () => {
  const r = await rig(); r.settings(DEFAULT_ASSISTANT_SETTINGS);
  for (let i = 0; i < 201; i++) r.fact();
  const read = r.events.read(); expect(read.facts, 'newest facts capped').toHaveLength(200); expect(read.truncated, 'overflow reported').toBe(true);
  expect(r.events.read(), 'read empties buffer').toEqual({ facts: [], truncated: false });
  r.fact(); r.advance(24 * 3_600_000); expect(r.events.read(), 'age drops unread facts').toEqual({ facts: [], truncated: true });
});
it('deduplicates waiting items and state changes, and skips own starts', async () => {
  const r = await rig(); r.deps.startedByAssistant = () => true; r.deps.swarmOfAssistant = () => true;
  r.events.onEvent({ type: 'tasks.started', record: { folderId: 'task', sessionId: 'child', sourceKind: 'prompt', sourceRef: 'untrusted prompt' } as never });
  r.events.onEvent({ type: 'swarm.changed', swarmId: 'swarm', state: 'running' });
  expect(r.wire.typed, 'own starts cause no wake').toEqual([]);
  const ownFacts = r.events.read();
  expect(JSON.stringify(ownFacts), 'prompt text excluded').not.toContain('untrusted');
  expect(ownFacts.facts[0], 'prompt tasks have no reference').toEqual({ kind: 'task_started', at: new Date().toISOString(), folderId: 'task', sourceKind: 'prompt', startedBy: 'assistant' });
  r.events.onEvent({ type: 'swarm.changed', swarmId: 'swarm', state: 'done' });
  expect(r.wire.typed, 'later swarm state wakes').toHaveLength(1);
  const item = r.inbox.post({ folderId: null, sessionId: 'other', kind: 'input', source: 'app', origin: 'test', textAuthor: 'app', message: 'untrusted item' });
  r.advance(10 * 60_000); r.events.check(); r.events.check();
  expect(r.events.read().facts.filter(fact => fact.kind === 'session_waiting' && fact.itemId === item.item.id), 'waiting item emitted once').toHaveLength(1);
});
it('seeds pending cleanup cards and counts session-only and item-only folders without texts', async () => {
  const r = await rig(false); r.deps.pendingProposals = () => [{ proposalId: 'old', kind: 'cleanup' }]; await r.begin();
  for (const proposalId of ['old', 'new', 'new']) r.events.onEvent({ type: 'proposal.changed', proposalId, kind: 'cleanup', origin: 'janitor', state: 'pending' });
  expect(r.events.read().facts.map(fact => fact.kind), 'only new card emitted').toEqual(['janitor_card']);
  const a = r.tree.createFolder({ title: 'untrusted folder', titleSource: 'unknown' }); const b = r.tree.createFolder({ title: 'untrusted folder', titleSource: 'unknown' });
  const session = await r.sessions.create({ folderId: a.id, cwd: '/test', title: 'untrusted session' });
  r.tree.createLeaf({ parentId: a.id, title: 'untrusted leaf', titleSource: 'unknown', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id });
  r.inbox.post({ folderId: b.id, kind: 'input', source: 'app', origin: 'test', textAuthor: 'app', message: 'untrusted item' });
  expect(r.events.digest().folders, 'both kinds of occupied folder listed').toEqual([{ folderId: a.id, sessions: 1, openItems: 0 }, { folderId: b.id, sessions: 0, openItems: 1 }]);
  expect(JSON.stringify(r.events.digest()), 'digest contains no text').not.toContain('untrusted');
});
it('counts tokens without a cost as incomplete and leaves a session with no tokens empty', async () => {
  const r = await rig(); r.events.check();
  expect(r.db.prepare('SELECT * FROM assistant_spend').all(), 'empty usage creates no row').toEqual([]);
  r.deps.totals = () => ({ tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } }); r.events.check();
  expect(r.events.today(), 'unknown cost counts as zero and incomplete').toEqual({ costUsd: 0, incomplete: true, wakes: 0 });
});
it('emits exact facts for transitions and excludes own exits and own waiting items', async () => {
  const r = await rig(); r.settings(DEFAULT_ASSISTANT_SETTINGS);
  r.events.onEvent({ type: 'session.exited', session: r.sessions.get('assistant')!, exitCode: 0, signal: null });
  r.events.onEvent({ type: 'session.exited', session: { id: 'without-leaf' } as SessionInfo, exitCode: null, signal: null });
  for (const state of ['running', 'awaiting_human', 'awaiting_human'] as const) r.events.onEvent({ type: 'review.changed', changesetId: 'change', swarmId: 'swarm', state, agent: 'worker', rung: 1 } as never);
  for (const state of ['performed', 'performed'] as const) r.events.onEvent({ type: 'proposal.changed', proposalId: 'proposal', kind: 'suggestion', origin: 'assistant', state });
  r.events.onEvent({ type: 'reader.done', runId: 'reader', state: 'failed' });
  r.inbox.post({ folderId: null, sessionId: 'assistant', kind: 'input', source: 'app', origin: 'test', textAuthor: 'app', message: 'own question' });
  r.advance(10 * 60_000); r.events.check();
  expect(r.events.read().facts.map(({ at: _at, ...fact }) => fact), 'only public transition facts').toEqual([
    { kind: 'session_ended', sessionId: 'without-leaf', exitCode: null, leafId: null },
    { kind: 'review_ready', changesetId: 'change', swarmId: 'swarm' },
    { kind: 'proposal_decided', proposalId: 'proposal', state: 'performed' },
    { kind: 'reader_done', runId: 'reader', state: 'failed' },
  ]);
});
it('keeps quiet facts unread and sends them after quiet hours', async () => {
  const r = await rig(); r.settings({ ...r.getSettings(), wake: { ...r.getSettings().wake, quiet: { from: '11:00', to: '13:00' } } });
  r.fact(); expect(r.wire.typed, 'quiet hours hold line').toEqual([]);
  r.advance(3_600_000); r.events.check(); expect(r.wire.typed, 'quiet end releases line').toHaveLength(1);
});
it('starts a new assistant with an empty buffer and a fresh turn condition', async () => {
  const r = await rig(); r.hook('StopFailure'); r.fact(); await r.begin('fresh');
  expect(r.events.read().facts, 'new session gets empty buffer').toEqual([]);
  r.fact(); expect(r.wire.typed.map(row => row.sessionId), 'new session can wake after failed former turn').toEqual(['fresh']);
});
it('restores persisted usage totals without double counting the session', async () => {
  const r = await rig(); r.spend.book(dayOf(new Date()), 'assistant', 0.42);
  const tokens = { input: 10, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  const engine = new UsageEngine({ now: () => Date.now(), windowMinutes: () => 5 }, undefined, () => ({ tokens, costUsd: 0.42, final: true }));
  engine.beginProcess('assistant', { savedCost: 0.42 }); r.deps.totals = id => engine.sessionTotals(id); r.events.check();
  expect(r.events.today().costUsd, 'restored total replaces same day share').toBe(0.42);
});
it('counts only visible work and caps folders in tree order', async () => {
  const r = await rig();
  const own = r.tree.createFolder({ title: 'Assistant', titleSource: 'app' });
  vi.spyOn(r.registry, 'folderIds').mockReturnValue([own.id]);
  r.inbox.post({ folderId: own.id, kind: 'input', source: 'app', origin: 'test', textAuthor: 'app', message: 'own item' });
  const ids = [];
  for (let i = 0; i < 201; i++) {
    const folder = r.tree.createFolder({ title: 'User folder', titleSource: 'user' }); ids.push(folder.id);
    r.inbox.post({ folderId: folder.id, kind: 'input', source: 'app', origin: 'test', textAuthor: 'app', message: 'question' });
  }
  r.deps.pendingProposals = () => [{ proposalId: 'rule', kind: 'rule' }, { proposalId: 'suggestion', kind: 'suggestion' }];
  const digest = r.events.digest();
  expect(digest.folders.map(row => row.folderId), 'folders capped in tree order').toEqual(ids.slice(0, 200));
  expect(digest.truncated, 'extra occupied folder sets truncation').toBe(true);
  expect(digest.openItems, 'assistant folder excluded from counts').toEqual({ input: 201 });
  expect(digest.pendingProposals, 'all kinds counted including zero').toEqual({ cleanup: 0, rule: 1, suggestion: 1 });
});
it('announces waiting items only after their age and repeats for a new assistant', async () => {
  const r = await rig(); r.settings(DEFAULT_ASSISTANT_SETTINGS);
  const post = () => r.inbox.post({ folderId: null, sessionId: 'other', kind: 'input', source: 'app', origin: 'test', textAuthor: 'app', message: 'question' }).item;
  const visible = post(); const snoozed = post(); r.inbox.snooze(snoozed.id, new Date(Date.now() + 3_600_000).toISOString());
  r.events.check(); expect(r.events.read().facts, 'young items not announced').toEqual([]);
  r.advance(10 * 60_000); r.events.check();
  expect(r.events.read().facts.map(fact => fact.kind === 'session_waiting' ? fact.itemId : ''), 'only open aged item announced').toEqual([visible.id]);
  r.events.check(); expect(r.events.read().facts, 'read waiting item not repeated').toEqual([]);
  await r.begin('fresh'); r.events.check();
  expect(r.events.read().facts.map(fact => fact.kind === 'session_waiting' ? fact.itemId : ''), 'new session gets waiting fact').toEqual([visible.id]);
});

it.each([false, true])('waits for the minute check and retries a refused notice: input=%s', async input => {
  const r = await rig(true, false); r.input(input); r.fact();
  r.events.onEvent({ type: 'session.status_changed', session: r.sessions.get('assistant')!, previous: 'starting' });
  expect(r.wire.typed, 'the first idle and fact type nothing').toEqual([]);
  expect(r.delivery.queuedFor('assistant')[0]?.guard?.(), 'startup has its own refusal').toBe('the first minute check of the assistant has not run');
  r.timers.fire();
  expect(r.wire.typed, 'the first minute respects input').toHaveLength(input ? 0 : 1);
  if (input) {
    r.input(false); r.timers.fire();
    expect(r.wire.typed, 'the next minute retries the refused notice').toHaveLength(1);
  }
});
it('holds a sent wake until Stop even when no prompt hook arrives', async () => {
  const r = await rig(); r.fact(); r.advance(16 * 60_000); r.delivery.flush('assistant'); r.fact();
  expect(r.wire.typed, 'a dropped line permits no second wake').toHaveLength(1);
  r.hook('Stop'); r.events.check();
  expect(r.wire.typed, 'Stop permits the next wake').toHaveLength(2);
});
it('types no line after a turn of the user that gave no Stop', async () => {
  const r = await rig(); r.hook('Stop'); r.hook('UserPromptSubmit', { prompt: 'a question of the user' }); r.fact();
  expect(r.wire.typed, 'the turn that the user stopped did not end in the ordinary way').toHaveLength(0);
  r.hook('UserPromptSubmit', { prompt: 'another question' }); r.hook('Stop'); r.events.check();
  expect(r.wire.typed, 'the next turn with its Stop permits the line').toHaveLength(1);
});
it('leaves the end of a wake turn to its hooks when they come before the answer of the line', async () => {
  const r = await rig(); const { typing } = r.wire;
  r.wire.typing = () => undefined; r.fact();
  r.hook('UserPromptSubmit', { prompt: WAKE_LINE }); r.hook('Stop'); r.wire.end({ sent: true });
  r.wire.typing = typing; r.advance(16 * 60_000); r.delivery.flush('assistant'); r.fact();
  expect(r.wire.typed, 'the Stop of that turn permits the next wake').toHaveLength(2);
  r.advance(16 * 60_000); r.delivery.flush('assistant'); r.fact();
  expect(r.wire.typed, 'the earlier prompt says nothing about a line without one').toHaveLength(2);
});
it('keeps the hold of a dropped line when the turn of another prompt ends before the answer of the line', async () => {
  const r = await rig(); const { typing } = r.wire;
  r.wire.typing = () => undefined; r.fact();
  r.hook('UserPromptSubmit', { prompt: 'a question of the user' }); r.hook('Stop'); r.wire.end({ sent: true });
  r.wire.typing = typing; r.advance(16 * 60_000); r.delivery.flush('assistant'); r.fact();
  expect(r.wire.typed, 'the turn of the user says nothing about the line').toHaveLength(1);
});
it.each(['clear', 'compact', 'startup'])('handles SessionStart source %s after Stop', async source => {
  const r = await rig(); r.hook('Stop'); r.hook('SessionStart', { source }); r.fact();
  expect(r.wire.typed, 'only clear holds the ended turn').toHaveLength(source === 'clear' ? 0 : 1);
  if (source === 'clear') {
    r.hook('UserPromptSubmit', { prompt: 'continue' }); r.hook('Stop'); r.events.check();
    expect(r.wire.typed, 'a prompt and Stop release the clear hold').toHaveLength(1);
  }
});
