import { randomUUID } from 'node:crypto';
import type { Database } from '../store';
import { CommandError } from '../commands/types';
import type { InboxEvent, InboxService } from '../inbox/types';
import type { EventHold } from '../inbox/SqliteInboxService';
import type { Timers } from '../inbox/ViewTracker';
import { startRetention } from '../inbox/retention';
import { messageFrom } from '../inbox/itemText';
import type { ReaderService, ReaderSuggestion } from '../readers/types';
import type { NodeId } from '../tree/types';
import { payloadSchemas, previewSchemas, resultSchemas, previewFits, proposalRevision } from './schemas';
import { PENDING_PROPOSALS_MAX, PROPOSAL_LIFE_MS, type ProposalService, type ProposalContents, type ProposalKind, type ProposalPerformer, type ProposalRecord, type ProposalEvent, type ProposalState, type ProposalCode } from './types';

export interface ProposalStoreDeps {
  readonly db: Database;
  readonly inbox: InboxService & { holdEvents?(): EventHold };
  readonly emit: (event: ProposalEvent) => void;
  readonly now: () => Date;
  readonly timers: Timers;
  readonly log: (message: string, error?: unknown) => void;
}
interface Row {
  id: string; kind: ProposalKind; origin: 'assistant' | 'janitor'; payload: string; preview: string;
  result: string | null; state: ProposalState; code: ProposalCode | null; item_id: string | null; created_at: string; ended_at: string | null;
}
interface Ending { readonly state: ProposalState; readonly code?: ProposalCode }
/** The nodes that the matches of a cleanup proposal name, those that go with a match included. */
const CLEANUP_NODES = `(SELECT json_extract(match.value, '$.nodeId') AS id FROM json_each(proposals.payload, '$.matches') AS match
  UNION SELECT gone.value FROM json_each(proposals.payload, '$.matches') AS match, json_each(match.value, '$.removes') AS gone)`;

