import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { AssistantRegistry } from '../assistant/registry';
import type { AssistantHandle } from '../assistant/types';
import { payloadSchemas, suggestionApplyInput } from '../proposals/schemas';
import { idText } from '../assistant/auditText';
import { knownRef } from '../assistant/projection';
import { readerResultInput } from './schemas';
import { KILL_GRACE_MS } from '../summary/summaryProcess';
import { ReaderService, type ReaderServiceDeps } from './ReaderService';
import type { ReaderStartInput } from './types';
let releaseGates: (() => void)[] = [];
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); releaseGates.push(() => resolve(undefined as T)); return { promise, resolve }; }
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
let db: ReturnType<typeof openStore>; let tree: SqliteTreeService; let service: ReaderService; let deps: ReaderServiceDeps; let dir: string; let dailyUsd: number;
const caller = { kind: 'mcp', toolSet: 'assistant', sessionId: 'assistant', folderId: 'own' } as const;
const locate: ReaderStartInput = { question: 'locate', phrase: 'find' };
const envelope = (cost = 0.1) => JSON.stringify({ result: JSON.stringify({ nodeIds: [], confidence: 'high' }), total_cost_usd: cost });
const row = (id: string) => db.prepare('SELECT * FROM reader_runs WHERE id = ?').get(id)!;
beforeEach(() => {
  releaseGates = []; vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 26, 12));
  dir = mkdtempSync(join(tmpdir(), 'reader-service-')); db = openStore(':memory:'); tree = new SqliteTreeService(db); dailyUsd = 1;
  const registry = new AssistantRegistry({ db, tree }); registry.begin('assistant', 'own');
  const handle = { overBudget: () => false, readerSettings: () => ({ model: 'haiku', dailyUsd }), takesFolder: (id: string) => tree.get(id)?.kind === 'folder', knownRef: () => ({ refHash: 'ref_12345678' }) } as unknown as AssistantHandle;
  deps = { db, tree, registry, handle, sessions: { get: () => undefined }, fetch: async () => ({ ok: false, code: 'no_material' }), env: () => ({ HOME: dir, CLAUDE_CONFIG_DIR: dir }), run: async () => envelope(), tempRoot: dir, emit: vi.fn() };
});
afterEach(async () => { for (const release of releaseGates) release(); await service?.dispose(); db.close(); rmSync(dir, { recursive: true }); vi.useRealTimers(); });
it('takes exactly the whole-cent estimate and refuses excess before insertion', async () => {
  dailyUsd = 0.3; service = new ReaderService(deps);
  for (let i = 0; i < 3; i++) service.start(locate, caller);
  expect(() => service.start(locate, caller), 'fourth reservation refused').toThrow('Reader limit');
  await flush();
  expect(db.prepare('SELECT COUNT(*) AS n FROM reader_runs').get()?.['n'], 'only accepted runs recorded').toBe(3);
});
it('checks source and candidate refusals before limits', () => {
  service = new ReaderService(deps); dailyUsd = 0;
  for (const [input, text] of [[{ question: 'session_state', source: { kind: 'session', sessionId: 'assistant' } }, 'Assistant transcripts'], [{ question: 'session_state', source: { kind: 'session', sessionId: 'missing' } }, 'Session not found'], [{ question: 'triage', source: { kind: 'tab', leafId: 'missing' } }, 'Browser tab not found'], [{ ...locate, candidates: ['missing'] }, 'Invalid reader candidate'], [{ question: 'page_refs' }, 'Invalid reader input'], [{ ...locate, candidates: Array.from({ length: 301 }, (_, i) => String(i)) }, 'Invalid reader input']] as const) expect(() => service.start(input as ReaderStartInput, caller), 'input refusal wins').toThrow(text);
});
it('holds a timed out CLI place until settlement and retains its late cost', async () => {
  const first = deferred<string>(); const second = deferred<string>();
  const run = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise).mockResolvedValue(envelope()); deps.run = run;
  service = new ReaderService(deps);
  const a = service.start(locate, caller).runId; service.start(locate, caller); const c = service.start(locate, caller).runId;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(row(a), 'timeout recorded before process settles').toMatchObject({ state: 'failed', error_code: 'timeout', cost_usd: 0.1 });
  expect(row(c)['state'], 'third run retains queue position').toBe('queued');
  expect(run, 'no extra CLI while both places held').toHaveBeenCalledTimes(2);
  first.resolve(envelope(0.17)); await flush();
  expect(row(a)['cost_usd'], 'late envelope corrects cost').toBe(0.17);
  expect(run, 'settled process releases place').toHaveBeenCalledTimes(3);
  second.resolve(envelope()); await flush();
  expect(deps.emit, 'one event for each completed run').toHaveBeenCalledTimes(3);
});
it('holds cancelled fetches and starts no CLI from late material; dispose waits', async () => {
  const fetch = deferred<Awaited<ReturnType<ReaderServiceDeps['fetch']>>>(); deps.fetch = vi.fn(() => fetch.promise); deps.run = vi.fn(async () => envelope());
  const tab = tree.createLeaf({ parentId: null, surfaceType: 'browser-tab', surfaceId: 'tab', title: 'tab', titleSource: 'app' });
  const input: ReaderStartInput = { question: 'page_refs', source: { kind: 'tab', leafId: tab.id } };
  service = new ReaderService(deps); const a = service.start(input, caller).runId; service.start(input, caller); const c = service.start(locate, caller).runId;
  service.cancel(caller.sessionId);
  expect(row(a)['cost_usd'], 'fetch cancelled before CLI costs zero').toBe(0);
  expect(deps.run, 'queued run starts no CLI while fetches held').not.toHaveBeenCalled();
  let done = false; const disposal = service.dispose().then(() => { done = true; }); await flush();
  expect(done, 'dispose awaits outstanding fetch').toBe(false);
  expect(() => service.start(locate, caller), 'dispose refuses new calls').toThrow('stopping');
  fetch.resolve({ ok: true, material: { text: 'late', truncated: false } }); await disposal;
  expect(deps.run, 'late text starts no CLI').not.toHaveBeenCalled();
  expect(row(c)['state'], 'queued cancellation recorded').toBe('failed');
});
it('gives up a process that outlives its kill at a quit, one second after the grace of the kill', async () => {
  const held = deferred<string>(); deps.run = vi.fn(() => held.promise);
  service = new ReaderService(deps); service.start(locate, caller); await flush();
  expect(deps.run, 'the CLI runs').toHaveBeenCalledTimes(1);
  let done = false; void service.dispose().then(() => { done = true; });
  expect(readdirSync(dir), 'the prompt file is gone at once').toEqual([]);
  await vi.advanceTimersByTimeAsync(KILL_GRACE_MS + 999);
  expect(done, 'the dispose waits for the process').toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(done, 'the dispose waits no longer').toBe(true);
});
it.each([0.3, 0])('rechecks lowered estimate %s at the turn of each queued run', async limit => {
  const gate = deferred<string>(); deps.run = vi.fn().mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise).mockResolvedValue(envelope());
  service = new ReaderService(deps); const ids = Array.from({ length: 5 }, () => service.start(locate, caller).runId); dailyUsd = limit;
  gate.resolve(envelope()); await flush();
  expect(row(ids[2]!)['state'], 'oldest queued run gets first available budget').toBe(limit === 0 ? 'failed' : 'done');
  for (const id of ids.slice(limit === 0 ? 2 : 3)) expect(row(id), 'queued excess fails without cost').toMatchObject({ state: 'failed', error_code: 'limit_reached', cost_usd: 0 });
});
it('counts a run on its start day across midnight', async () => {
  vi.setSystemTime(new Date(2026, 11, 26, 23, 59)); dailyUsd = 0.3;
  const gate = deferred<string>(); deps.run = vi.fn().mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise).mockResolvedValue(envelope());
  service = new ReaderService(deps); service.start(locate, caller); service.start(locate, caller); const old = service.start(locate, caller).runId;
  vi.setSystemTime(new Date(2026, 11, 27, 0, 0)); const ids = Array.from({ length: 3 }, () => service.start(locate, caller).runId);
  gate.resolve(envelope()); await flush();
  expect(row(old)['state'], 'earlier queued run takes new day budget').toBe('done');
  expect(ids.slice(0, 2).map(id => row(id)['state']), 'first new requests fit').toEqual(['done', 'done']);
  expect(row(ids[2]!), 'last request exceeds new day').toMatchObject({ state: 'failed', error_code: 'limit_reached', cost_usd: 0 });
});
it('keeps session-specific cancellation and waits for CLI on quit without changing rows', async () => {
  const gate = deferred<string>(); deps.run = () => gate.promise;
  service = new ReaderService(deps); const id = service.start(locate, caller).runId;
  service.onEvent({ type: 'assistant.changed', enabled: true, status: 'starting' }); service.onEvent({ type: 'session.closed', sessionId: 'other' });
  expect(row(id)['state'], 'login attempt and unrelated exit preserve run').toBe('running');
  let finished = false; const stop = service.dispose().then(() => { finished = true; }); await flush();
  expect(finished, 'quit waits for CLI').toBe(false); expect(row(id)['state'], 'quit leaves interrupted row for next start').toBe('running');
  gate.resolve(envelope(0.17)); await stop;
  service = new ReaderService(deps); expect(row(id), 'restart marks unfinished row').toMatchObject({ state: 'failed', error_code: 'interrupted', cost_usd: 0.1 });
});
it.each(['session.closed', 'session.exited'] as const)('cancels the former session on %s and wakes result waiters', async type => {
  const gate = deferred<string>(); deps.run = () => gate.promise;
  service = new ReaderService(deps); const id = service.start(locate, caller).runId;
  const result = service.result(id, 10, undefined);
  const event = (sessionId: string) => type === 'session.closed' ? { type, sessionId } : { type, session: { id: sessionId, folderId: 'own', title: 'Assistant', cwd: dir, launchPath: 'pty' as const, permissionMode: 'default' as const, status: 'exited' as const, createdAt: new Date().toISOString() }, exitCode: 0, signal: null };
  service.onEvent(event('other'));
  expect(row(id)['state'], 'another session exit preserves the run').toBe('running');
  service.onEvent(event(caller.sessionId));
  expect(await result, 'session end wakes waiter with fixed failure').toMatchObject({ state: 'failed', code: 'cancelled' });
  gate.resolve(envelope()); await flush();
});
it('projects the page without site and launches only an app reference', async () => {
  const tab = tree.createLeaf({ parentId: null, surfaceType: 'browser-tab', surfaceId: 'tab', title: 'page', titleSource: 'app' });
  deps.run = async () => JSON.stringify({ result: JSON.stringify({ work: 'fix', urgency: 'normal', placement: null, newFolderTitle: 'untrusted', taskTitle: 'untrusted', launch: 'task', confidence: 'high' }) });
  deps.fetch = async () => ({ ok: true, material: { text: 'data', truncated: false, readRef: 'AB-12', page: { service: 'jira', site: 'example.atlassian.net' } } });
  service = new ReaderService(deps); const input: ReaderStartInput = { question: 'triage', source: { kind: 'tab', leafId: tab.id } }; const id = service.start(input, caller).runId; await flush();
  expect(service.suggestion(id), 'site retained for approval').toMatchObject({ site: 'example.atlassian.net', sourceRef: 'AB-12', launch: 'task' });
  expect(JSON.stringify(await service.result(id, 0, undefined)), 'site and strings excluded from view').not.toMatch(/example|untrusted/);
  for (const readRef of [undefined, 'not a reference']) { deps.fetch = async () => ({ ok: true, material: { text: 'issue', truncated: false, ...(readRef === undefined ? {} : { readRef }), page: { service: 'github' } } }); const next = service.start(input, caller).runId; await flush(); expect(service.suggestion(next)?.launch, 'unrecognized page cannot launch').toBe('none'); }
  db.prepare('UPDATE reader_runs SET result = ? WHERE id = ?').run('{"unexpected":true}', id);
  expect(await service.result(id, 0, undefined), 'stored result is strictly parsed on read').toMatchObject({ code: 'bad_output' });
});
it('bounds concurrent reservations and supports aborted or timed result waits', async () => {
  dailyUsd = 100; const gate = deferred<string>(); deps.run = () => gate.promise;
  service = new ReaderService(deps); const ids = Array.from({ length: 12 }, () => service.start(locate, caller).runId);
  expect(() => service.start(locate, caller), 'queue capacity refuses extra run').toThrow('Reader limit');
  const abort = new AbortController(); const waiting = service.result(ids[0]!, 30, abort.signal); abort.abort();
  expect(await waiting, 'abort returns current view').toMatchObject({ state: 'running' });
  const timed = service.result(ids[0]!, 1, undefined); await vi.advanceTimersByTimeAsync(1000);
  expect(await timed, 'wait limit returns current view').toMatchObject({ state: 'running' });
  await expect(service.result('unknown', 0, undefined), 'unknown run refused').rejects.toThrow('not found');
  service.onEvent({ type: 'assistant.changed', enabled: false, status: 'off' }); gate.resolve(envelope()); await flush();
  expect(ids.map(id => row(id)['error_code']), 'off cancels every run').toEqual(Array(12).fill('cancelled'));
});
it('keeps retention away from active and current-day rows', async () => {
  service = new ReaderService(deps); const id = service.start(locate, caller).runId; await flush(); await service.dispose();
  db.prepare('UPDATE reader_runs SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', id);
  service = new ReaderService(deps);
  expect(db.prepare('SELECT id FROM reader_runs WHERE id = ?').get(id), 'expired finished run removed at startup').toBeUndefined();
  const today = service.start(locate, caller).runId; await flush();
  expect(row(today)['state'], 'current day run retained').toBe('done');
});
it('charges no CLI lookup failure and keeps typed budget costs', async () => {
  const { IsolationError } = await import('../isolation/types');
  deps.run = async () => { throw new IsolationError('failed', 'unavailable'); }; service = new ReaderService(deps);
  const absent = service.start(locate, caller).runId; await flush();
  expect(row(absent), 'no CLI starts at no cost').toMatchObject({ error_code: 'no_cli', cost_usd: 0 });
  deps.run = async () => { throw { stdout: JSON.stringify({ subtype: 'error_max_budget_usd', total_cost_usd: 0.13 }) }; };
  const budget = service.start(locate, caller).runId; await flush();
  expect(row(budget), 'budget envelope retains actual spend').toMatchObject({ error_code: 'budget', cost_usd: 0.13 });
});

