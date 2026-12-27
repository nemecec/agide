import { DIRECTORY_REFUSALS, IMPORT_BATCH_MAX, type ImportCandidate, type ImportError, type ImportJobStatus, type ImportState } from '../../../core/import/types';
import { summaryTextOf } from '../../../core/summary/summaryText';

export const displayText = (value: string) => summaryTextOf(value, 4096);
export const defaultFilters = { query: '', hideArchived: true, hideImported: true };

export function candidateQuery(sourceIds: string[], filters = defaultFilters) {
  return { sourceIds, ...filters };
}

interface RowFacts {
  sourceIds: readonly string[];
  same: boolean;
}

export function eligible(row: ImportCandidate, facts: RowFacts) {
  return row.cwdExists && row.sizeBytes > 0 && facts.sourceIds.includes(row.sourceId) && !(facts.same && row.maybeRunning);
}

export function addSelection(selected: ImportCandidate[], shown: readonly ImportCandidate[], canSelect: (row: ImportCandidate) => boolean) {
  const rows = new Map(selected.map(row => [row.sessionId, row]));
  for (const row of shown) {
    if (rows.size >= IMPORT_BATCH_MAX) break;
    if (canSelect(row)) rows.set(row.sessionId, row);
  }
  return [...rows.values()];
}

export interface SubmissionState extends RowFacts {
  selected: ImportCandidate[];
  historyReady: boolean;
  previewReady: boolean;
  targetId: string | undefined;
  folderReady: boolean;
  question: string | undefined;
  armedQuestion: string | undefined;
  warnings: readonly { sessionId: string; kind: string }[];
  /** The sessions that the target refuses; another target may take them. */
  refused: ReadonlySet<string>;
}

/** The rows that the target of a preview refuses for their directory, each with the warning that says why. */
export function refusals<W extends { sessionId: string; kind: string }>(rows: readonly ImportCandidate[], warnings: readonly W[]) {
  const reasons = new Map(warnings.filter(w => w.kind === 'wide_cwd').map(w => [w.sessionId, w]));
  return rows.flatMap(row => {
    const warning = reasons.get(row.sessionId);
    return warning ? [{ row, warning }] : [];
  });
}

export function submission(state: SubmissionState, confirmation?: string) {
  const missing = new Set(state.warnings.filter(w => w.kind === 'folder_gone').map(w => w.sessionId));
  const running = new Set(state.warnings.filter(w => w.kind === 'may_be_running').map(w => w.sessionId));
  const available = (row: ImportCandidate) => eligible(row, state) && !missing.has(row.sessionId) && !state.refused.has(row.sessionId) && !(state.same && running.has(row.sessionId));
  const selected = state.selected.filter(available);
  const earlier = selected.filter(row => row.imports.some(({ state }) =>
    state === 'pending' || state === 'running' || state === 'imported')).length;
  const facts = selected.map(row => JSON.stringify([
    row.sourceId, row.sessionId, row.imports.map(entry => JSON.stringify([entry.at, entry.targetProfileId, entry.state])).sort(),
  ])).sort();
  const questionKey = JSON.stringify([state.targetId, state.same, facts]);
  const confirmed = state.question === questionKey;
  const blockedBy = !state.historyReady ? 'history'
    : !selected.length || !state.targetId || !state.folderReady ? 'form'
    : !state.previewReady ? 'preview'
    : confirmed && state.armedQuestion !== questionKey ? 'gesture'
    : earlier && !(confirmed && confirmation === questionKey) ? 'confirmation'
    : undefined;
  return { selected, missing, earlier, questionKey, confirmed, blockedBy, canSelect: (row: ImportCandidate) => state.historyReady && available(row),
    ids: blockedBy ? [] : selected.map(({ sourceId, sessionId }) => ({ sourceId, sessionId })) };
}

export function batches<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let at = 0; at < items.length; at += IMPORT_BATCH_MAX) {
    result.push(items.slice(at, at + IMPORT_BATCH_MAX));
  }
  return result;
}

export const sameSessionAllowed = (rows: readonly ImportCandidate[]) => rows.every(row => !row.maybeRunning);
export const canUseTarget = (target: { unavailable?: string | undefined } | undefined) => target !== undefined && target.unavailable === undefined;
export const canForget = (state: ImportState) => state === 'imported' || state === 'failed' || state === 'cancelled';
export function jobsForPage(ids: ReadonlySet<string>, rows: readonly ImportJobStatus[], statuses: readonly ImportJobStatus[] = []) {
  const jobs = new Map<string, ImportJobStatus>();
  for (const row of [...rows, ...statuses]) {
    if (ids.has(row.importId)) jobs.set(row.importId, row);
  }
  return [...jobs.values()];
}

const errors: Record<ImportError, string> = {
  source_changed: 'This session continues in Agide from an earlier import. Import it as a copy, or forget the earlier import first.',
  not_found: 'The source transcript could not be found.',
  folder_gone: 'The working directory or the destination folder is unavailable.',
  ...DIRECTORY_REFUSALS,
  already_in_target: 'This session is already in the target profile.',
  too_large: 'The transcript exceeds the copy limit.',
  link_refused: 'The path contains a symbolic link.',
  unavailable_target: 'The target profile cannot receive imports.',
  invalid_id: 'The session identifier is invalid.',
  folder_depth_limit: 'Move the destination folder closer to the top level so it can receive an imported session.',
  copy_failed: 'The transcript could not be copied.',
};

export const errorWords = (code: ImportError) => errors[code];
