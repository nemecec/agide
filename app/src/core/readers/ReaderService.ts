import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { migrate, type Database } from '../store';
import type { TreeService } from '../tree/types';
import type { SessionService } from '../session/types';
import type { AssistantHandle, AssistantRegistry, AssistantCaller } from '../assistant';
import { CommandError } from '../commands/types';
import type { AppEvent } from '../events';
import { startRetention } from '../inbox/retention';
import type { Timers } from '../inbox/ViewTracker';
import { untilStopped, type SummaryProcess } from '../summary/summaryProcess';
import { launchSourceOf } from '../proposals/launchSource';
import { readerCandidates } from './candidates';
import { readerPrompt } from './prompt';
import { runReader } from './readerRun';
import { normalizedRef, validateAnswer } from './validate';
import { answerSchemas } from './questions';
import { readerStartInput } from './schemas';
import { READERS_MODULE, readerMigrations } from './readerMigrations';
import { READER_BUDGET_USD, READER_TIME_LIMIT_MS, READER_FAILURE_TEXT, type ReaderEvent, type ReaderStartInput, type ReaderView, type ReaderSuggestion, type FetchMaterial, type ReaderFailureCode, type ReaderMaterial, type ReaderService as Service } from './types';
const storedSchema = z.strictObject({ answer: z.discriminatedUnion('question', [answerSchemas.triage.extend({ question: z.literal('triage') }), answerSchemas.locate.extend({ question: z.literal('locate') }), answerSchemas.session_state.extend({ question: z.literal('session_state') }), answerSchemas.page_refs.extend({ question: z.literal('page_refs') })]), truncated: z.boolean(), page: z.strictObject({ service: z.enum(['github', 'jira', 'notion', 'slack', 'discord', 'web']), site: z.string().max(300).optional() }).optional() });
type Stored = z.output<typeof storedSchema>;
interface Row { id: string; question: ReaderStartInput['question']; source_kind: string; read_ref: string | null; state: 'queued' | 'running' | 'done' | 'failed'; error_code: ReaderFailureCode | null; result: string | null }
function stored(row: Row): Stored | undefined { try { const value = storedSchema.safeParse(JSON.parse(row.result ?? '')); return value.success && value.data.answer.question === row.question ? value.data : undefined; } catch { return undefined; } }
export function readerView(row: Row, handle: Pick<AssistantHandle, 'knownRef'>): ReaderView {
  const runId = row.id;
  if (row.state === 'queued' || row.state === 'running') return { runId, state: row.state };
  const failed = (code: ReaderFailureCode): ReaderView => ({ runId, state: 'failed', code, message: READER_FAILURE_TEXT[code] });
  if (row.state === 'failed') return failed(row.error_code !== null && Object.hasOwn(READER_FAILURE_TEXT, row.error_code) ? row.error_code : 'bad_output');
  const value = stored(row);
  if (!value) return failed('bad_output');
  const a = value.answer;
  const answer = a.question === 'triage' ? { question: a.question, work: a.work, urgency: a.urgency, placement: a.placement, launch: row.read_ref === null ? 'none' as const : a.launch, hasNewFolderTitle: a.newFolderTitle !== null, hasTaskTitle: a.taskTitle !== null, confidence: a.confidence } : a.question === 'locate' ? { question: a.question, nodeIds: a.nodeIds, confidence: a.confidence } : a.question === 'session_state' ? { question: a.question, state: a.state, next: a.next, confidence: a.confidence } : { question: a.question, refs: [...new Map(a.refs.map(ref => { const known = handle.knownRef(ref); return [JSON.stringify(known), known]; })).values()] };
  return { runId, state: 'done', truncated: value.truncated, answer, ...(value.page === undefined ? {} : { page: { service: value.page.service, ...(row.read_ref === null ? {} : { ref: handle.knownRef(row.read_ref) }) } }) };
}
export interface ReaderServiceDeps { db: Database; tree: TreeService; registry: AssistantRegistry; handle: AssistantHandle; sessions: Pick<SessionService, 'get'>; fetch: FetchMaterial; env: () => Record<string, string>; run?: SummaryProcess; tempRoot?: string; emit: (event: ReaderEvent) => void; now?: () => Date; timers?: Timers; log?: (error: unknown) => void }
interface Job { id: string; input: ReaderStartInput; caller: AssistantCaller; candidates: ReturnType<typeof readerCandidates>; controller: AbortController; ended: boolean; cli: boolean; timer?: unknown }
export class ReaderService implements Service {
  private readonly jobs = new Map<string, Job>();
  private readonly pending: Job[] = [];
  private readonly active = new Set<Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => Date;
  private readonly timers: Timers;
  private readonly stopRetention: () => void;
  private stopped = false;
  constructor(private readonly deps: ReaderServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout) };
    migrate(deps.db, READERS_MODULE, readerMigrations);
    deps.db.prepare("UPDATE reader_runs SET state = 'failed', error_code = 'interrupted', cost_usd = CASE WHEN started_at IS NULL THEN 0 ELSE cost_usd END, ended_at = ? WHERE state IN ('queued', 'running')").run(this.now().toISOString());
    this.stopRetention = startRetention({ inbox: { purgeDone: before => Number(deps.db.prepare("DELETE FROM reader_runs WHERE created_at < ? AND created_at < ? AND state IN ('done', 'failed')").run(before, this.midnight()).changes) }, now: this.now, retentionDays: () => 30, timers: this.timers, onError: error => deps.log?.(error) });
  }
  private midnight(): string { const day = new Date(this.now()); day.setHours(0, 0, 0, 0); return day.toISOString(); }
  private fits(queued: boolean): boolean {
    const row = this.deps.db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM reader_runs WHERE started_at >= ? ${queued ? "OR (started_at IS NULL AND created_at >= ?)" : ''}`).get(...(queued ? [this.midnight(), this.midnight()] : [this.midnight()])) as { total: number };
    return Math.round((row.total + READER_BUDGET_USD) * 100) <= Math.round(this.deps.handle.readerSettings().dailyUsd * 100);
  }
  start(input: ReaderStartInput, caller: AssistantCaller): { runId: string } {
    if (this.stopped) throw new CommandError('refused', 'Readers are stopping');
    if (!readerStartInput.safeParse(input).success) throw new CommandError('invalid_input', 'Invalid reader input');
    const source = input.source;
    if (source?.kind === 'session') {
      if (this.deps.registry.isAssistantSession(source.sessionId)) throw new CommandError('refused', 'Assistant transcripts cannot be read');
      if (!this.deps.sessions.get(source.sessionId)) throw new CommandError('not_found', 'Session not found');
    }
    if (source?.kind === 'tab') { const node = this.deps.tree.get(source.leafId); if (node?.kind !== 'leaf' || node.surfaceType !== 'browser-tab') throw new CommandError('not_found', 'Browser tab not found'); }
    const candidates = readerCandidates(input, this.deps.tree, this.deps.handle);
    if (this.jobs.size >= 12 || this.deps.handle.overBudget() || !this.fits(true)) throw new CommandError('limit_reached', 'Reader limit reached');
    const id = `read_${randomUUID()}`;
    const ref = source?.kind === 'pull-request' ? normalizedRef(source.ref) : source?.kind === 'tab' ? source.leafId : source?.sessionId;
    this.deps.db.prepare("INSERT INTO reader_runs (id, question, source_kind, source_ref, state, cost_usd, created_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)").run(id, input.question, source?.kind ?? 'nodes', ref ?? '', READER_BUDGET_USD, this.now().toISOString());
    const job: Job = { id, input, caller, candidates, controller: new AbortController(), ended: false, cli: false };
    this.jobs.set(id, job); this.pending.push(job); this.pump();
    return { runId: id };
  }
  private pump(): void {
    while (!this.stopped && this.active.size < 2 && this.pending.length) {
      const job = this.pending.shift()!;
      if (job.ended) { this.jobs.delete(job.id); continue; }
      if (this.deps.handle.overBudget() || !this.fits(false)) { this.finish(job, 'limit_reached'); this.jobs.delete(job.id); continue; }
      this.deps.db.prepare("UPDATE reader_runs SET state = 'running', started_at = ? WHERE id = ?").run(this.now().toISOString(), job.id);
      const model = this.deps.handle.readerSettings().model;
      const end = this.now().getTime() + READER_TIME_LIMIT_MS;
      job.timer = this.timers.setTimeout(() => { this.finish(job, 'timeout'); job.controller.abort(); }, READER_TIME_LIMIT_MS);
      const promise = this.execute(job, model, end).finally(() => { this.timers.clearTimeout(job.timer); this.jobs.delete(job.id); this.active.delete(promise); this.pump(); });
      this.active.add(promise);
    }
  }
  private finish(job: Job, code?: ReaderFailureCode, value?: Stored): void {
    if (job.ended || this.stopped) return;
    job.ended = true;
    this.timers.clearTimeout(job.timer);
    this.deps.db.prepare('UPDATE reader_runs SET state = ?, error_code = ?, result = ?, ended_at = ?, cost_usd = CASE WHEN ? THEN cost_usd ELSE 0 END WHERE id = ?').run(code ? 'failed' : 'done', code ?? null, value ? JSON.stringify(value) : null, this.now().toISOString(), Number(job.cli), job.id);
    this.deps.emit({ type: 'reader.done', runId: job.id, state: code ? 'failed' : 'done' });
    for (const listener of this.listeners) listener();
  }
  private async execute(job: Job, model: string, end: number): Promise<void> {
    try {
      let material: ReaderMaterial = { text: '', truncated: false };
      if (job.input.source) {
        const fetched = await this.deps.fetch(job.input.source, { sessionId: job.caller.sessionId, folderId: job.caller.folderId }, job.controller.signal);
        if (job.ended || this.stopped) return;
        if (!fetched.ok) { this.finish(job, fetched.code); return; }
        material = fetched.material;
      }
      if (job.ended || this.stopped) return;
      const readRef = material.readRef !== undefined && launchSourceOf({ source: material.readRef, ...(material.page?.site === undefined ? {} : { site: material.page.site }) }) !== undefined ? material.readRef : undefined;
      this.deps.db.prepare('UPDATE reader_runs SET read_ref = ? WHERE id = ?').run(readRef ?? null, job.id);
      const prompt = readerPrompt({ question: job.input.question, candidates: job.candidates.candidates, ...(job.input.phrase === undefined ? {} : { phrase: job.input.phrase }), material: material.text });
      job.cli = true;
      const result = await runReader({ model, prompt: prompt.prompt, env: this.deps.env(), log: message => this.deps.log?.(message), timeoutMs: Math.max(1, end - this.now().getTime()), signal: job.controller.signal, ...(this.deps.run === undefined ? {} : { run: this.deps.run }), ...(this.deps.tempRoot === undefined ? {} : { tempRoot: this.deps.tempRoot }) });
      if (result.costUsd !== undefined && !this.stopped) this.deps.db.prepare('UPDATE reader_runs SET cost_usd = ? WHERE id = ?').run(result.costUsd, job.id);
      if (job.ended || this.stopped) return;
      if ('code' in result) { if (result.code === 'no_cli') job.cli = false; this.finish(job, result.code); return; }
      const checked = validateAnswer(job.input.question, result.text, job.candidates.candidates.map(c => c.id));
      if (!checked.ok) { this.finish(job, checked.code); return; }
      this.finish(job, undefined, { answer: checked.answer, truncated: prompt.truncated || material.truncated || job.candidates.truncated, ...(material.page === undefined ? {} : { page: material.page }) });
    } catch (error) { this.deps.log?.(error instanceof Error ? error.message : 'Reader failed'); this.finish(job, 'failed'); }
  }
  onEvent(event: AppEvent): void {
    if (event.type === 'assistant.changed' && !event.enabled) this.cancel();
    if (event.type === 'session.exited') this.cancel(event.session.id);
    if (event.type === 'session.closed') this.cancel(event.sessionId);
  }
  cancel(sessionId?: string): void { for (const job of this.jobs.values()) if (sessionId === undefined || job.caller.sessionId === sessionId) { this.finish(job, 'cancelled'); job.controller.abort(); } this.pump(); }
  private row(id: string): Row { const row = this.deps.db.prepare('SELECT * FROM reader_runs WHERE id = ?').get(id) as Row | undefined; if (!row) throw new CommandError('not_found', 'Reader run not found'); return row; }
  async result(id: string, waitSeconds: number, signal: AbortSignal | undefined): Promise<ReaderView> {
    const row = this.row(id);
    if (waitSeconds > 0 && !signal?.aborted && (row.state === 'queued' || row.state === 'running') && !this.stopped) await new Promise<void>(resolve => {
      let timer: unknown;
      const end = (): void => { this.listeners.delete(check); signal?.removeEventListener('abort', end); this.timers.clearTimeout(timer); resolve(); };
      const check = (): void => { const state = this.row(id).state; if (this.stopped || state === 'done' || state === 'failed') end(); };
      this.listeners.add(check); signal?.addEventListener('abort', end, { once: true }); timer = this.timers.setTimeout(end, waitSeconds * 1000); check();
    });
    return readerView(this.row(id), this.deps.handle);
  }
  suggestion(id: string): ReaderSuggestion | undefined {
    const row = this.deps.db.prepare('SELECT * FROM reader_runs WHERE id = ?').get(id) as Row | undefined;
    if (!row || row.state !== 'done' || (row.source_kind !== 'pull-request' && row.source_kind !== 'tab')) return undefined;
    const value = stored(row); const answer = value?.answer;
    if (answer?.question !== 'triage') return undefined;
    return { runId: id, readFrom: row.source_kind, placement: answer.placement, newFolderTitle: answer.newFolderTitle, taskTitle: answer.taskTitle, launch: row.read_ref === null ? 'none' : answer.launch, ...(row.read_ref === null ? {} : { sourceRef: row.read_ref }), ...(value?.page?.site === undefined ? {} : { site: value.page.site }) };
  }
  async dispose(): Promise<void> { this.stopped = true; this.stopRetention(); for (const job of this.jobs.values()) { this.timers.clearTimeout(job.timer); job.controller.abort(); } for (const listener of this.listeners) listener(); await untilStopped(this.active); this.jobs.clear(); this.pending.length = 0; }
}