it('clears only the reservation of an unstarted row after restart', async () => {
  const gate = deferred<string>(); deps.run = () => gate.promise;
  service = new ReaderService(deps);
  const active = service.start(locate, caller).runId; service.start(locate, caller);
  const queued = service.start(locate, caller).runId;
  const stop = service.dispose(); gate.resolve(envelope()); await stop;
  service = new ReaderService(deps);
  expect(row(active), 'a started run retains its estimate').toMatchObject({ state: 'failed', error_code: 'interrupted', cost_usd: 0.1 });
  expect(row(queued), 'an unstarted run releases its estimate').toMatchObject({ state: 'failed', error_code: 'interrupted', cost_usd: 0 });
});
it('issues reader ids accepted by the result command', async () => {
  service = new ReaderService(deps); const started = service.start(locate, caller);
  expect(started.runId, 'reader ids have the contract prefix and UUID').toMatch(/^read_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(readerResultInput.safeParse(started).success, 'result input accepts the generated reader id').toBe(true);
  expect(suggestionApplyInput.safeParse({ ...started, use: ['newFolderTitle'] }).success, 'suggestion command accepts the generated reader id').toBe(true);
  expect(payloadSchemas.suggestion.safeParse({ ...started, readFrom: 'tab', parentId: null, newFolderTitle: 'Work' }).success, 'stored suggestion accepts the generated reader id').toBe(true);
  expect(idText(started.runId), 'audit preserves the generated reader id').toBe(started.runId);
  await flush();
});
it.each([false, true])('deduplicates projected page references with known starts %s', async known => {
  const references = known ? [{ sourceKind: 'pull-request' as const, sourceRef: 'sample/repo#2' }] : [];
  const tab = tree.createLeaf({ parentId: null, surfaceType: 'browser-tab', surfaceId: 'tab', title: 'page', titleSource: 'app' });
  deps.handle = { ...deps.handle, knownRef: ref => knownRef(ref, references) };
  deps.fetch = async () => ({ ok: true, material: { text: 'page', truncated: false } });
  deps.run = async () => JSON.stringify({ result: JSON.stringify({ refs: ['Sample/Repo#1', 'sample/repo#1', 'sample/repo#2'] }) });
  service = new ReaderService(deps); const id = service.start({ question: 'page_refs', source: { kind: 'tab', leafId: tab.id } }, caller).runId; await flush();
  expect(await service.result(id, 0, undefined), 'canonical references appear once after projection').toMatchObject({ state: 'done', answer: { refs: [knownRef('sample/repo#1', references), knownRef('sample/repo#2', references)] } });
});
it('refuses assistant estimate at entry without creating a row', () => {
  deps.handle.overBudget = () => true; service = new ReaderService(deps);
  expect(() => service.start(locate, caller), 'assistant estimate refuses entry').toThrow('Reader limit');
  expect(db.prepare('SELECT * FROM reader_runs').all(), 'refused entry inserts no row').toEqual([]);
});
it('refuses a queued reader when the assistant estimate crosses its limit', async () => {
  const gate = deferred<string>(); const run = vi.fn(() => gate.promise); deps.run = run; service = new ReaderService(deps);
  service.start(locate, caller); service.start(locate, caller); const queued = service.start(locate, caller).runId;
  await flush(); deps.handle.overBudget = () => true; gate.resolve(envelope()); await flush();
  expect(row(queued), 'queued run fails at zero cost').toMatchObject({ state: 'failed', error_code: 'limit_reached', cost_usd: 0 });
  expect(run, 'queued run never calls reader').toHaveBeenCalledTimes(2);
});