export class ProposalStore implements ProposalService {
  private performers = new Map<ProposalKind, ProposalPerformer<ProposalKind>>();
  private reader: ReaderService['suggestion'] | undefined;
  private timer: unknown;
  private retention: (() => void) | undefined;
  private disposed = false;
  private waiters = new Set<() => void>();
  constructor(private readonly deps: ProposalStoreDeps) {}
  register<K extends ProposalKind>(kind: K, performer: ProposalPerformer<K>): void {
    if (this.performers.has(kind)) throw new Error('Performer already registered');
    this.performers.set(kind, performer as ProposalPerformer<ProposalKind>);
  }
  connectReaders(suggestion: ReaderService['suggestion']): void { this.reader = suggestion; }
  suggestion(runId: string): ReaderSuggestion | undefined { return this.reader?.(runId); }
  private rows(): Row[] { return this.deps.db.prepare('SELECT * FROM proposals ORDER BY created_at DESC, rowid DESC').all() as unknown as Row[]; }
  private row(id: string): Row | undefined { return this.deps.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Row | undefined; }
  private read(row: Row): ProposalRecord | undefined {
    try {
      const payload = payloadSchemas[row.kind].parse(JSON.parse(row.payload));
      const preview = previewSchemas[row.kind].parse(JSON.parse(row.preview));
      if (!previewFits(row.kind, preview, payload)) throw new Error('Invalid preview');
      const result = row.result === null ? undefined : resultSchemas[row.kind].parse(JSON.parse(row.result));
      return { proposalId: row.id, kind: row.kind, origin: row.origin, payload, preview, state: row.state, revision: proposalRevision(preview, payload), createdAt: row.created_at,
        ...(result === undefined ? {} : { result }), ...(row.code === null ? {} : { code: row.code }), ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
      } as ProposalRecord;
    } catch { this.deps.log(`Unreadable proposal ${row.id}`); return undefined; }
  }
  list(filter?: { readonly state?: ProposalState; readonly kind?: ProposalKind }): readonly ProposalRecord[] {
    return this.rows().filter(row => (!filter?.state || filter.state === row.state) && (!filter?.kind || filter.kind === row.kind)).flatMap(row => { const record = this.read(row); return record ? [record] : []; });
  }
  hasRejectedCleanup(nodeIds: readonly NodeId[]): boolean {
    return this.deps.db.prepare(`SELECT 1 FROM proposals WHERE kind = 'cleanup' AND state = 'rejected'
      AND EXISTS (SELECT 1 FROM ${CLEANUP_NODES} WHERE id IN (SELECT value FROM json_each(?))) LIMIT 1`).get(JSON.stringify(nodeIds)) !== undefined;
  }
  async create<K extends ProposalKind>(kind: K, origin: 'janitor' | 'assistant', input: ProposalContents[K]['payload'], folderId: NodeId | null): Promise<{ readonly proposalId: string }> {
    try { return await this.createRecord(kind, origin, input, folderId); }
    catch (error) { this.deps.log('Could not create proposal', error); throw error; }
  }
  private async createRecord<K extends ProposalKind>(kind: K, origin: 'janitor' | 'assistant', input: ProposalContents[K]['payload'], folderId: NodeId | null): Promise<{ readonly proposalId: string }> {
    const performer = this.performers.get(kind);
    if (!performer || this.disposed) throw new CommandError('refused', 'This proposal kind is unavailable.');
    const payload = payloadSchemas[kind].parse(input);
    const proposed = await performer.preview(payload);
    if (proposed === 'assistant_off' || this.disposed) throw new CommandError('refused', 'The assistant is off.');
    const preview = previewSchemas[kind].parse(proposed);
    if (!previewFits(kind, preview, payload)) throw new CommandError('invalid_input', 'The preview does not match the proposal.');
    const proposalId = `prop_${randomUUID()}`;
    const { db, inbox } = this.deps;
    this.transaction(() => {
      const count = (db.prepare("SELECT count(*) AS n FROM proposals WHERE origin = 'assistant' AND state = 'pending'").get() as { n: number }).n;
      if (origin === 'assistant' && count >= PENDING_PROPOSALS_MAX) throw new CommandError('limit_reached', 'Too many proposals await a decision.');
      const item = inbox.post({ kind: 'approval', folderId, message: messageFrom(preview.line), payload: { proposalId }, textAuthor: 'app', source: 'app', urgency: 'normal', origin: kind === 'cleanup' ? `janitor:${(payload as ProposalContents['cleanup']['payload']).subject}` : `assistant:${kind}` }).item;
      db.prepare("INSERT INTO proposals (id, kind, origin, payload, preview, state, item_id, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)").run(proposalId, kind, origin, JSON.stringify(payload), JSON.stringify(preview), item.id, this.deps.now().toISOString());
    });
    this.changed(this.row(proposalId)!);
    this.arm();
    return { proposalId };
  }
  reportCleanup(input: import('./types').CleanupReport): { readonly proposalId: string } {
    if (this.disposed) throw new Error('Proposal store closed');
    const { proposalId } = input;
    if (!/^prop_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(proposalId) || (input.code !== undefined && input.code !== 'interrupted')) throw new Error('Invalid cleanup report');
    const payload = payloadSchemas.cleanup.parse(input.payload);
    const capturedPreview = previewSchemas.cleanup.parse(input.preview);
    const result = resultSchemas.cleanup.parse(input.result);
    if (!previewFits('cleanup', capturedPreview, payload) || new Set(result.outcomes.map(o => o.nodeId)).size !== result.outcomes.length || result.outcomes.some(o => !payload.matches.some(m => m.nodeId === o.nodeId)) || (input.code !== 'interrupted' && payload.matches.some(m => !result.outcomes.some(o => o.nodeId === m.nodeId)))) throw new Error('Incomplete cleanup report');
    const state = input.code === 'interrupted' || result.outcomes.some(o => o.outcome === 'failed' || o.branchFailed === true) ? 'failed' : 'skipped';
    const preview = { ...capturedPreview, line: state === 'failed' ? 'Automatic cleanup needs your attention' : 'This cleanup kept the remaining work' };
    const existing = this.row(proposalId);
    if (existing) {
      if (existing.kind !== 'cleanup' || existing.origin !== 'janitor' || existing.state !== state || existing.code !== (input.code ?? null) || existing.payload !== JSON.stringify(payload) || existing.preview !== JSON.stringify(preview) || existing.result !== JSON.stringify(result)) throw new Error('Conflicting cleanup report');
      return { proposalId };
    }
    this.transaction(() => {
      const folderId = payload.folderId !== null && this.deps.db.prepare('SELECT id FROM tree_nodes WHERE id = ?').get(payload.folderId) ? payload.folderId : null;
      const item = this.deps.inbox.post({ kind: 'approval', folderId, message: messageFrom(state === 'failed' ? 'Automatic cleanup needs your attention' : 'This cleanup kept the remaining work'), payload: { proposalId }, textAuthor: 'app', source: 'app', urgency: 'normal', origin: `janitor:${payload.subject}` }).item;
      const now = this.deps.now().toISOString();
      this.deps.db.prepare("INSERT INTO proposals (id, kind, origin, payload, preview, result, state, code, item_id, created_at, ended_at) VALUES (?, 'cleanup', 'janitor', ?, ?, ?, ?, ?, ?, ?, ?)").run(proposalId, JSON.stringify(payload), JSON.stringify(preview), JSON.stringify(result), state, input.code ?? null, item.id, now, now);
    });
    this.changed(this.row(proposalId)!);
    return { proposalId };
  }
  start(): void {
    for (const row of this.rows()) {
      if (row.state === 'approved') this.end(row, 'failed', 'interrupted');
      else if (row.state === 'pending' && (!row.item_id || !this.deps.inbox.get(row.item_id) || this.deps.inbox.get(row.item_id)?.state === 'done')) this.end(row, 'rejected');
    }
    this.expire();
    this.retention?.();
    this.retention = startRetention({ inbox: { purgeDone: () => Number(this.deps.db.prepare(`DELETE FROM proposals WHERE state NOT IN ('pending', 'approved') AND item_id IS NULL AND ended_at <= ? AND NOT (kind = 'cleanup' AND state = 'rejected' AND EXISTS (SELECT 1 FROM ${CLEANUP_NODES} WHERE id IN (SELECT id FROM tree_nodes)))`).run(this.cutoff()).changes) }, now: this.deps.now, retentionDays: () => 7, timers: this.deps.timers, onError: error => this.deps.log('Proposal retention failed', error) });
  }
  onInboxEvent(event: InboxEvent): void {
    if (this.disposed || event.type !== 'inbox.item_changed' || event.item.state !== 'done') return;
    const row = this.deps.db.prepare("SELECT * FROM proposals WHERE item_id = ? AND state = 'pending'").get(event.item.id) as Row | undefined;
    if (row) this.end(row, 'rejected');
  }
  decide(proposalId: string, decision: { readonly kind: 'approve' | 'approve_always'; readonly revision: string } | { readonly kind: 'reject' } | { readonly kind: 'keep'; readonly nodeIds: readonly NodeId[] }): { readonly state: ProposalState } {
    const row = this.row(proposalId);
    const record = row && this.read(row);
    if (!row || !record) throw new CommandError('not_found', 'No such proposal.');
    const performer = this.performers.get(row.kind);
    const approving = decision.kind === 'approve' || decision.kind === 'approve_always';
    if (decision.kind === 'approve_always' && record.kind !== 'cleanup') throw new CommandError('invalid_input', 'Standing approval requires cleanup.');
    if (this.disposed) throw new CommandError('refused', 'This proposal kind is unavailable.');
    if (approving && decision.revision !== record.revision) throw new CommandError('refused', 'The card changed. Read it again.');
    if (decision.kind === 'keep' && record.kind !== 'cleanup') throw new CommandError('invalid_input', 'Keep requires a cleanup.');
    if (row.state !== 'pending') return { state: row.state };
    if (row.created_at <= this.cutoff()) { this.end(row, 'expired'); return { state: 'expired' }; }
    if (decision.kind === 'approve_always' && record.kind === 'cleanup' && record.preview.alwaysRule === undefined) throw new CommandError('refused', 'Read the complete rule before choosing automatic cleanup.');
    if (!performer) throw new CommandError('refused', 'This proposal kind is unavailable.');
    if (decision.kind === 'reject') { this.end(row, 'rejected'); return { state: 'rejected' }; }
    if (decision.kind === 'keep') {
      if (record.kind !== 'cleanup' || !decision.nodeIds.length || decision.nodeIds.some(id => !record.payload.matches.some(match => match.nodeId === id))) throw new CommandError('invalid_input', 'Keep requires matches of this cleanup.');
      const outcomes = [...(record.result?.outcomes ?? [])];
      for (const nodeId of new Set(decision.nodeIds)) if (!outcomes.some(outcome => outcome.nodeId === nodeId)) outcomes.push({ nodeId, outcome: 'kept' });
      const complete = record.payload.matches.every(match => outcomes.some(outcome => outcome.nodeId === match.nodeId));
      this.transaction(() => {
        this.save(row, { outcomes });
        try { performer.keep?.(record.payload, decision.nodeIds); }
        catch (error) { this.deps.log('Could not keep matches', error); throw new CommandError('failed', 'The matches could not be kept.'); }
        if (complete) this.writeEnd(row, 'skipped', undefined, true);
      });
      this.changed({ ...row, state: complete ? 'skipped' : 'pending' });
      this.arm();
      return { state: complete ? 'skipped' : 'pending' };
    }
    let claimed = false;
    this.transaction(() => {
      claimed = Boolean(this.deps.db.prepare("UPDATE proposals SET state = 'approved', decided_at = ? WHERE id = ? AND state = 'pending' AND created_at > ?").run(this.deps.now().toISOString(), proposalId, this.cutoff()).changes);
      if (claimed) {
        if (decision.kind === 'approve_always' && performer.always?.(record.payload) !== true) throw new CommandError('refused', 'The rule changed; look at it again');
      }
    });
    if (claimed) {
      this.changed({ ...row, state: 'approved' });
      this.arm();
      void Promise.resolve().then(() => this.perform(row, record, performer));
    }
    return { state: this.row(proposalId)!.state };
  }
  private async perform(row: Row, record: ProposalRecord, performer: ProposalPerformer<ProposalKind>): Promise<void> {
    if (this.disposed) return;
    let ending: Ending;
    try { ending = await this.performed(row, record, performer); }
    catch (error) {
      if (this.disposed) return;
      this.deps.log(`Proposal failed ${row.id}`, error);
      ending = { state: 'failed', code: 'internal' };
    }
    try { this.end(row, ending.state, ending.code); }
    // The saved outcomes stay as they are, and the next start turns the approved row into `interrupted`.
    catch (error) { this.deps.log(`Could not end proposal ${row.id}`, error); }
  }
  /** Checks the card again, performs the work and says how the proposal ends. After a dispose the answer has no effect. */
  private async performed(row: Row, record: ProposalRecord, performer: ProposalPerformer<ProposalKind>): Promise<Ending> {
    if (record.kind !== 'cleanup') {
      const preview = await performer.preview(record.payload);
      if (this.disposed || preview === 'assistant_off') return { state: 'skipped', code: 'assistant_off' };
      if (proposalRevision(preview, record.payload) !== record.revision) return { state: 'skipped', code: 'changed_after_card' };
    }
    await performer.perform(record.payload, record.result, result => this.save(row, result));
    if (this.disposed) return { state: 'skipped' };
    const result = this.row(row.id)?.result;
    const outcomes = result === null || result === undefined ? [] : resultSchemas[row.kind].parse(JSON.parse(result)).outcomes;
    const failed = outcomes.some(outcome => outcome.outcome === 'failed');
    const done = outcomes.some(outcome => outcome.outcome === 'done' || outcome.outcome === 'cleaned' || ('worktree' in outcome && outcome.worktree === 'removed'));
    return { state: failed ? 'failed' : done ? 'performed' : 'skipped' };
  }
  private save(row: Row, result: ProposalContents[ProposalKind]['result']): void {
    if (this.disposed) return;
    const parsed = resultSchemas[row.kind].parse(result);
    this.deps.db.prepare('UPDATE proposals SET result = ? WHERE id = ?').run(JSON.stringify(parsed), row.id);
  }
  private end(row: Row, state: ProposalState, code?: ProposalCode, kept = false): void {
    if (this.disposed) return;
    this.transaction(() => this.writeEnd(row, state, code, kept));
    this.changed({ ...row, state });
    this.arm();
  }
  /** Writes the row and its item together, and holds the inbox events until the commit. */
  private transaction(write: () => void): void {
    const { db, inbox } = this.deps;
    // A BEGIN fails inside the transaction of a caller, which is not this store's to roll back.
    db.exec('BEGIN');
    const hold = inbox.holdEvents?.();
    try {
      write();
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      hold?.discard();
      throw error;
    }
    hold?.release();
  }
  private writeEnd(row: Row, state: ProposalState, code?: ProposalCode, kept = false): void {
    this.deps.db.prepare('UPDATE proposals SET state = ?, code = ?, ended_at = ? WHERE id = ?').run(state, code ?? null, this.deps.now().toISOString(), row.id);
    const item = row.item_id === null ? undefined : this.deps.inbox.get(row.item_id);
    if (item) {
      const resolution = kept ? 'acted' : state === 'performed' ? 'approved' : state === 'rejected' ? 'denied' : state === 'expired' ? 'expired' : undefined;
      if (resolution && item.state !== 'done') this.deps.inbox.resolve(item.id, resolution);
      else if (!resolution && item.state === 'done') { this.deps.inbox.reopen(item.id); this.deps.inbox.markUnread(item.id); }
    }
  }
  private changed(row: Row): void {
    this.deps.emit({ type: 'proposal.changed', proposalId: row.id, kind: row.kind, origin: row.origin, state: row.state });
    for (const check of [...this.waiters]) check();
  }
  private cutoff(): string { return new Date(this.deps.now().getTime() - PROPOSAL_LIFE_MS).toISOString(); }
  private expire(fromTimer = false): void {
    for (const row of this.rows()) {
      if (row.state !== 'pending' || row.created_at > this.cutoff()) continue;
      try { this.end(row, 'expired'); }
      catch (error) {
        if (!fromTimer) throw error;
        this.deps.log(`Could not expire proposal ${row.id}`, error);
      }
    }
    this.arm();
  }
  private arm(): void {
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    const row = this.deps.db.prepare("SELECT min(created_at) AS at FROM proposals WHERE state = 'pending'").get() as { at: string | null };
    if (row.at !== null) {
      const wait = Date.parse(row.at) + PROPOSAL_LIFE_MS - this.deps.now().getTime();
      this.timer = this.deps.timers.setTimeout(() => this.expire(true), wait <= 0 ? 60_000 : wait);
    }
  }
  waitForEnd(proposalId: string, waitSeconds: number, signal: AbortSignal | undefined): Promise<ProposalRecord | undefined> {
    const current = (): ProposalRecord | undefined => { if (this.disposed) return undefined; const row = this.row(proposalId); return row && this.read(row); };
    const record = current();
    if (!record || !['pending', 'approved'].includes(record.state) || waitSeconds <= 0 || signal?.aborted) return Promise.resolve(record);
    return new Promise(resolve => {
      const finish = (): void => { this.deps.timers.clearTimeout(timer); this.waiters.delete(check); signal?.removeEventListener('abort', finish); resolve(current()); };
      const check = (): void => { const value = current(); if (!value || !['pending', 'approved'].includes(value.state)) finish(); };
      const timer = this.deps.timers.setTimeout(finish, waitSeconds * 1000);
      this.waiters.add(check);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.retention?.();
    for (const check of [...this.waiters]) check();
  }
}
