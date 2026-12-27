import type { PermissionMode, SessionId } from '../../session/types';
import type { NodeId } from '../../tree/types';
import type { AgentSpec, SwarmDefinition } from '../definition';
import type { ResolvedTier } from '../tiers';
import type { AgentRunState, EndReason, InterruptedBy, OpenApproval, SwarmId, SwarmState } from '../types';
import type { PlannedWorktree } from '../workspace/SwarmWorkspaces';
import type { BudgetLedger } from './BudgetLedger';

/** What collecting an agent's workspace found; stored as `result_meta` (0037 section 12). */
export interface ResultMeta {
  commits: { sha: string; subject: string }[];
  numstat: { path: string; added: number; removed: number }[];
  outsideOwns: string[];
  editedInputs: boolean;
  conflict?: string;
  /** The commit the collection diffs against: the base, or the merge preview's commit. */
  workspaceBase?: string;
  /** A readonly agent changed files; the changes are in its stored patch. */
  readonlyChanged?: boolean;
  /** Earlier changes that could not be applied to a replacement workspace. */
  archivedPatches?: string[];
  /** Why the changes of the last run could not be read; there is no patch and no list of files then. */
  collectError?: string;
  /** The agent's patch is in the swarm's patch directory. */
  patchStored?: boolean;
  inputsDir?: string;
  /** How many processes were started in the workspace, and how many of them the last collection covers. */
  runs?: number;
  collectedRuns?: number;
  /** How far the last turn of the agent got. A pause or a quit changes the state of the agent and not this. */
  turn?: AgentTurn;
  /** The worktree that is being made; a start that finds one removes it and makes another. */
  planned?: PlannedWorktree;
}

/**
 * `pending`: a start is in progress, nothing shows that its process has the message, and the row holds it. `open`: a process has the message,
 * and the turn has not ended well. `cut`: an interrupt ended the turn, and no text has told the agent to go on. `ended`: the turn ended
 * well, or the text that waits goes on with what it left.
 */
export type AgentTurn = 'pending' | 'open' | 'cut' | 'ended';

export const emptyMeta = (): ResultMeta => ({ commits: [], numstat: [], outsideOwns: [], editedInputs: false });

export interface ApprovalEntry {
  readonly open: OpenApproval;
}

/** The message of a retry after an error. It is the text of the app, so a message of the user or of a caller takes its place. */
export const RETRY_MESSAGE = 'Your last turn ended on an error. Continue the task.';

/** The start in progress of an agent's process. An agent that ends or queues again has given its start up. */
export interface AgentStart {
  /** The message the process starts with, none when that is the prompt. It waits again when the runtime does not take it; a stop drops it. */
  message: string | undefined;
  /** The text that arrived during the start ends the first turn. */
  now: boolean;
}

export interface AgentEntry {
  readonly spec: AgentSpec;
  readonly position: number;
  readonly tier: ResolvedTier;
  readonly permissionMode: PermissionMode;
  state: AgentRunState;
  reason?: EndReason | undefined;
  interruptedBy?: InterruptedBy | undefined;
  /** One pause of this run of the app. Its interrupt changes nothing once the agent went on, also when another pause came since. */
  pause?: symbol | undefined;
  sessionId?: SessionId | undefined;
  /** How the agent ends when its process exits. */
  ending?: { state: AgentRunState; reason?: EndReason | undefined } | undefined;
  start?: AgentStart | undefined;
  /** The text no process has taken: the next start carries it, and text that arrives during a start goes to the process of that start. */
  resumeWith?: string | undefined;
  /** The process has reported `started`; a failure before that retries as a fresh launch. */
  started: boolean;
  retries: number;
  /** The earliest time a pending retry may start, in ms. */
  retryAt?: number | undefined;
  retryTimer?: unknown;
  keepTimer?: unknown;
  /** When the agent began waiting for a free slot, in ms. */
  slotWaitSince?: number | undefined;
  /** The wait alert was raised for this wait. */
  capAlerted?: boolean;
  pid?: number | undefined;
  turns: number;
  text?: string | undefined;
  terminalReason?: string | undefined;
  errors: string[];
  /** Permission denials the agent's results reported in its current run, and the tools they named; reset when a run starts, read by the review, not stored. */
  denials: number;
  deniedTools: string[];
  cwd?: string | undefined;
  branch?: string | undefined;
  meta: ResultMeta;
  collecting?: Promise<void> | undefined;
  /** The removal of the workspace after the end of the swarm; a start waits for it. */
  clearing?: Promise<void> | undefined;
  readonly approvals: Map<string, ApprovalEntry>;
  readonly queuedAt: string;
  startedAt?: string | undefined;
  endedAt?: string | undefined;
}

export interface SwarmEntry {
  readonly id: SwarmId;
  readonly seq: number;
  readonly folderId: NodeId | null;
  readonly callerSessionId?: SessionId | undefined;
  readonly depth: number;
  readonly definition: SwarmDefinition;
  readonly repoRoot?: string | undefined;
  readonly baseCommit?: string | undefined;
  readonly agents: AgentEntry[];
  readonly warnings: string[];
  readonly createdAt: string;
  readonly ledger: BudgetLedger;
  state: SwarmState;
  stopReason?: EndReason | undefined;
  endedAt?: string | undefined;
  updatedAt: string;
  wallClockMs: number;
  lastTickMs: number;
  alertedShare: boolean;
  finalized: boolean;
  /** The review has seen the repository as it was before the first agent, or it has nothing to prepare. No agent starts before. */
  prepared: boolean;
  /** The preparation of the review that runs. */
  preparing?: Promise<void> | undefined;
  /** The clean-up after the last end, which waits for the clean-ups before it. */
  finalizing?: Promise<void>;
  /** Aborted by a resume of the ended swarm. */
  cleanup?: AbortController;
}

/** True when a process has worked in the workspace of the agent since its last collection. */
export function uncollected(agent: Pick<AgentEntry, 'spec' | 'cwd' | 'meta'>): boolean {
  return agent.spec.workspace !== 'scratch' && agent.cwd !== undefined && (agent.meta.runs ?? 0) > (agent.meta.collectedRuns ?? 0);
}

/** True when the review of the swarm has nothing to prepare: an agent has started before, or no agent edits a repository. */
export function needsNoPreparation(swarm: Pick<SwarmEntry, 'repoRoot' | 'agents'>): boolean {
  return swarm.repoRoot === undefined || swarm.agents.some((agent) => agent.startedAt !== undefined) || swarm.agents.every((agent) => agent.spec.workspace !== 'worktree');
}

/** Two texts as one message, in order. */
export function followedBy(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined || (first === RETRY_MESSAGE && second !== undefined)) return second;
  return second === undefined ? first : `${first}\n\n${second}`;
}
