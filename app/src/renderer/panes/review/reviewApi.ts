import type { EditorSettingsView } from '../../../core/editor/commands';
import type { UserEdit } from '../../../core/files/types';
import type { ReviewCommandInput, ThreadAnchorInput } from '../../../core/review/commands';
import type { ChangesetRecord, Rung, ThreadRecord } from '../../../core/review/schemas';
import type { ChangesetDetail, ChangesetSummary, DemoteResult, FileTextResult, SwarmMergeResult } from '../../../core/review/types';
import { api } from '../../api';

export interface Failure {
  readonly message: string;
  readonly code: string;
  readonly details?: unknown;
}

export type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: Failure };

/** The message of a failed outcome, or undefined for a successful one. */
export const failureOf = (outcome: Outcome<unknown>): string | undefined => (outcome.ok ? undefined : outcome.failure.message);

/** Runs a command as the user and folds the result into a value or a failure with the message to show. */
export async function run<T>(id: string, input: Record<string, unknown>): Promise<Outcome<T>> {
  try {
    const result = await api().invoke<T>(id, input);
    if (result.ok) return { ok: true, value: result.value };
    return { ok: false, failure: { message: result.error.message, code: result.error.code, ...(result.error.details === undefined ? {} : { details: result.error.details }) } };
  } catch (error) {
    return { ok: false, failure: { message: error instanceof Error ? error.message : String(error), code: 'failed' } };
  }
}

/** A successful outcome with its value mapped; the review module wraps lists and records in an object. */
const mapped = async <T, U>(outcome: Promise<Outcome<T>>, map: (value: T) => U): Promise<Outcome<U>> => {
  const result = await outcome;
  return result.ok ? { ok: true, value: map(result.value) } : result;
};

const changesetOf = (outcome: Promise<Outcome<{ readonly changeset: ChangesetRecord }>>) => mapped(outcome, (value) => value.changeset);

export const listChangesets = (swarmId: string) => mapped(run<{ readonly changesets: readonly ChangesetSummary[] }>('review_list', { swarmId, limit: 200 }), (value) => value.changesets);
export const getChangeset = (changesetId: string) => run<ChangesetDetail>('review_get', { changesetId });
export const getFileHunks = (changesetId: string, file: number) => run<ChangesetDetail>('review_get', { changesetId, hunks: true, file });

/** The mark names the summary that the view shows, so a summary that changed is not marked as read. */
export const markSummarySeen = (changesetId: string, summaryHash: string, how: 'dwell' | 'marked') => run('review_seen', { changesetId, level: 'summary', how, summaryHash });

export const markSeen = (changesetId: string, level: 'file' | 'hunk', how: 'dwell' | 'marked', file: number, hunk?: number) =>
  run('review_seen', { changesetId, level, how, file, ...(hunk === undefined ? {} : { hunk }) });

/** What a decision sends: the content hash and rung the user looked at, so a changed changeset is refused. */
export interface Basis {
  readonly changesetId: string;
  readonly contentHash: string;
  readonly rung: Rung;
}

export const basisOf = (changeset: Pick<ChangesetRecord, 'id' | 'contentHash' | 'rung'>): Basis => ({ changesetId: changeset.id, contentHash: changeset.contentHash, rung: changeset.rung });

export const accept = (basis: Basis, options: { readonly withoutReviewer?: boolean; readonly note?: string } = {}) =>
  changesetOf(run('review_accept', { changesetId: basis.changesetId, expectedHash: basis.contentHash, expectedRung: basis.rung, withoutReviewer: options.withoutReviewer ?? false, ...(options.note ? { note: options.note } : {}) }));

export const reject = (basis: Basis, reason: string) => changesetOf(run('review_reject', { changesetId: basis.changesetId, expectedHash: basis.contentHash, reason }));

export const sendBack = (basis: Basis, message: string, findingIds: readonly string[]) =>
  changesetOf(run('review_send_back', { changesetId: basis.changesetId, expectedHash: basis.contentHash, ...(message === '' ? {} : { message }), ...(findingIds.length === 0 ? {} : { findingIds }) }));

/** A thread on lines, a file or the changeset, with its first draft message. */
export const createThread = (changesetId: string, anchor: ThreadAnchorInput, body: string) => run<ThreadRecord>('review_thread', { action: 'create', changesetId, anchor, body });

/** Any other action on a thread: edit, reply, delete, delete_message, resolve, reopen, to_file. */
export const threadAction = (action: Exclude<ReviewCommandInput<'review_thread'>, { action: 'create' }>) => run<ThreadRecord | { readonly deleted: true }>('review_thread', action);

/** The whole text of one side of a file of the changeset (0047 section 5.11). */
export const getFileText = (changesetId: string, file: number, side: 'old' | 'new') => run<FileTextResult>('review_file_text', { changesetId, file, side });

/** The message the send-back would deliver and what it cut, for the dialog before the user confirms; nothing changes. */
export const previewSendBack = (basis: Basis, message: string, findingIds: readonly string[]) =>
  mapped(
    run<{ readonly preview: { readonly text: string; readonly trimmed: readonly string[]; readonly threads: number } }>('review_send_back', {
      changesetId: basis.changesetId,
      expectedHash: basis.contentHash,
      preview: true,
      ...(message === '' ? {} : { message }),
      ...(findingIds.length === 0 ? {} : { findingIds }),
    }),
    (value) => value.preview,
  );

/** The files the user saved in the worktree of an agent. */
export const getUserEdits = (swarmId: string, agent: string) => run<readonly UserEdit[]>('file_user_edits', { swarmId, agent });

/** The font, the diff switches and the reading pace. */
export const getEditorSettings = () => run<EditorSettingsView>('editor_settings', {});

export const acceptRepoChange = (swarmId: string, expectedHash: string) => run('review_accept_repo_change', { swarmId, expectedHash });

export const escalate = (changesetId: string, toRung: Rung, reason: string) => changesetOf(run('review_escalate', { changesetId, toRung, ...(reason === '' ? {} : { reason }) }));

export const demote = (basis: Pick<Basis, 'changesetId' | 'rung'>, toRung: Rung, reason: string, confirmToken?: string) =>
  run<DemoteResult>('review_demote', { changesetId: basis.changesetId, expectedRung: basis.rung, toRung, reason, ...(confirmToken === undefined ? {} : { confirmToken }) });

/** A comment on one line: a line thread with a first draft message. */
export const addComment = (changesetId: string, file: number, side: 'new' | 'old', line: number, body: string) =>
  run<ThreadRecord>('review_thread', { action: 'create', changesetId, anchor: { level: 'line', file, side, startLine: line, endLine: line }, body });
/** Deletes a thread that was never sent; `commentId` is the thread id. */
export const deleteComment = (commentId: string) => run('review_thread', { action: 'delete', threadId: commentId });

export const merge = (swarmId: string, input: { readonly target?: string; readonly exclude: readonly string[]; readonly dryRun: boolean }) =>
  run<SwarmMergeResult>('swarm_merge', { swarmId, exclude: input.exclude, dryRun: input.dryRun, ...(input.target === undefined || input.target === '' ? {} : { target: input.target }) });
