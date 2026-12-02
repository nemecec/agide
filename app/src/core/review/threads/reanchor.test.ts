import { describe, expect, it } from 'vitest';
import { changesetIdOf, sha1Of } from '../fakes/fixtures';
import type { AnchorSnapshot, ThreadAnchor, ThreadRecord } from '../schemas';
import { captureContext } from './context';
import { reanchor, type ReanchorTo } from './reanchor';
import { CHANGESET, file, hunk } from './threadTestKit';

const NEXT = { id: changesetIdOf('next'), baseCommit: CHANGESET.baseCommit, checkpointCommit: sha1Of('next checkpoint') };
const BODY = ' keep\n-old\n+selected line\n tail';
const FROM_HUNK = hunk(0, 0, 10, 10, BODY);

interface Placed {
  readonly anchor: Extract<ThreadAnchor, { level: 'line' }>;
  readonly snapshot: AnchorSnapshot;
}

const place = (hunks = [FROM_HUNK], side: 'new' | 'old' = 'new', startLine = 11, endLine = startLine, text?: string): Placed => {
  const snapshot = captureContext({ changeset: CHANGESET, path: 'src/a.ts', side, startLine, endLine, hunks, ...(text === undefined ? {} : { text }) });
  return { anchor: { level: 'line', filePath: 'src/a.ts', fileIdx: 0, side, startLine, endLine, hunkHash: hunks[0]!.hunkHash }, snapshot };
};

const to = (patch: Partial<ReanchorTo> = {}): ReanchorTo => ({ changeset: NEXT, files: [file(0, 'src/a.ts')], hunks: [FROM_HUNK], ...patch });
const from = { files: [file(0, 'src/a.ts')], hunks: [FROM_HUNK] };
const lines = (...rows: string[]): string => rows.join('\n');

describe('reanchor, line threads on the same hunk', () => {
  it('keeps a thread current when the hunk has the same lines, and takes its context again for the new checkpoint', () => {
    const result = reanchor(place(), from, to());
    expect(result.kind, 'nothing moved').toBe('current');
    if (result.kind === 'outdated') throw new Error('expected an anchor');
    expect(result.anchor, 'the same place').toMatchObject({ startLine: 11, endLine: 11, fileIdx: 0, hunkHash: FROM_HUNK.hunkHash });
    expect(result.snapshot?.checkpointCommit, 'the snapshot is for the new checkpoint').toBe(NEXT.checkpointCommit);
    expect(result.previousSnapshot, 'nothing to remember').toBeUndefined();
  });

  it('moves a thread by the offset inside the hunk when the hunk starts on other lines, and remembers where it was', () => {
    const moved = hunk(0, 0, 25, 30, BODY);
    expect(moved.hunkHash, 'the same body and ordinal give the same hash').toBe(FROM_HUNK.hunkHash);
    const before = place();
    const result = reanchor(before, from, to({ hunks: [moved] }));
    if (result.kind === 'outdated') throw new Error('expected an anchor');
    expect([result.kind, result.anchor.level === 'line' && result.anchor.startLine], 'eleven became thirty-one').toEqual(['moved', 31]);
    expect(result.previousSnapshot, 'the earlier snapshot').toEqual(before.snapshot);
    expect(result.snapshot?.startLine, 'the new snapshot is at the new line').toBe(31);
  });

  it('moves an old-side thread by the old starts of the hunk', () => {
    const moved = hunk(0, 0, 40, 10, BODY);
    const result = reanchor(place([FROM_HUNK], 'old', 11), from, to({ hunks: [moved] }));
    if (result.kind === 'outdated') throw new Error('expected an anchor');
    expect([result.kind, result.anchor.level === 'line' && [result.anchor.side, result.anchor.startLine]], 'old line 11 is now 41').toEqual(['moved', ['old', 41]]);
  });

  it('follows the path through a rename to the new file index', () => {
    const renamed = [file(2, 'src/b.ts', { status: 'R', oldPath: 'src/a.ts' })];
    // The hash of a hunk includes its path, so a rename finds the thread by its text.
    const result = reanchor(place(), from, to({ files: renamed, hunks: [hunk(2, 0, 10, 10, BODY)], textOf: (idx) => (idx === 2 ? 'keep\nselected line' : undefined) }));
    if (result.kind === 'outdated') throw new Error('expected an anchor');
    expect(result.anchor, 'the new path and file index').toMatchObject({ filePath: 'src/b.ts', fileIdx: 2, startLine: 2 });
    expect(result.kind, 'a changed path is a move').toBe('moved');
  });
});

