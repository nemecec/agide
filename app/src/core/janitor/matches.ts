import type { Database } from '../store';
import { sealedFolderOf, type NodeId, type TreeNode, type TreeService } from '../tree';
import type { SessionService } from '../session/types';
import { defaultSessionCwd } from '../session/env';
import type { InboxService } from '../inbox/types';
import { proposalIdOf, type CleanupMatch, type JanitorCheck } from '../proposals/types';
import type { JanitorSubject } from '../assistant/types';
import type { TaskStartStore } from '../tasks/TaskStartStore';
import type { TaskStartRecord } from '../tasks/types';
import type { SqliteTabStore } from '../browser/SqliteBrowserStore';
import type { SwarmStore } from '../swarm/manager/SwarmStore';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION } from '../surfaces/types';
import { nearestReal, within } from './paths';
import { DAY_MS, REMOVED_NODES_MAX, type CleanupScope, type JanitorFacts, type LookOptions, type LookResult, type MatchLook, type WorktreeFacts, type WorktreeLook } from './types';

export interface MatchesDeps {
  hasView(leafId: NodeId): boolean;
  db: Database; tree: TreeService; sessions: Pick<SessionService, 'get' | 'list'>; inbox: Pick<InboxService, 'list'>;
  facts: JanitorFacts; tasks: TaskStartStore; tabs: SqliteTabStore; swarms: SwarmStore; worktrees: WorktreeLook;
  assistantFolder(): NodeId | undefined; setupFolder(): NodeId | undefined; now(): Date; env: NodeJS.ProcessEnv;
}
interface Target { readonly nodeId: NodeId; readonly since: string; readonly subtree: readonly TreeNode[]; readonly removes: readonly NodeId[]; readonly task?: TaskStartRecord }
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);

export class Matches implements MatchLook {
  constructor(private readonly deps: MatchesDeps) {}

