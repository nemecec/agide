import type { CleanupPayload } from '../proposals/types';
import { randomUUID } from 'node:crypto';
import type { Database } from '../store';
import type { TreeService, TreeEvent, NodeId } from '../tree/types';
import type { SessionService, SessionEvent } from '../session/types';
import type { SqliteTabStore } from '../browser/SqliteBrowserStore';
import { CommandError } from '../commands/types';
import type { CleanupRecovery, CleanupScope, JanitorFacts, JanitorRule, SinceState } from './types';
type RuleRow = {
  id: string;
  subject: JanitorRule['subject'];
  folder_id: string | null;
  after_days: number;
  approval: JanitorRule['approval'];
  enabled: number;
  created_by: JanitorRule['createdBy'];
  created_at: string;
  rank: number;
};
const ruleOf = (r: RuleRow): JanitorRule => ({
  id: r.id,
  subject: r.subject,
  folderId: r.folder_id,
  afterDays: r.after_days,
  approval: r.approval,
  enabled: r.enabled === 1,
  createdBy: r.created_by,
  createdAt: r.created_at,
  rank: r.rank
});
export class JanitorStore implements JanitorFacts {
  constructor(private readonly deps: {
    readonly db: Database;
    readonly tree: TreeService;
    readonly sessions: Pick<SessionService, 'get'>;
    readonly tabs: Pick<SqliteTabStore, 'load'>;
    readonly now: () => Date;
  }) {}
  beginRemoval(path: string): void {
    this.deps.db.prepare('INSERT INTO janitor_removals (path) VALUES (?)').run(path);
  }
  endRemoval(path: string): void {
    this.deps.db.prepare('DELETE FROM janitor_removals WHERE path = ?').run(path);
  }
  recoverRemovals(): readonly CleanupRecovery[] {
    return this.deps.db.prepare('SELECT path FROM janitor_removals').all() as unknown as CleanupRecovery[];
  }
  rules(): readonly JanitorRule[] {
    return (this.deps.db.prepare('SELECT * FROM janitor_rules ORDER BY rank').all() as RuleRow[]).map(ruleOf);
  }
  rule(id: string): JanitorRule | undefined {
    const row = this.deps.db.prepare('SELECT * FROM janitor_rules WHERE id = ?').get(id) as RuleRow | undefined;
    return row && ruleOf(row);
  }
  private require(id: string): JanitorRule {
    const rule = this.rule(id);
    if (!rule) throw new CommandError('not_found', 'No such cleanup rule.');
    return rule;
  }
  add(scope: CleanupScope, createdBy: JanitorRule['createdBy'], approval: JanitorRule['approval'] = 'ask'): JanitorRule {
    if (createdBy === 'assistant_proposal' && approval !== 'ask') throw new CommandError('refused', 'Only the user may grant automatic cleanup.');
    const id = 'jan_' + randomUUID();
    this.deps.db.prepare("INSERT INTO janitor_rules (id, subject, folder_id, after_days, approval, created_by, created_at, rank) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(rank), -1) + 1 FROM janitor_rules))").run(id, scope.subject, scope.folderId, scope.afterDays, approval, createdBy, this.deps.now().toISOString());
    return this.require(id);
  }
  revision(id: string): number | undefined {
    return (this.deps.db.prepare('SELECT revision FROM janitor_rules WHERE id = ?').get(id) as { revision: number } | undefined)?.revision;
  }
  always(payload: CleanupPayload): boolean {
    const rule = this.rule(payload.ruleId);
    if (!rule || !rule.enabled || rule.subject !== payload.subject || rule.folderId !== payload.folderId || rule.afterDays !== payload.afterDays) return false;
    this.deps.db.prepare("UPDATE janitor_rules SET approval = 'always', revision = revision + 1 WHERE id = ?").run(rule.id);
    return true;
  }
  update(id: string, change: Partial<Pick<CleanupScope, 'folderId' | 'afterDays'>> & { readonly approval?: JanitorRule['approval'] }): JanitorRule {
    const prior = this.require(id);
    const rule = { ...prior, ...change };
    const scopeChanged = rule.folderId !== prior.folderId || rule.afterDays !== prior.afterDays;
    if (scopeChanged && change.approval === 'always' && (change.folderId === undefined || change.afterDays === undefined)) throw new CommandError('refused', 'Read the complete rule before choosing automatic cleanup.');
    const approval = change.approval ?? (scopeChanged ? 'ask' : prior.approval);
    this.deps.db.prepare('UPDATE janitor_rules SET folder_id = ?, after_days = ?, approval = ?, revision = revision + 1 WHERE id = ?').run(rule.folderId, rule.afterDays, approval, id);
    return this.require(id);
  }
  setEnabled(id: string, enabled: boolean): JanitorRule {
    this.require(id);
    this.deps.db.prepare('UPDATE janitor_rules SET enabled = ?, revision = revision + 1 WHERE id = ?').run(Number(enabled), id);
    return this.require(id);
  }
  delete(id: string): void {
    this.require(id);
    this.deps.db.prepare('DELETE FROM janitor_rules WHERE id = ?').run(id);
  }
  keep(nodeIds: readonly NodeId[]): void {
    const put = this.deps.db.prepare('INSERT INTO janitor_kept (node_id, kept_at) SELECT id, ? FROM tree_nodes WHERE id = ? ON CONFLICT (node_id) DO NOTHING');
    for (const id of nodeIds) put.run(this.deps.now().toISOString(), id);
  }
  kept(): readonly NodeId[] {
    return (this.deps.db.prepare('SELECT node_id FROM janitor_kept ORDER BY kept_at, node_id').all() as {
      node_id: string;
    }[]).map(r => r.node_id);
  }
  unkeep(nodeIds: readonly NodeId[]): number {
    const remove = this.deps.db.prepare('DELETE FROM janitor_kept WHERE node_id = ?');
    return nodeIds.reduce((n, id) => n + Number(remove.run(id).changes), 0);
  }
  since(nodeId: NodeId, state: SinceState): string | undefined {
    return (this.deps.db.prepare('SELECT since FROM janitor_since WHERE node_id = ? AND state = ?').get(nodeId, state) as {
      since: string;
    } | undefined)?.since;
  }
  refresh(): void {
    const nodes = this.deps.tree.list();
    const tasks = new Map((this.deps.db.prepare('SELECT folder_id, session_id FROM task_starts').all() as {
      folder_id: string;
      session_id: string;
    }[]).map(r => [r.folder_id, r.session_id]));
    const tabs = new Map(this.deps.tabs.load().filter(t => t.state.createdBy !== 'user').map(t => [t.leafId, t.state.createdBy]));
    const parents = new Set(nodes.map(n => n.parentId));
    const wanted = new Map<string, Set<SinceState>>();
    const add = (id: string, state: SinceState): void => {
      const states = wanted.get(id) ?? new Set<SinceState>();
      states.add(state);
      wanted.set(id, states);
    };
    for (const node of nodes) {
      const sessionId = node.kind === 'folder' ? tasks.get(node.id) : node.surfaceType === 'claude-session' ? node.surfaceId : node.surfaceType === 'browser-tab' ? tabs.get(node.id) : undefined;
      if (sessionId) {
        const session = this.deps.sessions.get(sessionId);
        if (!session || session.status === 'exited') add(node.id, 'ended');
      }
      if (node.kind === 'folder' && tasks.has(node.id) && !parents.has(node.id)) add(node.id, 'empty');
    }
    const remove = this.deps.db.prepare('DELETE FROM janitor_since WHERE node_id = ? AND state = ?');
    for (const row of this.deps.db.prepare('SELECT node_id, state FROM janitor_since').all() as {
      node_id: string;
      state: SinceState;
    }[]) if (!wanted.get(row.node_id)?.has(row.state)) remove.run(row.node_id, row.state);
    const put = this.deps.db.prepare('INSERT INTO janitor_since (node_id, state, since) VALUES (?, ?, ?) ON CONFLICT (node_id, state) DO NOTHING');
    const now = this.deps.now().toISOString();
    for (const [id, states] of wanted) for (const state of states) put.run(id, state, now);
  }
  private forget(nodeId: NodeId): void {
    const remove = this.deps.db.prepare('DELETE FROM janitor_since WHERE node_id = ?');
    for (const node of this.deps.tree.list()) if (this.deps.tree.isWithin(node.id, nodeId)) remove.run(node.id);
  }
  onTree(event: TreeEvent): void {
    if (event.type === 'tree.node_renamed') return;
    if (event.type === 'tree.node_moved' && event.fromParentId !== event.node.parentId) this.forget(event.node.id);
    this.refresh();
  }
  onSession(event: SessionEvent): void {
    if (event.type === 'session.status_changed' && (event.previous === 'exited' || event.session.status === 'exited')) this.refresh();
  }
}
