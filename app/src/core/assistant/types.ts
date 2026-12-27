import type { SwarmState } from '../swarm/types';
import type { z } from 'zod';
import type { assistantLaunchInputSchema } from './schemas';
import type { AssistantCaller } from './caller';
import type { ItemKind, Urgency } from '../inbox/types';
import type { LaunchPath, PermissionMode, SessionId, SessionStatus } from '../session/types';
import type { NodeId, TitleSource } from '../tree/types';
import type { KNOWN_ORIGINS } from './projection';

/** The personal assistant (0054): its settings and state, what its read commands answer, and its events. */

export type { TitleSource } from '../tree/types';

export const PREFERENCES_MAX_CHARS = 16_000;

export type AssistantModel = 'haiku' | 'sonnet' | 'opus';

/** The facts of section 3.10. */
export type AssistantFactKind =
  | 'session_ended'
  | 'session_waiting'
  | 'task_started'
  | 'swarm_changed'
  | 'review_ready'
  | 'janitor_card'
  | 'proposal_decided'
  | 'reader_done';

export interface AssistantSettings {
  readonly model: AssistantModel;
  /** An estimate in US dollars, 0 to 1,000. */
  readonly dailyUsd: number;
  /** The model and the daily estimate (0 to 1,000) of the readers. */
  readonly readers: { readonly model: AssistantModel; readonly dailyUsd: number };
  readonly wake: {
    /** An empty list means no wake line. */
    readonly facts: readonly Exclude<AssistantFactKind, 'proposal_decided' | 'reader_done'>[];
    /** 5 to 240. */
    readonly minutes: number;
    /** 1 to 96. */
    readonly perDay: number;
    /** `HH:MM`, local time. */
    readonly quiet?: { readonly from: string; readonly to: string };
  };
}

/** The settings until the user changes them (section 6.2). */
export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings = {
  model: 'sonnet',
  dailyUsd: 3,
  readers: { model: 'haiku', dailyUsd: 1 },
  wake: { facts: [], minutes: 15, perDay: 24 },
};

/** What `assistant.json` of the profile holds (section 6.3). */
export interface AssistantState {
  readonly enabled: boolean;
  readonly folderId?: NodeId;
  readonly leafId?: NodeId;
  readonly sessionId?: SessionId;
  readonly preferencesNoteId?: string;
  readonly settings: AssistantSettings;
}

/** `ready` holds after the process ends by itself too. */
export type AssistantStatus = 'off' | 'starting' | 'ready' | 'signed_out' | 'over_budget' | 'blocked';

/** Why the assistant did not start; `paths` for the three reasons about directories and files. */
export interface AssistantBlocked {
  readonly reason: 'hook_transport' | 'directory_files' | 'directory_writable' | 'parent_claude_md' | 'no_grant' | 'launch_failed' | 'stop_failed' | 'preferences_missing' | 'preferences_moved' | 'preferences_leaf' | 'preferences_setup' | 'login_check';
  readonly paths?: readonly string[];
  /** The registry's forget command, with `directory_writable` when a stored row refuses. */
  readonly command?: string;
}

/** The answer of `assistant_state`, `assistant_enable` and `assistant_disable`. */
export interface AssistantStateView {
  /** The local day estimate and turns started by events, supplied by assistant_state. */
  readonly today?: { readonly costUsd: number; readonly incomplete: boolean; readonly wakes: number };
  readonly offered: boolean;
  readonly state: AssistantState;
  readonly status: AssistantStatus;
  /** With the status `blocked`. */
  readonly blocked?: AssistantBlocked;
  /** The state file exists and could not be read (section 6.3). */
  readonly unreadable: boolean;
  /** The leaves in the tree whose row has no `retired_at`, `state.leafId` left out: a check of the retirement failed. */
  readonly unretired: readonly NodeId[];
  /** The row of `assistant_preferences` with its whole text; absent without a row, and the note then shows the banner over an empty text. */
  readonly preferences?: { readonly revision: number; readonly text: string; readonly trustedAt: string; readonly changedOutside: boolean };
}

export interface AssistantSessionFacts {
  readonly sessionId: SessionId;
  readonly status: SessionStatus;
  readonly statusSince?: string;
  readonly permissionMode: PermissionMode;
  readonly launchPath: LaunchPath;
  readonly createdAt: string;
  readonly startedByAssistant: boolean;
  readonly openItems: { readonly approval: number; readonly input: number };
}

