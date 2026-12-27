import type { NodeId } from '../tree/types';
import type { SessionId } from '../session/types';
import type { JanitorSubject } from '../assistant/types';
import type { AppLine, InboxItem } from '../inbox/types';
import type { ReaderService } from '../readers/types';
export type ProposalKind = 'cleanup' | 'rule' | 'suggestion';
export type ProposalState = 'pending' | 'approved' | 'rejected' | 'performed' | 'skipped' | 'failed' | 'expired';
export type ProposalCode = 'changed_after_card' | 'assistant_off' | 'interrupted' | 'internal';

export type SuggestionField = 'newFolderTitle' | 'launch' | 'taskTitle' | 'placement';
export interface SuggestionPayload {
  readonly runId: string;
  readonly readFrom: 'pull-request' | 'tab';
  readonly parentId: NodeId | null;
  readonly newFolderTitle?: string;
  readonly launch?: { readonly source: string; readonly site?: string };
  readonly taskTitle?: string;
}
export interface SuggestionOutcome {
  readonly action: 'create_folder' | 'launch' | 'rename';
  readonly outcome: 'done' | 'skipped' | 'failed';
  readonly code?: string;
  readonly nodeId?: NodeId;
  readonly sessionId?: SessionId;
}
export interface RulePayload { readonly subject: JanitorSubject; readonly folderId: NodeId | null; readonly afterDays: number }
export interface RuleOutcome { readonly outcome: 'done' | 'failed'; readonly ruleId?: string }

export interface ProposalContents {
  readonly cleanup: { readonly payload: CleanupPayload; readonly preview: CleanupPreview; readonly result: CleanupResult };
  readonly rule: { readonly payload: RulePayload; readonly preview: AppLine; readonly result: { readonly outcomes: readonly RuleOutcome[] } };
  readonly suggestion: { readonly payload: SuggestionPayload; readonly preview: AppLine; readonly result: { readonly outcomes: readonly SuggestionOutcome[] } };
}
export type ProposalRecord = { readonly [K in ProposalKind]: {
  readonly proposalId: string;
  readonly kind: K;
  readonly origin: 'janitor' | 'assistant';
  readonly payload: ProposalContents[K]['payload'];
  readonly preview: ProposalContents[K]['preview'];
  readonly state: ProposalState;
  readonly code?: ProposalCode;
  readonly result?: ProposalContents[K]['result'];
  readonly revision: string;
  readonly createdAt: string;
  readonly endedAt?: string;
} }[ProposalKind];

/** What the assistant reads of its own proposal (origin 'assistant'). */
export interface ProposalView {
  readonly proposalId: string;
  readonly kind: 'rule' | 'suggestion';
  readonly state: ProposalState;
  readonly code?: ProposalCode;
  readonly outcomes: readonly (SuggestionOutcome | RuleOutcome)[];
}

export interface ProposalPerformer<K extends ProposalKind> {
  /** The card's text over the payload and the present state, without anything that the clock changes, such as a time of day or "idle 2 h"; 'assistant_off' when the kind needs an assistant session and none runs. */
  preview(payload: ProposalContents[K]['payload']): Promise<ProposalContents[K]['preview'] | 'assistant_off'>;
  /** Runs outside any transaction; `soFar` holds the kept matches; `save` stores the result after each action or match. */
  perform(payload: ProposalContents[K]['payload'], soFar: ProposalContents[K]['result'] | undefined,
    save: (result: ProposalContents[K]['result']) => void): Promise<void>;
  keep?(payload: ProposalContents[K]['payload'], nodeIds: readonly NodeId[]): void;
  always?(payload: ProposalContents[K]['payload']): boolean;
}
export interface CleanupReport {
 readonly proposalId: string; readonly payload: CleanupPayload; readonly preview: CleanupPreview; readonly result: CleanupResult; readonly code?: 'interrupted';
}
export interface ProposalService {
  /** Whether a rejected cleanup names one of the nodes, as its match or among what goes with it. */
  hasRejectedCleanup(nodeIds: readonly NodeId[]): boolean;
  reportCleanup(input: CleanupReport): { readonly proposalId: string };
  register<K extends ProposalKind>(kind: K, performer: ProposalPerformer<K>): void;
  connectReaders(suggestion: ReaderService['suggestion']): void;
  create<K extends ProposalKind>(kind: K, origin: 'janitor' | 'assistant', payload: ProposalContents[K]['payload'],
    folderId: NodeId | null): Promise<{ readonly proposalId: string }>;
  list(filter?: { readonly state?: ProposalState; readonly kind?: ProposalKind }): readonly ProposalRecord[];
}
export type ProposalEvent = { readonly type: 'proposal.changed'; readonly proposalId: string; readonly kind: ProposalKind;
  readonly origin: 'janitor' | 'assistant'; readonly state: ProposalState };
export type JanitorCheck = 'clean' | 'branch' | 'pushed' | 'merged' | 'quiet' | 'content' | 'protected';
export interface CleanupMatch {
  readonly nodeId: NodeId;
  readonly removes: readonly NodeId[];
  readonly since: string;
  readonly worktree?: {
    readonly identity: string;
    readonly path: string;
    readonly branch: string;
    readonly deletesBranch: boolean;
    readonly mergedAt?: string;
    readonly ignored: readonly string[];
    readonly listedAt: string;
  };
  readonly reviewReason?: 'ignored' | 'startup' | 'live-view' | 'rejected';
  readonly startupBacklog?: true;
  readonly liveViewNodeIds?: readonly NodeId[];
  readonly directoryStays?: string;
}
export interface CleanupPayload { readonly ruleId: string; readonly subject: JanitorSubject; readonly folderId: NodeId | null; readonly afterDays: number; readonly matches: readonly CleanupMatch[] }
export interface CleanupOutcome {
  readonly nodeId: NodeId;
  readonly outcome: 'cleaned' | 'kept' | 'skipped' | 'failed';
  readonly check?: JanitorCheck;
  readonly worktree?: 'removed';
  readonly branch?: 'deleted' | 'stays';
  readonly branchFailed?: true;
  readonly reason?: string;
}
export interface CleanupResult { readonly outcomes: readonly CleanupOutcome[] }


export const PENDING_PROPOSALS_MAX = 10;
export const PROPOSAL_LIFE_MS = 7 * 24 * 60 * 60_000;
export interface CleanupPreview extends AppLine { readonly alwaysRule?: AppLine; readonly matches: readonly (AppLine & { readonly nodeId: NodeId })[] }
export function proposalIdOf(item: Pick<InboxItem, 'origin' | 'textAuthor' | 'payload'>): string | undefined {
  if (item.textAuthor !== 'app' || !(item.origin === 'assistant:rule' || item.origin === 'assistant:suggestion' || item.origin.startsWith('janitor:'))) return undefined;
  const id = typeof item.payload === 'object' && item.payload !== null ? Reflect.get(item.payload, 'proposalId') : undefined;
  return typeof id === 'string' && /^prop_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : undefined;
}
