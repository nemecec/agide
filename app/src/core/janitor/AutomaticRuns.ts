import { randomUUID } from 'node:crypto';
import type { Database } from '../store';
import type { InboxService } from '../inbox/types';
import type { EventHold } from '../inbox/SqliteInboxService';
import type { Timers } from '../inbox/ViewTracker';
import { messageFrom } from '../inbox/itemText';
import { PROPOSAL_LIFE_MS, type CleanupPayload, type CleanupPreview, type CleanupResult, type ProposalService } from '../proposals/types';
import { automaticRunSchema } from './schemas';
import { automaticStatusSchema } from './automaticStatus';
import { SWEEP_MS, type AutomaticRun } from './types';
export interface AutomaticRunsDeps {
 readonly db: Database; readonly inbox: InboxService & { holdEvents?(): EventHold };
 readonly proposals: Pick<ProposalService, 'reportCleanup'>;
 readonly now: () => Date; readonly timers: Timers; readonly isOpen: () => boolean;
 readonly log: (message: string, error: unknown) => void;
}
export class AutomaticRuns {
 private stopped = false;
 private timer: unknown;
 private readonly active = new Set<string>();
 constructor(private readonly deps: AutomaticRunsDeps) {}
 private open(): boolean { return !this.stopped && this.deps.isOpen(); }
 private rows(where: string, args: string[] = []): AutomaticRun[] {
  if (!this.open()) return [];
  return (this.deps.db.prepare(`SELECT * FROM janitor_runs WHERE ${where} ORDER BY created_at, id`).all(...args) as { id: string; payload: string; preview: string; result: string; state: string; created_at: string; ended_at: string | null; status_delivered: number; report_delivered: number }[]).map(r => automaticRunSchema.parse({ id: r.id, payload: JSON.parse(r.payload), preview: JSON.parse(r.preview), result: JSON.parse(r.result), state: r.state, createdAt: r.created_at, ...(r.ended_at === null ? {} : { endedAt: r.ended_at }), statusDelivered: r.status_delivered === 1, reportDelivered: r.report_delivered === 1 }));
 }
 begin(payload: CleanupPayload, preview: CleanupPreview): string {
  if (!this.open()) throw new Error('Janitor closed');
  const run = automaticRunSchema.parse({ id: `janrun_${randomUUID()}`, payload, preview, result: { outcomes: [] }, state: 'running', createdAt: this.deps.now().toISOString(), statusDelivered: false, reportDelivered: false });
  this.deps.db.prepare("INSERT INTO janitor_runs (id, rule_id, payload, preview, result, state, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?)").run(run.id, payload.ruleId, JSON.stringify(run.payload), JSON.stringify(run.preview), JSON.stringify(run.result), run.createdAt);
  this.active.add(run.id);
  return run.id;
 }
 save(runId: string, result: CleanupResult): void {
  if (!this.open()) return;
  const prior = this.rows('id = ?', [runId])[0];
  if (!prior || prior.state !== 'running') throw new Error('Run is not running');
  const run = automaticRunSchema.parse({ ...prior, result });
  this.deps.db.prepare('UPDATE janitor_runs SET result = ? WHERE id = ?').run(JSON.stringify(run.result), runId);
 }
 finish(runId: string): void {
  if (!this.open()) return;
  this.active.delete(runId);
  const run = this.rows('id = ?', [runId])[0];
  if (!run || run.payload.matches.some(m => !run.result.outcomes.some(o => o.nodeId === m.nodeId))) throw new Error('Incomplete run');
  this.deps.db.prepare("UPDATE janitor_runs SET state = 'ended', ended_at = ?, report_delivered = ? WHERE id = ? AND state = 'running'").run(this.deps.now().toISOString(), this.needsReport(run) ? 0 : 1, runId);
  this.publish();
 }
 recover(): void {
  if (!this.open()) return;
  this.active.clear();
  this.publish();
 }
 named(): readonly string[] {
  const names: string[] = [];
  for (const run of this.rows("created_at > ? OR state = 'running' OR status_delivered = 0 OR report_delivered = 0", [new Date(this.deps.now().getTime() - PROPOSAL_LIFE_MS).toISOString()])) {
   const recent = Date.parse(run.createdAt) > this.deps.now().getTime() - PROPOSAL_LIFE_MS;
   if (recent || !run.statusDelivered || (this.needsReport(run) && !run.reportDelivered) || run.state === 'running') names.push(...run.payload.matches.map(m => m.nodeId));
  }
  return names;
 }
 private needsReport(run: AutomaticRun): boolean { return run.state === 'interrupted' || run.result.outcomes.some(o => o.outcome === 'failed' || o.outcome === 'skipped' || o.branchFailed === true); }
 publish(): void {
  if (!this.open()) return;
  let pending = true;
  try {
   for (let run of this.rows("state = 'running' OR status_delivered = 0 OR report_delivered = 0")) {
    if (!this.open()) return;
    if (run.state === 'running') {
     if (this.active.has(run.id)) continue;
     this.deps.db.prepare("UPDATE janitor_runs SET state = 'interrupted', ended_at = ? WHERE id = ?").run(this.deps.now().toISOString(), run.id);
     run = { ...run, state: 'interrupted' };
    }
    try { if (!run.statusDelivered) this.postStatus(run); } catch (error) { if (this.open()) this.deps.log('Could not deliver cleanup status', error); }
    if (!this.open()) return;
    try { if (!run.reportDelivered && this.needsReport(run)) this.postReport(run); } catch (error) { if (this.open()) this.deps.log('Could not deliver cleanup report', error); }
   }
   pending = this.rows("state = 'running' OR status_delivered = 0 OR report_delivered = 0").some(r => !this.active.has(r.id));
  } catch (error) { if (this.open()) this.deps.log('Could not read cleanup journal; automatic cleanup is blocked', error); }
  finally {
   if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
   this.timer = undefined;
   if (this.open() && pending) this.timer = this.deps.timers.setTimeout(() => { this.timer = undefined; if (this.open()) this.publish(); }, SWEEP_MS);
  }
 }
 private postReport(run: AutomaticRun): void {
  this.deps.proposals.reportCleanup({ proposalId: run.id.replace('janrun_', 'prop_'), payload: run.payload, preview: run.preview, result: run.result, ...(run.state === 'interrupted' ? { code: 'interrupted' as const } : {}) });
  if (this.open()) this.deps.db.prepare('UPDATE janitor_runs SET report_delivered = 1 WHERE id = ?').run(run.id);
 }
 private postStatus(run: AutomaticRun): void { this.transaction(() => this.writeStatus(run)); }
 private writeStatus(run: AutomaticRun): void {
  const payload = automaticStatusSchema.parse({ kind: 'janitor-run', version: 1, runId: run.id, payload: run.payload, preview: run.preview, result: run.result, interrupted: run.state === 'interrupted' });
  this.deps.inbox.post({ kind: 'status', folderId: null, urgency: 'low', source: 'app', textAuthor: 'app', origin: `janitor:${run.payload.subject}`, message: messageFrom(payload.interrupted ? 'Automatic cleanup was interrupted' : 'Automatic cleanup finished'), payload });
  this.deps.db.prepare('UPDATE janitor_runs SET status_delivered = 1 WHERE id = ?').run(run.id);
 }
 private transaction(write: () => void): void {
  const { db, inbox } = this.deps;
  db.exec('BEGIN');
  const hold = inbox.holdEvents?.();
  try { write(); db.exec('COMMIT'); }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); hold?.discard(); throw error; }
  hold?.release();
 }
 stop(): void { this.stopped = true; if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer); this.timer = undefined; }
}