  liveViewNodeIds(match: CleanupMatch): readonly NodeId[] {
    return match.removes.filter(id => { const node = this.deps.tree.get(id); return node?.kind === 'leaf' && node.surfaceType === SURFACE_BROWSER_TAB && this.deps.hasView(id); });
  }
  needsCard(match: CleanupMatch): 'live-view' | undefined {
    const tabs = match.removes.flatMap(id => { const node = this.deps.tree.get(id); return node?.kind === 'leaf' && node.surfaceType === SURFACE_BROWSER_TAB ? [node] : []; });
    const liveView = tabs.some(node => this.deps.hasView(node.id));
    if (liveView) return 'live-view';
    return undefined;
  }
  target(subject: JanitorSubject, nodeId: NodeId): Target | undefined {
    const { tree, sessions, db, facts, tasks, tabs } = this.deps;
    const node = tree.get(nodeId);
    if (!node) return undefined;
    const ended = (id: string): boolean => { const session = sessions.get(id); return session === undefined || session.status === 'exited'; };
    let task: TaskStartRecord | undefined;
    if (subject === 'ended-session') {
      if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_CLAUDE_SESSION || !ended(node.surfaceId)) return undefined;
      if (db.prepare('SELECT 1 FROM task_starts WHERE session_id = ? UNION ALL SELECT 1 FROM swarm_agents WHERE session_id = ?').get(node.surfaceId, node.surfaceId)) return undefined;
    } else if (subject === 'agent-tab') {
      if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_BROWSER_TAB) return undefined;
      const creator = tabs.load().find(tab => tab.leafId === nodeId)?.state.createdBy;
      if (creator === undefined || creator === 'user' || !ended(creator)) return undefined;
    } else {
      task = tasks.get(nodeId);
      if (node.kind !== 'folder' || task === undefined) return undefined;
      if (subject === 'empty-task-folder') { if (tree.children(nodeId).length) return undefined; }
      else if (!ended(task.sessionId)) return undefined;
      if (subject === 'merged-worktree' && (task.sourceKind !== 'pull-request' || task.repoPath === undefined || task.worktreePath === undefined)) return undefined;
    }
    const since = facts.since(nodeId, subject === 'empty-task-folder' ? 'empty' : 'ended');
    if (since === undefined) return undefined;
    const subtree = tree.list().filter(child => tree.isWithin(child.id, nodeId));
    const removes = subject === 'merged-worktree' ? [] : [nodeId, ...subtree.filter(child => child.id !== nodeId).map(child => child.id).sort()];
    return { nodeId, since, subtree, removes, ...(task === undefined ? {} : { task }) };
  }

  candidates(scope: CleanupScope): readonly NodeId[] {
    const cutoff = new Date(this.deps.now().getTime() - scope.afterDays * DAY_MS).toISOString();
    const rows = this.deps.db.prepare('SELECT node_id FROM janitor_since WHERE state = ? AND since <= ? ORDER BY since, node_id').all(scope.subject === 'empty-task-folder' ? 'empty' : 'ended', cutoff) as { node_id: string }[];
    return rows.filter(row => (scope.folderId === null || this.deps.tree.isWithin(row.node_id, scope.folderId)) && this.target(scope.subject, row.node_id) !== undefined).map(row => row.node_id);
  }

  refs(nodeIds: readonly NodeId[]): readonly string[] {
    return [...new Set(nodeIds.flatMap(id => { const task = this.deps.tasks.get(id); return task?.sourceKind === 'pull-request' ? [task.sourceRef] : []; }))];
  }

  async look(scope: Pick<CleanupScope, 'subject' | 'afterDays'>, nodeId: NodeId, options: LookOptions): Promise<LookResult | undefined> {
    if (!options.isOpen()) return undefined;
    const cutoff = new Date(this.deps.now().getTime() - scope.afterDays * DAY_MS).toISOString();
    const target = this.target(scope.subject, nodeId);
    if (target === undefined || target.since > cutoff) return undefined;
    const kept = this.heldBy(scope.subject, target);
    if (kept !== undefined) return { kept };
    const { task } = target;
    if (task !== undefined && (task.repoPath === undefined) !== (task.worktreePath === undefined)) return { kept: 'clean' };
    let worktree: WorktreeFacts | undefined;
    let checkedHead: string | undefined;
    if (task?.repoPath !== undefined && task.worktreePath !== undefined) {
      let there: boolean;
      try { there = await this.deps.worktrees.exists(task.worktreePath); } catch { return options.isOpen() ? { kept: 'clean' } : undefined; }
      if (!options.isOpen()) return undefined;
      if (there ? scope.subject === 'empty-task-folder' : scope.subject === 'merged-worktree') return undefined;
      if (there) {
        const result = await this.deps.worktrees.check(task, {
          reads: options.reads,
          ...(scope.subject === 'merged-worktree' ? { mergedBefore: cutoff } : {}),
          ...(options.unchangedSince === undefined ? {} : { unchangedSince: options.unchangedSince }),
        });
        if (!options.isOpen()) return undefined;
        if (!result.ok) return { kept: result.check };
        worktree = result.worktree;
        checkedHead = result.head;
      }
    }
    const match: CleanupMatch = { nodeId, removes: target.removes, since: target.since, ...(worktree === undefined ? {} : { worktree }), ...this.directoryStays(task) };
    if (!options.isOpen()) return undefined;
    const late = this.recheck(scope.subject, match);
    return late === undefined ? { match, ...(checkedHead === undefined ? {} : { checkedHead }) } : late === 'changed' ? undefined : { kept: late };
  }

  recheck(subject: JanitorSubject, match: Pick<CleanupMatch, 'nodeId' | 'since' | 'removes'>): JanitorCheck | 'changed' | undefined {
    const target = this.target(subject, match.nodeId);
    if (target === undefined || target.since !== match.since || !same(target.removes, match.removes)) return 'changed';
    return this.heldBy(subject, target);
  }

  private heldBy(subject: JanitorSubject, target: Target): JanitorCheck | undefined {
    const checks: readonly (readonly [JanitorCheck, () => boolean])[] = [
      ['protected', () => this.isProtected(target)],
      ['quiet', () => this.isUsed(target)],
      ['content', () => target.removes.length > REMOVED_NODES_MAX || ((subject === 'finished-task' || subject === 'empty-task-folder') && this.holdsMore(target))],
    ];
    for (const [name, held] of checks) { try { if (held()) return name; } catch { return name; } }
    return undefined;
  }

  private isProtected(target: Target): boolean {
    const { tree } = this.deps;
    const ids = new Set(target.subtree.map(node => node.id));
    return sealedFolderOf(tree, target.nodeId) !== undefined ||
      [this.deps.assistantFolder(), this.deps.setupFolder()].some(id => id !== undefined && tree.isWithin(target.nodeId, id)) ||
      this.deps.db.prepare('SELECT 1 FROM tree_nodes WHERE is_project = 1 AND id IN (SELECT value FROM json_each(?))').get(JSON.stringify([...ids])) !== undefined ||
      this.deps.facts.kept().some((id) => ids.has(id));
  }

  private isUsed(target: Target): boolean {
    const ids = new Set(target.subtree.map(node => node.id));
    const sessionIds = new Set(target.subtree.flatMap(node => node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION ? [node.surfaceId] : []));
    const { task } = target;
    if (task) sessionIds.add(task.sessionId);
    const sessions = this.deps.sessions.list();
    if (sessions.some(session => session.status !== 'exited' && (ids.has(session.folderId) || sessionIds.has(session.id)))) return true;
    const open = this.deps.inbox.list({ states: ['new', 'seen', 'snoozed'], kinds: ['approval', 'input', 'review'] })
      .filter((item) => !(proposalIdOf(item) !== undefined && item.origin.startsWith('janitor:')));
    if (open.some(item => (item.sessionId !== undefined && sessionIds.has(item.sessionId)) || (item.folderId !== null && ids.has(item.folderId)) || (item.linkNodeId !== undefined && ids.has(item.linkNodeId)))) return true;
    const swarms = this.deps.swarms.swarms();
    if (swarms.some(swarm => swarm.folder_id !== null && ids.has(swarm.folder_id))) return true;
    if (task?.worktreePath === undefined) return false;
    const root = nearestReal(task.worktreePath);
    const users = [
      ...sessions.filter((session) => session.id !== task.sessionId).map((session) => session.cwd),
      ...swarms.flatMap((swarm) => [swarm.repo_path, ...this.deps.swarms.agents(swarm.id).map((agent) => agent.cwd)]),
      ...this.paths('SELECT repo_path AS path FROM task_starts WHERE folder_id <> ? AND folder_id IN (SELECT id FROM tree_nodes)', task.folderId),
      ...this.paths("SELECT repo_path AS path FROM review_changesets WHERE merged_commit IS NULL AND state NOT IN ('rejected', 'superseded')"),
      ...this.paths('SELECT real_path AS path FROM mounts'),
    ];
    return users.some((path) => path !== null && within(nearestReal(path), root));
  }

  private paths(sql: string, ...args: string[]): (string | null)[] { return (this.deps.db.prepare(sql).all(...args) as { path: string | null }[]).map(row => row.path); }

  private holdsMore(target: Target): boolean {
    if (target.subtree.some(node => node.id !== target.nodeId && !(node.kind === 'leaf' && (node.surfaceType === SURFACE_BROWSER_TAB || (node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === target.task?.sessionId))))) return true;
    const ids = JSON.stringify(target.subtree.map(node => node.id));
    return ['coord_resources', 'inbox_views', 'janitor_rules'].some(table => this.deps.db.prepare(`SELECT 1 FROM ${table} WHERE folder_id IN (SELECT value FROM json_each(?))`).get(ids) !== undefined);
  }

  private directoryStays(task: TaskStartRecord | undefined): Pick<CleanupMatch, 'directoryStays'> {
    return task === undefined || task.repoPath !== undefined ? {} : { directoryStays: this.deps.sessions.get(task.sessionId)?.cwd ?? defaultSessionCwd(task.folderId, this.deps.env) };
  }
}
