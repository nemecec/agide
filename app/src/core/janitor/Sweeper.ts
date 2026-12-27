import type { AutomaticRuns } from './AutomaticRuns';
import type { Janitor } from './Janitor';
import type { CleanupPayload, CleanupPreview } from '../proposals/types';
import { automaticCardReason, sameAutomaticRule } from './automaticPolicy';
import { DAY_MS } from './types';
import type { TreeService, NodeId } from '../tree/types';
import type { Timers } from '../inbox/ViewTracker';
import { PROPOSAL_LIFE_MS, type ProposalService, type CleanupMatch, type JanitorCheck } from '../proposals/types';
import type { JanitorStore } from './JanitorStore';
import type { PullRequests } from './pullRequests';
import { FIRST_SWEEP_MS, SWEEP_MS, MATCHES_MAX, type CleanupScope, type MatchLook } from './types';

export interface SweeperDeps { readonly store: JanitorStore; readonly matches: MatchLook; readonly pullRequests: Pick<PullRequests, 'round'>; readonly proposals: Pick<ProposalService, 'create' | 'list'>; readonly tree: TreeService; readonly timers: Timers; readonly now: () => Date; readonly isOpen: () => boolean; readonly log: (message: string, error: unknown) => void; readonly janitor: Pick<Janitor, 'perform'>; readonly runs: AutomaticRuns; readonly hasRejectedCleanup: (nodeIds: readonly NodeId[]) => boolean; readonly needsCard: (match: CleanupMatch) => 'live-view' | undefined; readonly liveViewNodeIds: (match: CleanupMatch) => readonly NodeId[]; readonly preview: (payload: CleanupPayload) => CleanupPreview; }
export class Sweeper {
  private stopped = false;
  private timer: unknown;
  private running: Promise<readonly string[]> | undefined;
  private readonly startedAt: number;
  constructor(private readonly deps: SweeperDeps) { this.startedAt = deps.now().getTime(); }
  private readonly isOpen = (): boolean => !this.stopped && this.deps.isOpen();
  start(): void { this.arm(FIRST_SWEEP_MS); }
  rulesChanged(): void { this.arm(SWEEP_MS); }
  stop(): void { this.stopped = true; if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer); this.timer = undefined; }
  private arm(ms: number): void {
    if (!this.isOpen()) return;
    if (!this.deps.store.rules().some((rule) => rule.enabled)) {
      if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    this.timer ??= this.deps.timers.setTimeout(() => {
      this.timer = undefined;
      void this.sweep().catch((error: unknown) => { if (this.isOpen()) this.deps.log('The janitor could not sweep', error); }).finally(() => this.arm(SWEEP_MS));
    }, ms);
  }
  sweep(): Promise<readonly string[]> {
    this.running ??= this.run().finally(() => { this.running = undefined; });
    return this.running;
  }
  private async run(): Promise<readonly string[]> {
    const ids: string[] = [];
    if (!this.isOpen()) return ids;
    this.deps.runs.publish();
    this.deps.store.refresh();
    const rules = this.deps.store.rules().filter(rule => rule.enabled);
    if (!rules.length) return ids;
    const recent = (): string[] => [...this.deps.proposals.list({ kind: 'cleanup' }).filter(r => Date.parse(r.createdAt) > this.deps.now().getTime() - PROPOSAL_LIFE_MS).flatMap(r => r.kind === 'cleanup' ? r.payload.matches.map(m => m.nodeId) : []), ...this.deps.runs.named()];
    const named = recent();
    const overlaps = (nodeId: string, names: readonly string[]): boolean => names.some(id => id === nodeId || this.deps.tree.isWithin(id, nodeId) || this.deps.tree.isWithin(nodeId, id));
    const reads = this.deps.pullRequests.round(this.deps.matches.refs(rules.flatMap(rule => [...this.deps.matches.candidates(rule)])));
    for (const rule of rules) {
      if (!this.isOpen()) return ids;
      const revision = this.deps.store.revision(rule.id)!;
      let revoked = false;
      const allowed = (): boolean => {
        if (!this.isOpen()) return false;
        if (!sameAutomaticRule(rule, revision, this.deps.store.rule(rule.id), this.deps.store.revision(rule.id))) revoked = true;
        return !revoked;
      };
      const valid = (): boolean => {
        if (!this.isOpen()) return false;
        if (rule.approval === 'always') return allowed();
        const present = this.deps.store.rule(rule.id);
        return present?.enabled === true && JSON.stringify(present) === JSON.stringify(rule);
      };
      const matches: CleanupMatch[] = [];
      for (const nodeId of this.deps.matches.candidates(rule)) {
        if (!this.isOpen()) return ids;
        if (rule.approval === 'always' && !allowed()) break;
        if (overlaps(nodeId, named)) continue;
        try {
          const result = await this.deps.matches.look(rule, nodeId, { reads, isOpen: this.isOpen });
          if (!this.isOpen()) return ids;
          if (rule.approval === 'always' && !allowed()) break;
          if (result && 'match' in result) matches.push(result.match);
        } catch (error) { if (!this.isOpen()) return ids; this.deps.log('The janitor could not check a match', error); }
        if (matches.length === MATCHES_MAX) break;
      }
      if (!this.isOpen()) return ids;
      if (!valid()) continue;
      const currentNames = recent();
      const cards: CleanupMatch[] = [], automatic: CleanupMatch[] = [];
      for (const match of matches.filter(m => !overlaps(m.nodeId, currentNames))) {
        if (rule.approval === 'ask') { cards.push(match); continue; }
        const liveViewNodeIds = this.deps.liveViewNodeIds(match);
        const reviewReason = automaticCardReason(rule, match, this.startedAt, this.deps.needsCard(match), this.deps.hasRejectedCleanup([match.nodeId, ...match.removes]));
        const startupBacklog = !Number.isFinite(this.startedAt) || !Number.isFinite(Date.parse(match.since)) || Date.parse(match.since) + rule.afterDays * DAY_MS <= this.startedAt;
        const captured = { ...match, liveViewNodeIds, ...(reviewReason === undefined ? {} : { reviewReason }), ...(startupBacklog ? { startupBacklog: true as const } : {}) };
        (reviewReason === undefined ? automatic : cards).push(captured);
      }
      const payload = (batch: CleanupMatch[]): CleanupPayload => ({ ruleId: rule.id, subject: rule.subject, folderId: rule.folderId, afterDays: rule.afterDays, matches: batch });
      try {
        if (cards.length && valid()) {
          const { proposalId } = await this.deps.proposals.create('cleanup', 'janitor', payload(cards), rule.folderId);
          if (!this.isOpen()) return ids;
          ids.push(proposalId);
          named.push(...cards.map(m => m.nodeId));
        }
        if (automatic.length && valid()) {
          let batch = automatic;
          // Card previews may await. Refresh exclusions and live views before reserving work.
          while (batch.length && valid()) {
            const freshNames = recent();
            batch = batch.filter(m => !overlaps(m.nodeId, freshNames)).map(m => ({ ...m, liveViewNodeIds: this.deps.liveViewNodeIds(m) }));
            const lateCards = batch.filter(m => this.deps.needsCard(m) !== undefined).map(m => ({ ...m, reviewReason: 'live-view' as const }));
            if (!lateCards.length) break;
            const { proposalId } = await this.deps.proposals.create('cleanup', 'janitor', payload(lateCards), rule.folderId);
            if (!this.isOpen()) return ids;
            ids.push(proposalId);
            named.push(...lateCards.map(m => m.nodeId));
            batch = batch.filter(m => !lateCards.some(card => card.nodeId === m.nodeId));
          }
          if (!batch.length || !valid()) continue;
          const input = payload(batch);
          const preview = this.deps.preview(input);
          if (!allowed()) continue;
          const runId = this.deps.runs.begin(input, preview);
          named.push(...batch.map(m => m.nodeId));
          try {
            await this.deps.janitor.perform(input, undefined, result => this.deps.runs.save(runId, result), { allowed, needsCard: this.deps.needsCard });
            if (!this.isOpen()) return ids;
            this.deps.runs.finish(runId);
          } catch (error) {
            if (!this.isOpen()) return ids;
            this.deps.log('Automatic cleanup could not persist its result', error);
            this.deps.runs.recover();
            return ids;
          }
        }
      } catch (error) { if (!this.isOpen()) return ids; this.deps.log('The janitor could not record cleanup', error); }
    }
    return ids;
  }
  async preview(scope: CleanupScope): Promise<{ readonly matches: readonly CleanupMatch[]; readonly kept: readonly { readonly nodeId: NodeId; readonly check: JanitorCheck }[] }> {
    const matches: CleanupMatch[] = [];
    const kept: { nodeId: NodeId; check: JanitorCheck }[] = [];
    const empty = { matches: [], kept: [] };
    if (!this.isOpen()) return empty;
    this.deps.store.refresh();
    const candidates = this.deps.matches.candidates(scope);
    const reads = this.deps.pullRequests.round(this.deps.matches.refs(candidates));
    for (const nodeId of candidates) {
      if (!this.isOpen()) return empty;
      try {
        const result = await this.deps.matches.look(scope, nodeId, { reads, isOpen: this.isOpen });
        if (!this.isOpen()) return empty;
        if (result && 'match' in result) matches.push(result.match);
        else if (result) kept.push({ nodeId, check: result.kept });
      } catch (error) { if (!this.isOpen()) return empty; this.deps.log('The janitor could not check a match', error); kept.push({ nodeId, check: 'clean' }); }
      if (matches.length === MATCHES_MAX) break;
    }
    return { matches, kept };
  }
}
