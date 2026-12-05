import type { Unsubscribe } from '../events/EventBus';
import type { Refusal } from '../mounts/types';
import type { AgentRunState } from '../swarm/types';

/**
 * Files the user opens in the file editor (0047 section 5.5): a file of a mount, or a file of an agent's worktree. The
 * renderer names a root by reference and a path relative to it, and never sends an absolute path.
 */

/** The most entries a directory listing of the file service shows; it says `truncated` when there were more. */
export const FILE_LIST_MAX = 5_000;

export type FileRootRef =
  | { readonly kind: 'mount'; readonly mountId: string }
  | { readonly kind: 'worktree'; readonly swarmId: string; readonly agent: string };

export interface FileEntry {
  readonly name: string;
  /** Relative, POSIX, as the listing spells it. */
  readonly path: string;
  readonly type: 'file' | 'directory' | 'link' | 'other';
  readonly size?: number;
  readonly link?: 'inside' | 'outside' | 'dangling';
  readonly hidden: boolean;
}

export type ReadOnlyReason = 'mount_read_only' | 'agent_working' | 'hard_link' | 'too_large_to_edit' | 'root_missing';

export type FileNotice = 'hard_link' | 'crlf' | 'no_final_newline';

export interface FileText {
  readonly path: string;
  /** The file's content; untrusted data when an agent may have written it. */
  readonly text: string;
  readonly sha256: string;
  /** `gitBlobId` of the bytes. */
  readonly blobId: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** `languageFor(path)`. */
  readonly language: string;
  readonly writable: boolean;
  readonly readOnlyReason?: ReadOnlyReason;
  readonly notices: readonly FileNotice[];
}

/** A hash conflict is a result, not an error: `CommandErrorCode` has no `conflict`. */
export type FileWriteResult =
  | { readonly status: 'saved'; readonly sha256: string; readonly blobId: string }
  | { readonly status: 'conflict'; readonly current: { readonly sha256: string; readonly mtimeMs: number } };

/** A file the user saved in an agent's worktree; the review shows it as the user's and the next send-back names it. */
export interface UserEdit {
  readonly id: string;
  readonly swarmId: string;
  readonly agent: string;
  readonly path: string;
  readonly beforeBlob: string | null;
  readonly afterBlob: string;
  readonly createdAt: string;
  /** The send-back decision that told the agent. */
  readonly mentionedIn: string | null;
}

export interface WorktreeFact {
  /** The real path of the agent's worktree. */
  readonly path: string;
  readonly runState: AgentRunState;
}

/** What the files module reads from the swarm manager. */
export interface WorktreeFacts {
  worktree(swarmId: string, agent: string): WorktreeFact | undefined;
  subscribe(listener: (swarmId: string, agent: string, runState: AgentRunState) => void): Unsubscribe;
}

/** The run states in which the user may save a file of the agent's worktree. */
export const WRITABLE_RUN_STATES: readonly AgentRunState[] = ['done', 'failed', 'stopped', 'interrupted'];

export type FileErrorCode = 'not_found' | 'refused' | 'invalid_input' | 'failed';

/** Why a refusal happened, for the banner: the reasons of the path guard of 0044 section 4.9, `agent_working` for the run-state rule and `git_dir` for the `.git` rule. */
export type FileRefusal = ReadOnlyReason | 'git_dir' | Refusal;

export class FileError extends Error {
  constructor(
    readonly code: FileErrorCode,
    message: string,
    readonly reason?: FileRefusal,
  ) {
    super(message);
    this.name = 'FileError';
  }
}

export type FileEvent =
  | { readonly type: 'file.changed'; readonly token: string }
  | { readonly type: 'file.root_state'; readonly root: FileRootRef; readonly writable: boolean; readonly readOnlyReason?: ReadOnlyReason };

export interface FileListing {
  readonly entries: FileEntry[];
  readonly truncated: boolean;
}

export interface FileService {
  listDir(root: FileRootRef, path: string, options: { readonly showHidden: boolean }): Promise<FileListing>;
  read(root: FileRootRef, path: string): Promise<FileText>;
  /** `expectedSha256` is the hash of the text the editor loaded; a file that differs answers `conflict`. */
  write(root: FileRootRef, path: string, text: string, expectedSha256: string): Promise<FileWriteResult>;
  /** Watches one file through its parent directory; `file.changed` carries the token. */
  watch(root: FileRootRef, path: string): { readonly token: string };
  unwatch(token: string): void;
  /** The user's saved edits in the agent's worktree, oldest first. */
  userEdits(swarmId: string, agent: string, since?: string): UserEdit[];
  /** Records the send-back decision that named the edits; an edit that is named already keeps its first decision. */
  markMentioned(editIds: readonly string[], decisionId: string): void;
  subscribe(listener: (event: FileEvent) => void): Unsubscribe;
  dispose(): void;
}