/** A node as the assistant sees it (section 3.3). */
export interface AssistantNode {
  readonly id: NodeId;
  readonly parentId: NodeId | null;
  readonly kind: 'folder' | 'leaf';
  readonly order: number;
  readonly surfaceType?: string;
  /** `null` unless the source is one of `TRUSTED_TITLE_SOURCES`. */
  readonly title: string | null;
  readonly titleSource: TitleSource;
  /** App text from facts. */
  readonly descriptor: string;
  readonly isProject?: boolean;
  readonly session?: AssistantSessionFacts;
  readonly task?: {
    readonly sourceKind: 'pull-request' | 'jira' | 'prompt';
    readonly ref?: KnownRef;
    readonly startedBy: 'user' | 'agent' | 'assistant';
    readonly hasWorktree: boolean;
    readonly createdAt: string;
  };
  readonly labels?: readonly { readonly ref: KnownRef; readonly relation: 'created' | 'mentioned' | 'review' }[];
  readonly tab?: { readonly service: string; readonly ref?: KnownRef };
}

/** The subjects of janitor rules (section 3.8), declared here for `KnownOrigin`. */
export type JanitorSubject = 'ended-session' | 'finished-task' | 'merged-worktree' | 'empty-task-folder' | 'agent-tab';

export type AssistantFact = { readonly at: string } & (
  | { readonly kind: 'session_ended'; readonly sessionId: SessionId; readonly exitCode: number | null; readonly leafId: NodeId | null }
  | { readonly kind: 'session_waiting'; readonly itemId: string; readonly itemKind: 'approval' | 'input'; readonly sessionId: SessionId }
  | { readonly kind: 'task_started'; readonly folderId: NodeId; readonly sourceKind: 'pull-request' | 'jira' | 'prompt'; readonly ref?: KnownRef;
      readonly startedBy: 'user' | 'agent' | 'assistant' }
  | { readonly kind: 'swarm_changed'; readonly swarmId: string; readonly state: SwarmState }
  | { readonly kind: 'review_ready'; readonly changesetId: string; readonly swarmId: string }
  | { readonly kind: 'janitor_card'; readonly proposalId: string; readonly subject: JanitorSubject; readonly matches: number }
  | { readonly kind: 'proposal_decided'; readonly proposalId: string; readonly state: 'performed' | 'rejected' | 'expired' | 'skipped' | 'failed' }
  | { readonly kind: 'reader_done'; readonly runId: string; readonly state: 'done' | 'failed' });

export interface AssistantDigest {
  // the folder's own sessions and open items, without its subfolders; no folder without either, at most 200
  readonly folders: readonly { readonly folderId: NodeId; readonly sessions: number; readonly openItems: number }[];
  readonly truncated: boolean;
  readonly sessions: Readonly<Partial<Record<SessionStatus, number>>>;
  readonly openItems: Readonly<Partial<Record<ItemKind, number>>>;
  readonly pendingProposals: Readonly<Record<'cleanup' | 'rule' | 'suggestion', number>>;
}

/** One of `KNOWN_ORIGINS` (section 3.3); a stored origin outside the list reaches the assistant as `other`. */
export type KnownOrigin = (typeof KNOWN_ORIGINS)[number] | `janitor:${JanitorSubject}`;

/** A reference under the rule of known references (section 3.3): the reference itself when a task the user started names its repository or Jira project, else its hash id. */
export type KnownRef = { readonly ref: string } | { readonly refHash: `ref_${string}` };

export interface AssistantInboxSummary {
  readonly open: readonly { readonly kind: ItemKind; readonly urgency: Urgency; readonly count: number }[];
  /** `line` comes from `APP_LINE_TEMPLATES` over the origin and the payload ids. */
  readonly appItems: readonly {
    readonly itemId: string;
    readonly kind: ItemKind;
    readonly origin: KnownOrigin;
    readonly folderId: NodeId | null;
    readonly sessionId?: SessionId;
    readonly line: string;
    readonly createdAt: string;
  }[];
  readonly otherItems: readonly {
    readonly itemId: string;
    readonly kind: ItemKind;
    readonly origin: KnownOrigin | 'other';
    readonly folderId: NodeId | null;
    readonly sessionId?: SessionId;
    readonly createdAt: string;
  }[];
}

/** The answer of `assistant_preferences`. */
export interface AssistantPreferences {
  readonly noteId?: string;
  readonly revision: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly changedOutside: boolean;
}

export type AssistantEvent =
  | { readonly type: 'assistant.changed'; readonly enabled: boolean; readonly status: AssistantStatus; readonly blocked?: AssistantBlocked }
  | { readonly type: 'assistant.audit_added'; readonly auditId: string };

/** A node id, or `$n`: the folder that operation n of the same batch created, counted from 0. */
export type OrganiseRef = NodeId | `$${number}`;

export type OrganiseOp =
  | { readonly op: 'create_folder'; readonly parentId: OrganiseRef | null; readonly title: string; readonly index?: number }
  | { readonly op: 'move'; readonly nodeId: OrganiseRef; readonly parentId: OrganiseRef | null; readonly index?: number }
  | { readonly op: 'rename'; readonly nodeId: OrganiseRef; readonly title: string };

