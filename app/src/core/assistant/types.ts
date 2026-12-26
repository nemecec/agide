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
  /** An estimate in US dollars, 0 to 1,000; used from slice 4. */
  readonly dailyUsd: number;
  /** The model and the daily estimate (0 to 1,000) of the readers. */
  readonly readers: { readonly model: AssistantModel; readonly dailyUsd: number };
  /** Used from slice 4. */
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

/** `ready` holds after the process ends by itself too. `over_budget` comes with slice 4. */
export type AssistantStatus = 'off' | 'starting' | 'ready' | 'signed_out' | 'over_budget' | 'blocked';

/** Why the assistant did not start; `paths` for the three reasons about directories and files. */
export interface AssistantBlocked {
  readonly reason: 'hook_transport' | 'directory_files' | 'directory_writable' | 'parent_claude_md' | 'no_grant' | 'launch_failed' | 'stop_failed';
  readonly paths?: readonly string[];
  /** The registry's forget command, with `directory_writable` when a stored row refuses. */
  readonly command?: string;
}

/** The answer of `assistant_state`, `assistant_enable` and `assistant_disable`. */
export interface AssistantStateView {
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
  readonly revision: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly changedOutside: boolean;
}

export type AssistantEvent =
  | { readonly type: 'assistant.changed'; readonly enabled: boolean; readonly status: AssistantStatus; readonly blocked?: AssistantBlocked }
  | { readonly type: 'assistant.audit_added'; readonly auditId: string };
