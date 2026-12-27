import type { TaskStartRecord } from '../tasks/types';
import type { PullRequestState } from '../tasks/GhPullRequestReader';
import type { CleanupMatch, JanitorCheck } from '../proposals/types';
import type { NodeId } from '../tree/types';
import type { JanitorSubject } from '../assistant/types';
export interface JanitorRule {
  readonly id: string;
  readonly subject: JanitorSubject;
  readonly folderId: NodeId | null;
  readonly afterDays: number;
  readonly approval: 'ask' | 'always';
  readonly enabled: boolean;
  readonly createdBy: 'user' | 'assistant_proposal';
  readonly createdAt: string;
  readonly rank: number;
}
export const DAY_MS = 24 * 60 * 60_000;
export const SWEEP_MS = 30 * 60_000;
export const FIRST_SWEEP_MS = 10_000;
export const MATCHES_MAX = 20;
export const REMOVED_NODES_MAX = 150;
export interface CleanupRecovery {
  readonly path: string;
}

/** What a look works on: a rule, the input of `janitor_preview`, or the payload of an approved card. */
export interface CleanupScope {
  readonly subject: JanitorSubject;
  readonly folderId: NodeId | null;
  readonly afterDays: number;
}
export type WorktreeFacts = NonNullable<CleanupMatch['worktree']>;
/** `undefined`: the read failed. `'later'`: the round has no read left for this reference. */
export interface PullRequestReads {
  read(ref: string): Promise<PullRequestState | 'later' | undefined>;
}
export interface WorktreeCheckOptions {
  readonly reads: PullRequestReads;
  /** Set for `merged-worktree`: the merge must be this old. */
  readonly mergedBefore?: string;
  /** Set after the approval: no ignored file may have changed since. */
  readonly unchangedSince?: string;
}
export type WorktreeResult = {
  readonly ok: true;
  readonly head: string;
  readonly worktree: WorktreeFacts;
} | {
  readonly ok: false;
  readonly check: JanitorCheck;
};
/** The git side: `checks.ts`. */
export interface WorktreeLook {
  exists(path: string): Promise<boolean>;
  check(task: TaskStartRecord, options: WorktreeCheckOptions): Promise<WorktreeResult>;
  remove(task: TaskStartRecord, expected: WorktreeFacts, isOpen: () => boolean, expectedHead: string): Promise<void>;
  deleteBranch(task: TaskStartRecord, branch: string, expectedHead: string, isOpen?: () => boolean): Promise<boolean>;
}
export type LookResult = {
  readonly match: CleanupMatch;
  readonly checkedHead?: string;
} | {
  readonly kept: JanitorCheck;
};
export interface LookOptions {
  readonly isOpen: () => boolean;
  readonly reads: PullRequestReads;
  readonly unchangedSince?: string;
}
/** The app's side: `matches.ts`. */
export interface MatchLook {
  /** The nodes of the scope whose time has come, oldest first. It reads the database only. */
  candidates(scope: CleanupScope): readonly NodeId[];
  /** The pull requests that looks at these nodes can ask for. */
  refs(nodeIds: readonly NodeId[]): readonly string[];
  /** `undefined`: the node is no match of the subject. */
  look(scope: Pick<CleanupScope, 'subject' | 'afterDays'>, nodeId: NodeId, options: LookOptions): Promise<LookResult | undefined>;
}
export type SinceState = 'ended' | 'empty';
/** The janitor's own rows that a look reads: `JanitorStore.ts`. */
export interface JanitorFacts {
  since(nodeId: NodeId, state: SinceState): string | undefined;
  kept(): readonly NodeId[];
}
export interface AutomaticRun {
  readonly id: string;
  readonly payload: import('../proposals/types').CleanupPayload;
  readonly preview: import('../proposals/types').CleanupPreview;
  readonly result: import('../proposals/types').CleanupResult;
  readonly state: 'running' | 'ended' | 'interrupted';
  readonly createdAt: string;
  readonly endedAt?: string;
  readonly statusDelivered: boolean;
  readonly reportDelivered: boolean;
}