/** `failed`: the audit row could not be written, or the tree failed with another error. */
export type OrganiseCode =
  | 'not_found' | 'protected' | 'widens_reach' | 'leaves_scope' | 'invalid_title' | 'cycle' | 'parent_not_folder' | 'depth_limit' | 'invalid_reference' | 'failed';

interface OrganiseStep { readonly op: number; readonly nodeId: NodeId; readonly auditId: string }

export type OrganiseResult =
  | { readonly status: 'done'; readonly results: readonly OrganiseStep[] }
  | { readonly status: 'stopped'; readonly results: readonly OrganiseStep[]; readonly at: number; readonly code: OrganiseCode; readonly message: string };

export interface NodeState { readonly parentId: NodeId | null; readonly index: number; readonly title: string; readonly titleSource: TitleSource }

/**
 * `before` is what Undo brings back, `after` the state right after the operation (section 3.12). Undo compares the parent of
 * `after` for a move, its title and title source for a rename, and all three for a created folder, never its index. A pending row
 * holds the expected `after`, and the finished row the one read from the tree. The tree makes the id of a new folder, so a pending `create_folder` has none.
 */
export type AuditUndo =
  | { readonly op: 'move' | 'rename'; readonly nodeId: NodeId; readonly before: NodeState; readonly after: NodeState }
  | { readonly op: 'create_folder'; readonly nodeId?: NodeId; readonly after: NodeState };

export interface AuditEntry {
  readonly auditId: string;
  readonly at: string;
  /** The assistant session that called. */
  readonly sessionId: SessionId;
  readonly command: string;
  /** App text for the Activity view, at most 500 characters. */
  readonly summary: string;
  readonly outcome: 'ok' | 'refused' | 'failed' | 'pending';
  /** A refusal or failure code; `interrupted` for a row that the app found pending at its start. */
  readonly code?: string;
  readonly undo?: AuditUndo;
  /** When an undo of the row began, stored before the tree changes. Without `undoneAt` its end is unknown, and it does not run again. */
  readonly undoClaimedAt?: string;
  readonly undoneAt?: string;
}

/** Whether Undo may be offered: the operation ran, or was interrupted, its node is known, and no undo of it began. */
export function offersUndo(entry: Pick<AuditEntry, 'outcome' | 'code' | 'undo' | 'undoClaimedAt' | 'undoneAt'>): boolean {
  if (entry.undo?.nodeId === undefined || entry.undoneAt !== undefined || entry.undoClaimedAt !== undefined) return false;
  return entry.outcome === 'ok' || (entry.outcome === 'failed' && entry.code === 'interrupted');
}

/** The table of section 3.4 says where each code comes from. */
export type LaunchFailureCode =
  | 'cancelled'
  | 'assistant_off' | 'parent_refused' | 'mode_above_cap' | 'bypass_refused' | 'unknown_repository' | 'not_approved'
  | 'invalid_source' | 'source_unreadable' | 'gh_not_signed_in' | 'no_repository' | 'worktree_failed' | 'agent_cap'
  | 'session_failed' | 'swarm_refused' | 'internal';

/** Ids and codes only. `auditId` is absent when the row could not be written. */
export type LaunchResult =
  | { readonly status: 'started'; readonly folderId: NodeId; readonly sessionId?: SessionId; readonly leafId?: NodeId; readonly swarmId?: string; readonly auditId: string }
  | { readonly status: 'failed'; readonly code: LaunchFailureCode; readonly message: string; readonly auditId?: string };

/** What the field `launch` of the input holds, parsed. */
export type AssistantLaunchInput = z.output<typeof assistantLaunchInputSchema>['launch'];

/** Starts a task or a swarm for the assistant. It asks for no card approval; the handler of `assistant_launch` does. */
export type AssistantLaunch = (launch: AssistantLaunchInput, caller: AssistantCaller, unchanged?: () => boolean) => Promise<LaunchResult>;

/** `external` for a title that came from a reader; the default is `assistant`. */
export type ApplyOrganise = (ops: readonly OrganiseOp[], caller: AssistantCaller, titleSource?: 'assistant' | 'external') => OrganiseResult;

export const NOT_OFFERED_TEXT = 'Not offered yet: checks of Claude in a terminal are open.';

export interface AssistantHandle {
  /** The present assistant session and its stored mode; undefined while none runs. */
  present(): { readonly caller: AssistantCaller; readonly mode: PermissionMode } | undefined;
  readonly launch: AssistantLaunch;
  readonly organise: ApplyOrganise;
  takesFolder(folderId: NodeId): boolean;         // false for a folder in which create_folder is refused (section 3.5)
  folderPath(folderId: NodeId | null): string;    // the path on a launch card (section 3.4), without a relative time; 'a removed folder' for an unknown id
  knownRef(ref: string): KnownRef;                // the rule of known references (section 3.3)
  readerSettings(): AssistantSettings['readers'];
  launchDenied(): boolean;
  /** The assistant's estimate of the local day is above its limit (section 3.10). */
  overBudget(): boolean;
}
