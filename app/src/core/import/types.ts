import type { ProfileId, ProfileSettings, ProviderId } from '../profile/types';
import type { z } from 'zod';
import type { importJobsChangedSchema, sessionRefsChangedSchema } from './schemas';

export type ImportEvent = Readonly<z.infer<typeof importJobsChangedSchema>>;
export type SessionRefsEvent = Readonly<z.infer<typeof sessionRefsChangedSchema>>;

export const IMPORT_ID_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/;
export const IMPORT_POLL_MS = 2_000;
export const PARENT_DEPTH = 3;
export const PARENT_ENTRIES = 20_000;
export const PAGE = 200;
export const IMPORT_BATCH_MAX = 2000;
export const IMPORT_TOOLTIP_MAX = 20_000;
export const DESKTOP_META_MAX_BYTES = 1024 * 1024;
export const IMPORT_COPY_MAX_BYTES = 256 * 1024 * 1024;
export const REFS_PER_SESSION = 200;
export const LABELS_PER_SESSION = 20;

export interface ImportPlace {
  readonly placeId: string;
  readonly path: string;
  readonly kind: 'folder' | 'parent';
  readonly origin: 'default' | 'profile' | 'user';
  readonly enabled: boolean;
  readonly removed?: true;
}

export interface ImportSource {
  readonly sourceId: string;
  readonly kind: 'claude' | 'desktop';
  readonly folderName: string;
  readonly account?: { readonly email: string; readonly organization?: string; readonly accountUuid: string };
  readonly accountNote?: 'link';
  readonly sessionCount: number;
  readonly incomplete?: true;
  readonly profileId?: string;
}

export interface ImportCandidate {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly title: string;
  readonly titleFrom: 'desktop' | 'custom' | 'ai' | 'summary' | 'prompt';
  readonly cwd: string;
  /** The directory as the transcript names it. The main process reads it; a page of candidates leaves it out. */
  readonly recordedCwd?: string;
  readonly cwdExists: boolean;
  readonly gitBranch?: string;
  readonly entrypoint: 'cli' | 'desktop' | 'sdk' | 'unknown';
  readonly lastActiveAt: string;
  readonly sizeBytes: number;
  readonly account?: { readonly email: string; readonly organization?: string };
  readonly accountFrom: 'desktop' | 'folder';
  readonly otherSourceIds?: readonly string[];
  readonly priorCliSessionIds?: readonly string[];
  readonly archived?: boolean;
  readonly maybeRunning: boolean;
  readonly imports: readonly { at: string; targetProfileId: string; state: ImportState }[];
}

export type ImportState = 'pending' | 'running' | 'imported' | 'failed' | 'cancelled';

/** Why the directory rule of the app data keeps a session out of a target, with what the user can do about it. */
export const DIRECTORY_REFUSALS = {
  folder_in_app_data: 'The session directory lies in the data of the app, where no session may run. The session cannot be imported.',
  folder_refused: 'The session directory holds the data of the app, and a target profile with a sandbox does not take it, because its agents could change that data. Choose a target profile without a sandbox.',
} as const;
export type DirectoryRefusal = keyof typeof DIRECTORY_REFUSALS;

export type ImportError = 'not_found' | 'folder_gone' | 'folder_depth_limit' | DirectoryRefusal | 'already_in_target' | 'source_changed' | 'too_large' | 'link_refused' | 'unavailable_target' | 'invalid_id' | 'copy_failed';

export class JobError extends Error {
  constructor(readonly code: ImportError) { super(code); }
}

export type Relation = 'created' | 'mentioned' | 'review';

export interface Label {
  readonly refKind: 'jira' | 'pr';
  readonly refKey: string;
  readonly relation: Relation;
  readonly addedBy: 'user' | 'pr_link' | 'agent' | 'scan';
  readonly inUserMessage: boolean;
  readonly suppressed: boolean;
  readonly firstSeenAt: string;
}

export interface NewImportRow {
  readonly sourceSessionId: string;
  readonly sourceFolder: string;
  readonly sourceEmail?: string;
  readonly sourceOrg?: string;
  readonly sourceCwd: string;
  readonly sourceTitle: string;
  readonly targetProfile: string;
  readonly newSessionId: string;
  readonly mode: 'fork' | 'in-place';
  readonly targetFolderId?: string;
  readonly folderTitle?: string;
}

