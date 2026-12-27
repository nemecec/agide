import { describe, expect, it } from 'vitest';
import { IMPORT_BATCH_MAX, type ImportCandidate, type ImportRow } from '../../../core/import/types';
import { addSelection, batches, candidateQuery, eligible, canForget, canUseTarget, errorWords, jobsForPage, refusals, sameSessionAllowed, submission } from './model';

const candidate = (id: string, change: Partial<ImportCandidate> = {}): ImportCandidate => ({
  sourceId: 'source', sessionId: id, title: id, titleFrom: 'custom', cwd: '/work', cwdExists: true,
  entrypoint: 'cli', lastActiveAt: '', sizeBytes: 1, accountFrom: 'folder', maybeRunning: false, imports: [], ...change,
});

describe('import choices', () => {
  it('selects transcripts once across pages and caps the selection', () => {
    const first = candidate('first');
    const page = Array.from({ length: IMPORT_BATCH_MAX }, (_, i) => candidate(String(i)));
    const selected = addSelection([first], [first, candidate('empty', { sizeBytes: 0 }), ...page], row => eligible(row, { sourceIds: ['source'], same: false }));
    expect(selected).toEqual([first, ...page.slice(0, IMPORT_BATCH_MAX - 1)]);
  });

  it('splits a large request at the command limit without losing an item', () => {
    const items = Array.from({ length: IMPORT_BATCH_MAX + 1 }, (_, i) => i);
    expect(batches(items)).toEqual([items.slice(0, -1), items.slice(-1)]);
    expect(batches([])).toEqual([]);
  });

  it('applies title and visibility filters to the command before paging', () => {
    expect(candidateQuery(['a'])).toEqual({ sourceIds: ['a'], query: '', hideArchived: true, hideImported: true });
    expect(candidateQuery(['b'], { query: 'Work', hideArchived: false, hideImported: false })).toEqual({
      sourceIds: ['b'], query: 'Work', hideArchived: false, hideImported: false,
    });
  });

  it('allows the same session only when every selected transcript is quiet', () => {
    expect(sameSessionAllowed([candidate('a')])).toBe(true);
    expect(sameSessionAllowed([candidate('a'), candidate('b', { maybeRunning: true })])).toBe(false);
  });

  it('requires an available target', () => {
    expect(canUseTarget(undefined)).toBe(false);
    expect(canUseTarget({})).toBe(true);
    expect(canUseTarget({ unavailable: 'ssh' })).toBe(false);
  });

  it('forgets only a finished import', () => {
    expect((['pending', 'running', 'imported', 'failed', 'cancelled'] as const).map(canForget)).toEqual([false, false, true, true, true]);
  });

  it('keeps only tracked jobs and takes their latest state from the log', () => {
    const row = { importId: 'a', state: 'running' } as ImportRow;
    expect(jobsForPage(new Set(['a']), [row, { ...row, importId: 'b' }])).toEqual([row]);
    expect(jobsForPage(new Set(['a']), [{ ...row, state: 'failed' }])[0]?.state).toBe('failed');
  });

  it('explains a changed source and gives a readable reason for each failure', () => {
    expect(errorWords('source_changed')).toContain('continues in Agide');
    expect(errorWords('folder_gone'), 'both folders that can be gone').toMatch(/working directory or the destination folder/);
    for (const code of ['not_found', 'folder_gone', 'folder_depth_limit', 'folder_refused', 'folder_in_app_data', 'already_in_target', 'too_large', 'link_refused', 'unavailable_target', 'invalid_id', 'copy_failed'] as const) {
      expect(errorWords(code)).toMatch(/^[A-Z][^_]+\.$/);
    }
  });
});

it('merges a newer job status with the history page and excludes unrequested jobs', () => {
  const page = { importId: 'visible', state: 'running' } as ImportRow;
  const done = { ...page, state: 'imported' as const };
  const own = { ...page, importId: 'external' };
  const foreign = { ...page, importId: 'foreign' };
  expect(jobsForPage(new Set(['visible', 'external']), [page], [own, done, foreign])).toEqual([done, own]);
});

it('blocks a previously previewed batch until every selection has current history', () => {
  const state = {
    selected: [candidate('selected')], sourceIds: ['source'], same: false, warnings: [], refused: new Set<string>(), historyReady: false,
    previewReady: true, targetId: 'target', folderReady: true, question: undefined, armedQuestion: undefined,
  };
  expect(submission(state)).toMatchObject({ ids: [], blockedBy: 'history' });
  expect(submission({ ...state, historyReady: true }).ids).toEqual([{ sourceId: 'source', sessionId: 'selected' }]);
});

it.each(['pending', 'running', 'imported', 'failed', 'cancelled'] as const)('counts %s history for confirmation', state => {
  const decision = submission({
    selected: [candidate('selected', { imports: [{ at: 'today', targetProfileId: 'target', state }] })],
    sourceIds: ['source'], same: false, warnings: [], refused: new Set<string>(), historyReady: true, previewReady: true,
    targetId: 'target', folderReady: true, question: undefined, armedQuestion: undefined,
  });
  const counted = state === 'pending' || state === 'running' || state === 'imported';
  expect(decision.earlier).toBe(counted ? 1 : 0);
  expect(decision.blockedBy).toBe(counted ? 'confirmation' : undefined);
});

it.each(['missing', 'refused'] as const)('leaves a session with a %s directory out of the submission', reason => {
  const kept = candidate('kept');
  const left = candidate('left');
  const decision = submission({
    selected: [left, kept], sourceIds: ['source'], same: false,
    warnings: reason === 'missing' ? [{ sessionId: 'left', kind: 'folder_gone' }] : [],
    refused: new Set(reason === 'refused' ? ['left'] : []), historyReady: true,
    previewReady: true, targetId: 'target', folderReady: true, question: undefined, armedQuestion: undefined,
  });
  expect(decision.ids, 'submitted sessions').toEqual([{ sourceId: 'source', sessionId: 'kept' }]);
  expect(decision.canSelect(left), 'the session can be selected').toBe(false);
  expect(decision.missing.has('left'), 'the session counts as missing').toBe(reason === 'missing');
});

it('pairs each refused session with the warning that explains it', () => {
  const [gone, wide] = ['folder_gone', 'wide_cwd'].map(kind => ({ sessionId: kind, kind, detail: 'why ' + kind }));
  const rows = ['plain', 'folder_gone', 'wide_cwd'].map(id => candidate(id));
  expect(refusals(rows, [gone!, wide!])).toEqual([{ row: rows[2], warning: wide }]);
});

it('names the remedy of a refused directory only when there is one', () => {
  expect(errorWords('folder_refused'), 'a directory above the app data').toContain('Choose a target profile without a sandbox.');
  expect(errorWords('folder_in_app_data'), 'a directory inside the app data').toMatch(/cannot be imported\.$/);
});