describe('reanchor, line threads found by their text', () => {
  const other = (hunkBody: string, start = 10): ReanchorTo['hunks'] => [hunk(0, 0, start, start, hunkBody)];
  const newText = (...rows: string[]): Pick<ReanchorTo, 'textOf'> => ({ textOf: (_idx, side) => (side === 'new' ? rows.join('\n') : undefined) });

  it('moves a thread to the one place where its selected lines occur in the new text', () => {
    const result = reanchor(place(), from, to({ hunks: other(' keep\n+inserted\n+selected line', 3), ...newText('a', 'b', 'keep', 'inserted', 'selected line', 'z') }));
    if (result.kind === 'outdated') throw new Error('expected an anchor');
    expect([result.kind, result.anchor.level === 'line' && [result.anchor.startLine, result.anchor.hunkHash]], 'line 5 of the text, inside the new hunk').toEqual(['moved', [5, other(' keep\n+inserted\n+selected line', 3)[0]!.hunkHash]]);
    expect(result.snapshot?.lines.find((line) => line.selected)?.text, 'the snapshot is of the new line').toBe('selected line');
    expect(result.previousSnapshot?.startLine, 'the earlier place is kept').toBe(11);
  });

  it('gives a moved thread outside every hunk no hunk hash', () => {
    const result = reanchor(place(), from, to({ hunks: other(' other\n+change'), ...newText('x', 'selected line', 'y') }));
    if (result.kind === 'outdated' || result.anchor.level !== 'line') throw new Error('expected a line anchor');
    expect([result.anchor.startLine, result.anchor.hunkHash], 'line 2, no hunk').toEqual([2, null]);
  });

  it('makes a thread outdated when its text occurs twice, never, or cannot be read', () => {
    const changed = other(' keep\n+inserted');
    expect(reanchor(place(), from, to({ hunks: changed, ...newText('selected line', 'mid', 'selected line') })).kind, 'two places').toBe('outdated');
    expect(reanchor(place(), from, to({ hunks: changed, ...newText('nothing', 'here') })).kind, 'no place').toBe('outdated');
    expect(reanchor(place(), from, to({ hunks: changed })).kind, 'no text of the file').toBe('outdated');
  });

  it('matches a range of several lines only when every line matches in order', () => {
    const hunks = [hunk(0, 0, 1, 1, '+one\n+two\n+three')];
    const range = place(hunks, 'new', 1, 3);
    const next = (rows: string[]) => reanchor(range, { files: from.files, hunks }, to({ hunks: other(' x\n+y'), ...newText(...rows) }));
    expect(next(['pre', 'one', 'two', 'three']).kind, 'all three in order').toBe('moved');
    expect(next(['one', 'three', 'two']).kind, 'out of order').toBe('outdated');
    expect(next(['one', 'two', 'x', 'three']).kind, 'a line between').toBe('outdated');
  });

  it('finds an old-side thread only inside the new hunks, once', () => {
    const old = place([FROM_HUNK], 'old', 11);
    const found = reanchor(old, from, to({ hunks: [hunk(0, 0, 20, 20, ' pad\n-old\n tail')] }));
    if (found.kind === 'outdated' || found.anchor.level !== 'line') throw new Error('expected an anchor');
    expect([found.anchor.side, found.anchor.startLine, found.anchor.hunkHash !== null], 'old line 21 of the new hunk').toEqual(['old', 21, true]);
    expect(reanchor(old, from, to({ hunks: [hunk(0, 0, 20, 20, ' pad\n-old\n-old\n tail')] })).kind, 'two removed lines with the text').toBe('outdated');
    expect(reanchor(old, from, to({ hunks: [hunk(0, 0, 20, 20, ' pad\n tail')] })).kind, 'the line is no longer removed').toBe('outdated');
    expect(reanchor(old, from, to({ hunks: [hunk(0, 0, 20, 20, ' pad\n-old\n tail'), hunk(0, 1, 90, 90, '-old')] })).kind, 'the text in two hunks').toBe('outdated');
  });

  it('is outdated for a file that left the changeset, a large file and a thread whose context was never taken', () => {
    expect(reanchor(place(), from, to({ files: [file(0, 'src/z.ts')] })).kind, 'the file is not in the changeset').toBe('outdated');
    expect(reanchor(place(), from, to({ files: [file(0, null, { status: 'D', oldPath: 'src/a.ts' })] })).kind, 'the file was deleted').toBe('outdated');
    expect(reanchor(place(), from, to({ files: [file(0, 'src/a.ts', { kind: 'large' })] })).kind, 'a large file takes no line thread').toBe('outdated');
    const legacy = { anchor: place().anchor, snapshot: { version: 1 as const, legacy: true as const, commentId: 'c' } } as Pick<ThreadRecord, 'anchor' | 'snapshot'>;
    expect(reanchor(legacy, from, to({ hunks: other(' x\n+y'), ...newText('selected line') })).kind, 'no selected lines to look for').toBe('outdated');
  });
});

describe('reanchor, file and changeset threads', () => {
  const snapshot = { version: 1 as const, context: 'none' as const };

  it('follows a file through a rename and keeps it when nothing changed', () => {
    const fileThread = { anchor: { level: 'file' as const, filePath: 'src/a.ts', fileIdx: 0 }, snapshot };
    expect(reanchor(fileThread, from, to()), 'the same file').toEqual({ kind: 'current', anchor: fileThread.anchor });
    expect(reanchor(fileThread, from, to({ files: [file(3, 'src/b.ts', { status: 'R', oldPath: 'src/a.ts' })] })), 'renamed').toEqual({ kind: 'moved', anchor: { level: 'file', filePath: 'src/b.ts', fileIdx: 3 } });
    expect(reanchor(fileThread, from, to({ files: [file(0, 'src/a.ts', { fileHash: 'x'.repeat(64) })] })).kind, 'a changed file is still the file').toBe('current');
  });

  it('makes a file thread outdated when the file is removed or no longer part of the changeset', () => {
    const fileThread = { anchor: { level: 'file' as const, filePath: 'src/a.ts', fileIdx: 0 }, snapshot };
    expect(reanchor(fileThread, from, to({ files: [file(0, null, { status: 'D', oldPath: 'src/a.ts' })] })).kind, 'removed').toBe('outdated');
    expect(reanchor(fileThread, from, to({ files: [file(0, 'src/other.ts')] })).kind, 'not in the changeset').toBe('outdated');
  });

  it('carries a changeset thread as it is', () => {
    expect(reanchor({ anchor: { level: 'changeset' }, snapshot }, from, to({ files: [] })), 'always current').toEqual({ kind: 'current', anchor: { level: 'changeset' } });
  });
});