export interface ImportRow extends NewImportRow {
  readonly importId: string;
  readonly state: ImportState;
  readonly requestedAt: string;
  readonly finishedAt?: string;
  readonly resultSessionId?: string;
  readonly resultLeafId?: string;
  readonly error?: ImportError;
}

export type ImportJobStatus = Pick<ImportRow, 'importId' | 'targetProfile' | 'state' | 'error' | 'newSessionId' | 'requestedAt' | 'finishedAt'>;

export interface ImportPreviewItem {
  readonly sourceId: string;
  readonly sessionId: string;
}

export interface ImportPlacesStore {
  list(): ImportPlace[];
  add(path: string): ImportPlace;
  remove(id: string): void;
  setEnabled(id: string, on: boolean): void;
}

export interface TranscriptLookup { readonly folder: string; readonly sessionId: string }

export interface SourceFinder {
  find(places: readonly ImportPlace[], signal: AbortSignal, lookup?: TranscriptLookup): Promise<ImportSource[]>;
}

export interface TranscriptScanner {
  scan(source: ImportSource, signal: AbortSignal, selectedIds?: ReadonlySet<string>): AsyncIterable<ImportCandidate>;
  candidateOf(source: ImportSource, sessionId: string, signal: AbortSignal): Promise<
    { candidate: ImportCandidate; file: { path: string; size: number } } | undefined
  >;
}

export interface ImportLog {
  enqueue(rows: readonly NewImportRow[]): string[];
  claim(profileId: string): ImportRow[];
  resetRunning(profileId: string): void;
  finish(importId: string, outcome: { state: 'imported' | 'failed' | 'cancelled'; resultSessionId?: string; resultLeafId?: string; error?: ImportError }): void;
  stop(importId: string): boolean;
  importedIds(sessionIds: readonly string[]): ReadonlyMap<string, readonly { at: string; targetProfileId: string; state: ImportState }[]>;
  list(profileId: string, ownFolder: string | undefined, cursor?: string): { rows: ImportRow[]; next?: string };
  byIds(importIds: readonly string[]): ImportRow[];
  remove(importIds: readonly string[]): number;
}

export const TASK_SOURCES_PER_SESSION = 8;

export interface RefScanEvidence {
  readonly taskLabels?: readonly Label[];
  readonly undatedAt?: string;
  readonly sawPrompt: boolean;
  readonly sawPrCreate: boolean;
  readonly links: readonly [key: string, firstSeenAt: string][];
  readonly independentMentions?: readonly Label[];
  readonly jiraTools: readonly [id: string, creates: boolean | 'command'][];
}

export interface SessionRefOffset {
  path: string;
  offset: number;
  mtimeMs: number;
  fingerprint?: string;
  identity?: string;
  evidence?: RefScanEvidence;
}

export interface RefWriteResult { status: 'ok' | 'capacity' }
export interface RefChanges { removed: readonly Label[]; updated: readonly Label[] }

export interface SessionRefsStore {
  commitScan(sessionId: string, changes: RefChanges, checkpoint: SessionRefOffset): void;
  upsert(sessionId: string, labels: readonly Label[], source?: 'task-start'): RefWriteResult;
  remove(sessionId: string, ref: string, relation: Relation): RefWriteResult;
  deleteSession(sessionId: string): void;
  set(sessionId: string, label: Label): RefWriteResult;
  hasScanned(sessionId: string): boolean;
  labelsOf(sessionId: string): Label[];
  find(query: { ref?: string; relation?: Relation }): string[];
  evidenceOf(sessionId: string): RefScanEvidence | undefined;
  offsetOf(sessionId: string): SessionRefOffset | undefined;
  setOffset(sessionId: string, value: SessionRefOffset): void;
}

export interface ClaudeLocationOk {
  readonly ok: true;
  readonly claudeConfig: ProfileSettings['claudeConfig'];
  readonly provider: ProviderId;
}

export type ClaudeLocation =
  | ClaudeLocationOk
  | { readonly ok: false; readonly reason: 'unreadable' | 'invalid' };

export type ReadClaudeLocation = (root: string, id: ProfileId) => ClaudeLocation;

export type ClaudeConfigDirOf = (location: ClaudeLocationOk, paths: { readonly home: string; readonly profileData: string }) => string | undefined;
