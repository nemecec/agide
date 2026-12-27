import type { CopyApplyInput, CopyItemId, CopyListing, CopyPreview, CopyResult } from './copy/types';

export type { CopyApplyInput, CopyItemId, CopyListing, CopyPreview, CopyResult };

/** Profile setup as leaves in the tree and reminders in the inbox (0052). */

/** What the setup of a profile remembers (the file `setup.json`): when the folder was seeded, which Claude folder was copied from and which tree folder is the setup folder. */
export interface SetupState {
  readonly dismissedRepairs?: readonly ('ssh' | 'git')[];
  /** ISO time of the first seeding. With it present, later starts create and repeat nothing. */
  readonly seededAt?: string;
  /** Written by a successful copy from a Claude folder. */
  readonly copy?: { readonly appliedAt: string; readonly source: string };
  /** The tree node of the folder that the setup made last. It stays when that folder is deleted. */
  readonly folderId?: string;
}

export const STEP_IDS = ['login', 'git', 'copy', 'github', 'ssh'] as const;
export type StepId = (typeof STEP_IDS)[number];

/** `skipped`: the latest reminder was dismissed or the leaf was deleted, and the step is not done. */
export type StepState = 'done' | 'open' | 'skipped';

export interface StepStatus {
  readonly id: StepId;
  readonly title: string;
  readonly required: boolean;
  readonly state: StepState;
  /** One plain sentence about the check, such as the sign-in method or why a tool is missing. */
  readonly detail?: string;
  /** The step's leaf in the setup folder. */
  readonly leafId?: string;
  /** The open reminder of the step. */
  readonly itemId?: string;
}

export interface SetupStatus {
  /** False for a profile that uses the tool credentials of the environment: no folder, no leaves, no reminders. */
  readonly needed: boolean;
  readonly folderId?: string;
  readonly steps: readonly StepStatus[];
  /** The required steps are done. */
  readonly allSet: boolean;
}

/** Result of one check of a tool: `ok` is the exit code 0 of its `auth status`. */
export interface CheckResult {
  readonly ok?: boolean;
  readonly detail?: string;
}

/** Checks that run a tool. The other steps are read from the settings. */
export const CHECKED_STEPS = ['login', 'github'] as const;
export type CheckedStep = (typeof CHECKED_STEPS)[number];

/** `setup_open`: recreates what is missing for the steps that are not done and focuses the first of them. */
export interface SetupOpenResult {
  readonly focusedNodeId?: string;
  readonly status: SetupStatus;
}

/** `setup_login_start`: the login terminal beside the login step leaf. */
export interface SetupLoginStartResult {
  readonly sessionId: string;
  readonly leafId: string;
  /** A login session that was still alive is shown again. */
  readonly reused: boolean;
}

/** `setup_github_info`: the command for the user's own Terminal, which does what the in-app sign-in does. */
export interface SetupGithubInfo {
  readonly command: string;
  readonly configDir: string;
  /** Whether the in-app sign-in can start in this build. */
  readonly inAppLogin: boolean;
}

export const GITHUB_LOGIN_STATES = ['waiting', 'done', 'failed', 'cancelled'] as const;
export type GithubLoginState = (typeof GITHUB_LOGIN_STATES)[number];

/** The state of the in-app GitHub sign-in. The code and the URL are for the user to enter; they are not secrets. */
export interface GithubLoginProgress {
  readonly state: GithubLoginState;
  readonly code?: string;
  readonly url?: string;
  readonly message?: string;
}

/** `setup_set_ssh` input. */
export interface SetupSetSshInput {
  readonly agentSocket: string;
  readonly publicKeyFile: string;
}

