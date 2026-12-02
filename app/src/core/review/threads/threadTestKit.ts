import { changesetIdOf, sha1Of, sha256Of } from '../fakes/fixtures';
import type { ChangesetFile, Hunk } from '../schemas';

/** Hunks and files for the tests of the pure thread modules. */

export const CHANGESET = { id: changesetIdOf('threads'), baseCommit: sha1Of('base'), checkpointCommit: sha1Of('checkpoint') };

export const hunk = (fileIdx: number, idx: number, oldStart: number, newStart: number, body: string, section: string | null = null): Hunk => {
  const lines = body.split('\n').filter((line) => line[0] === '+' || line[0] === '-' || line[0] === ' ');
  return {
    changesetId: CHANGESET.id,
    fileIdx,
    idx,
    oldStart,
    oldLines: lines.filter((line) => line[0] !== '+').length,
    newStart,
    newLines: lines.filter((line) => line[0] !== '-').length,
    section,
    body,
    hunkHash: sha256Of(`hunk:${String(fileIdx)}:${String(idx)}:${body}`),
  };
};

export const file = (idx: number, newPath: string | null, patch: Partial<ChangesetFile> = {}): ChangesetFile => ({
  changesetId: CHANGESET.id,
  idx,
  status: 'M',
  oldPath: newPath,
  newPath,
  oldMode: '100644',
  newMode: '100644',
  oldBlob: null,
  newBlob: null,
  similarity: null,
  kind: 'text',
  added: 0,
  removed: 0,
  oddName: false,
  fileHash: sha256Of(`file:${String(idx)}`),
  ...patch,
});

/** `+line 1` to `+line n`, one per row. */
export const added = (count: number, from = 1): string => Array.from({ length: count }, (_, index) => `+line ${String(from + index)}`).join('\n');
