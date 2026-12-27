import { statSync } from 'node:fs';
import type { CleanupMatch, CleanupOutcome, CleanupPayload, CleanupResult, JanitorCheck } from '../proposals/types';
import type { TreeService } from '../tree/types';
import type { LaunchContributor } from '../session/launchContributions';
import type { Timers } from '../inbox/ViewTracker';
import type { TaskStartStore } from '../tasks/TaskStartStore';
import { capLine, plainLine } from '../window/plainLine';
import { nearestReal, within } from './paths';
import { REMOVE_TIMEOUT_MS, STOPPED } from './checks';
import type { JanitorStore } from './JanitorStore';
import type { MatchLook, PullRequestReads, WorktreeLook } from './types';
export const HELD_TEXT = 'The janitor is removing the working folder of this session. Try again in a moment.';
export const QUIT_WAIT_MS = 5_000;
const NEVER = new Promise<never>(() => undefined);
export interface JanitorDeps {
  matches: MatchLook & {
    recheck(subject: CleanupPayload['subject'], match: CleanupMatch): JanitorCheck | 'changed' | undefined;
  };
  tree: Pick<TreeService, 'remove'>;
  tasks: Pick<TaskStartStore, 'get'>;
  worktrees: WorktreeLook;
  store: Pick<JanitorStore, 'keep' | 'beginRemoval' | 'endRemoval' | 'recoverRemovals'>;
  pullRequests: {
    fresh(): PullRequestReads;
  };
  timers: Timers;
  now(): Date;
  log(message: string, error: unknown): void;
}
export interface AutomaticCleanup {
  readonly allowed: () => boolean;
  readonly needsCard: (match: CleanupMatch) => 'live-view' | undefined;
}
class CleanupJournalError extends Error {
  constructor(readonly original: unknown) { super('Could not persist cleanup', { cause: original }); }
}
export class Janitor {
  private state: 'open' | 'stopping' | 'closed' = 'open';
  private queue: Promise<void> = Promise.resolve();
  private underWay: Promise<boolean> | undefined;
  private unreadableHolds = 0;
  private readonly holds = new Map<string, number>();
  private readonly recoveryTimers = new Set<unknown>();
  private stopping: Promise<void> | undefined;
  constructor(private readonly deps: JanitorDeps) {}
  contributor(): LaunchContributor {
    return {
      id: 'janitor',
      contribute: ({
        session
      }) => {
        if (this.unreadableHolds > 0) throw new Error(HELD_TEXT);
        if (this.holds.size === 0) return {};
        const cwd = nearestReal(session.cwd);
        if ([...this.holds.keys()].some(held => within(cwd, held))) throw new Error(HELD_TEXT);
        return {};
      }
    };
  }
  private hold(path: string): () => void {
    const held = nearestReal(path);
    this.holds.set(held, (this.holds.get(held) ?? 0) + 1);
    return () => {
      const count = this.holds.get(held) ?? 0;
      if (count <= 1) this.holds.delete(held);else this.holds.set(held, count - 1);
    };
  }
  restore(): void {
    for (const recovery of this.deps.store.recoverRemovals()) {
      const { path } = recovery;
      try {
        if (!statSync(path).isDirectory()) {
          this.deps.store.endRemoval(path);
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.deps.store.endRemoval(path);
          continue;
        }
      }
      let release: () => void;
      try {
        release = this.hold(path);
      } catch {
        this.unreadableHolds++;
        release = () => {
          this.unreadableHolds = Math.max(0, this.unreadableHolds - 1);
        };
      }
      const expireLater = (): void => {
        const timer = this.deps.timers.setTimeout(() => {
          this.recoveryTimers.delete(timer);
          try {
            this.deps.store.endRemoval(path);
          } catch (error) {
            this.deps.log('The recovery hold could not be cleared', error);
            expireLater();
            return;
          }
          release();
        }, REMOVE_TIMEOUT_MS);
        this.recoveryTimers.add(timer);
      };
      expireLater();
    }
  }
  keep(_payload: CleanupPayload, nodeIds: readonly string[]): void {
    this.deps.store.keep(nodeIds);
  }
  perform(payload: CleanupPayload, soFar: CleanupResult | undefined, save: (result: CleanupResult) => void, automatic?: AutomaticCleanup): Promise<void> {
    const run = this.queue.then(async () => {
      const outcomes: CleanupOutcome[] = [...(soFar?.outcomes ?? [])];
      for (const card of payload.matches) {
        if (outcomes.some(outcome => outcome.nodeId === card.nodeId)) continue;
        if (this.state !== 'open') await NEVER;
        const at = outcomes.length;
        const write = (outcome: CleanupOutcome): void => {
          if (this.state === 'closed') return;
          outcomes[at] = outcome;
          try { save({ outcomes: [...outcomes] }); }
          catch (error) { if (automatic !== undefined) throw new CleanupJournalError(error); throw error; }
        };
        this.underWay = this.clean(payload, card, write, automatic).catch((error: unknown) => {
          if (error instanceof CleanupJournalError) throw error;
          if (this.state === 'closed') return false;
          this.deps.log(`Cleanup failed ${card.nodeId}`, error);
          if (outcomes[at] === undefined) write({
            nodeId: card.nodeId,
            outcome: 'failed'
          });
          return true;
        });
        if (!(await this.underWay)) await NEVER;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  private isClosed(): boolean {
    return this.state === 'closed';
  }
  private async clean(payload: CleanupPayload, card: CleanupMatch, write: (outcome: CleanupOutcome) => void, automatic?: AutomaticCleanup): Promise<boolean> {
    const {
      nodeId
    } = card;
    const permitted = (): boolean => this.state === 'open' && (automatic === undefined || this.lastCheck(payload, card, automatic) === undefined);
    if (this.state !== 'open') return false;
    if (automatic !== undefined) {
      const stopped = this.lastCheck(payload, card, automatic);
      if (stopped !== undefined) { write({ nodeId, outcome: 'skipped', ...(stopped === 'changed' ? {} : { check: stopped }) }); return true; }
    }
    const release = card.worktree === undefined ? undefined : this.hold(card.worktree.path);
    try {
      const seen = await this.deps.matches.look(payload, nodeId, {
        isOpen: permitted,
        reads: this.deps.pullRequests.fresh(),
        ...(card.worktree === undefined ? {} : {
          unchangedSince: card.worktree.listedAt
        })
      });
      if (this.state !== 'open') return false;
      if (automatic !== undefined) {
        const stopped = this.lastCheck(payload, card, automatic);
        if (stopped !== undefined) { write({ nodeId, outcome: 'skipped', ...(stopped === 'changed' ? {} : { check: stopped }) }); return true; }
      }
      if (seen === undefined) {
        write({
          nodeId,
          outcome: 'skipped'
        });
        return true;
      }
      if ('kept' in seen) {
        write({
          nodeId,
          outcome: 'skipped',
          check: seen.kept
        });
        return true;
      }
      if (!sameMatch(card, seen.match)) {
        write({
          nodeId,
          outcome: 'skipped'
        });
        return true;
      }
      let went: Pick<CleanupOutcome, 'worktree' | 'branch' | 'branchFailed' | 'reason'> = {};
      if (card.worktree !== undefined) {
        const task = this.deps.tasks.get(nodeId)!;
        const removalPath = nearestReal(card.worktree.path);
        if (automatic !== undefined) {
          const stopped = this.lastCheck(payload, card, automatic);
          if (stopped !== undefined) { write({ nodeId, outcome: 'skipped', ...(stopped === 'changed' ? {} : { check: stopped }) }); return true; }
        }
        this.deps.store.beginRemoval(removalPath);
        try {
          write({ nodeId, outcome: 'failed' });
        } catch (error) {
          try { this.deps.store.endRemoval(removalPath); }
          catch (clearError) { this.deps.log('Could not clear removal recovery', clearError); }
          throw error;
        }
        try {
          await this.deps.worktrees.remove(task, card.worktree, permitted, seen.checkedHead!);
        } catch (error) {
          if (this.isClosed()) return false;
          const gone = await this.deps.worktrees.exists(card.worktree.path).then(there => !there, () => false);
          if (this.isClosed()) return false;
          const stopped = automatic !== undefined && error instanceof Error && error.message === STOPPED ? this.lastCheck(payload, card, automatic) : undefined;
          try {
            write({
              nodeId,
              outcome: stopped === undefined ? 'failed' : 'skipped',
              ...(gone ? { worktree: 'removed' } : {}),
              ...(stopped === undefined ? gitReason(error) : stopped === 'changed' ? {} : { check: stopped })
            });
          } catch (writeError) {
            try { this.deps.store.endRemoval(removalPath); }
            catch (clearError) { this.deps.log('Could not clear refused removal recovery', clearError); }
            throw writeError;
          }
          this.deps.store.endRemoval(removalPath);
          return true;
        }
        if (this.isClosed()) return false;
        went = {
          worktree: 'removed',
          branch: 'stays'
        };
        write({
          nodeId,
          outcome: 'failed',
          ...went
        });
        this.deps.store.endRemoval(removalPath);
        if (card.worktree.deletesBranch && seen.match.worktree?.deletesBranch === true && permitted()) {
          if (automatic !== undefined) { went = { worktree: 'removed' }; write({ nodeId, outcome: 'failed', ...went }); }
          went = await this.deps.worktrees.deleteBranch(task, card.worktree.branch, seen.checkedHead!, permitted).then(deleted => ({
            ...went,
            branch: deleted ? 'deleted' as const : 'stays' as const
          }), (error: unknown) => ({
            ...went,
            ...gitReason(error),
            branchFailed: true as const
          }));
          if (this.isClosed()) return false;
          write({
            nodeId,
            outcome: 'failed',
            ...went
          });
        }
      }
      if (this.state !== 'open') return false;
      if (automatic !== undefined && card.worktree === undefined) write({ nodeId, outcome: 'failed' });
      if (card.removes.length > 0) {
        const last = this.lastCheck(payload, card, automatic);
        if (last !== undefined) {
          write({
            nodeId,
            outcome: 'skipped',
            ...(last === 'changed' ? {} : {
              check: last
            }),
            ...went
          });
          return true;
        }
        this.deps.tree.remove(nodeId);
      }
      write({
        nodeId,
        outcome: 'cleaned',
        ...went
      });
      return true;
    } finally {
      release?.();
    }
  }
  private lastCheck(payload: CleanupPayload, card: CleanupMatch, automatic?: AutomaticCleanup): JanitorCheck | 'changed' | undefined {
    if (this.state !== 'open') return 'changed';
    const check = this.deps.matches.recheck(payload.subject, card);
    if (check !== undefined) return check;
    if (automatic !== undefined && (!automatic.allowed() || automatic.needsCard(card) !== undefined)) return 'changed';
    return undefined;
  }
  stop(): Promise<void> {
    if (this.stopping !== undefined) return this.stopping;
    this.state = 'stopping';
    this.stopping = (async () => {
      let timer: unknown;
      try { await Promise.race([this.underWay?.catch(() => undefined), new Promise<void>(resolve => {
        timer = this.deps.timers.setTimeout(resolve, QUIT_WAIT_MS);
      })]); } finally {
      this.state = 'closed';
      this.deps.timers.clearTimeout(timer);
      for (const recoveryTimer of this.recoveryTimers) this.deps.timers.clearTimeout(recoveryTimer);
      this.recoveryTimers.clear();
      this.holds.clear();
      this.unreadableHolds = 0;
      }
    })();
    return this.stopping;
  }
}
export function sameMatch(card: CleanupMatch, seen: CleanupMatch): boolean {
  const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);
  if (card.since !== seen.since || !same(card.removes, seen.removes)) return false;
  const a = card.worktree,
    b = seen.worktree;
  return a === undefined || b === undefined ? a === b : a.path === b.path && a.identity === b.identity && a.branch === b.branch && same(a.ignored, b.ignored);
}
export function gitReason(error: unknown): Pick<CleanupOutcome, 'reason'> {
  const stderr = typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  const line = stderr.split(/\r?\n/).find(value => value.trim() !== '' && !/^(warning:|hint:)/.test(value));
  const message = line ?? (error instanceof Error ? error.message : '');
  const reason = capLine(plainLine(message), 500);
  return reason ? {
    reason
  } : {};
}
